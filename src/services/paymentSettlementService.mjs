import { Booking } from '../models/Booking.mjs';
import { Room } from '../models/Room.mjs';
import { Property } from '../models/Property.mjs';
import { PlatformSetting } from '../models/PlatformSetting.mjs';
import { BookingStatus } from '../models/enums/BookingStatus.mjs';
import { PaymentStatus } from '../models/enums/PaymentStatus.mjs';
import { createNotification } from './notificationService.mjs';
import { confirmRoom } from './holdService.mjs';
import {
  PAYMENT_IN_FLIGHT_GRACE_MS,
  HOLD_HARD_CAP_MS,
} from '../config/holdConfig.mjs';

// PayChangu is inconsistent about the Malawi kwacha code: initialization
// returns "MWK" while verification (and webhooks) return "MK". Treat them as
// the same currency, otherwise a perfectly successful charge is rejected as a
// currency mismatch and the booking never confirms.
export const CURRENCY =
  process.env.PAYCHANGU_CURRENCY || process.env.CURRENCY || 'MWK';

// Default platform take. Only used as a fallback when the admin-configured
// value cannot be read (or in unit tests); live settlements load the setting
// through `getSplitPercentages`.
export const SPLIT_PERCENTAGES = Object.freeze({
  platform: 3,
  landlord: 48.5,
  agent: 48.5,
});

export const normalizeCurrency = (value) => {
  const code = String(value || '').trim().toUpperCase();
  return code === 'MK' ? 'MWK' : code;
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const clampPercentage = (value, fallback) => {
  const pct = Number(value);
  if (!Number.isFinite(pct)) return fallback;
  return Math.min(100, Math.max(0, pct));
};

/**
 * Turn the single admin-controlled platform percentage into the full split.
 * The landlord and the agent always share what the platform leaves behind,
 * equally, so the three percentages are guaranteed to add up to 100.
 */
export const deriveSplitPercentages = (platformPercentage) => {
  const platform = round2(clampPercentage(platformPercentage, SPLIT_PERCENTAGES.platform));
  const partner = round2((100 - platform) / 2);

  return { platform, landlord: partner, agent: partner };
};

/**
 * Work out the platform/landlord/agent split for a collected amount.
 *
 * `agent` is the remainder rather than a second multiplication so the three
 * parts always add up to the exact total after rounding.
 */
export const computePaymentSplit = (
  total,
  platformPercentage = SPLIT_PERCENTAGES.platform,
) => {
  const amount = Number(total) || 0;
  const percentages = deriveSplitPercentages(platformPercentage);

  const platform = round2((amount * percentages.platform) / 100);
  const remaining = round2(amount - platform);
  const landlord = round2(remaining / 2);
  const agent = round2(remaining - landlord);

  return {
    total: round2(amount),
    platformAmount: platform,
    landlordAmount: landlord,
    agentAmount: agent,
    platformPercentage: percentages.platform,
    landlordPercentage: percentages.landlord,
    agentPercentage: percentages.agent,
  };
};

/**
 * Read the admin-configured split from the database. Settlements must never
 * fail because settings are temporarily unavailable, so fall back to the
 * defaults rather than throwing.
 */
export const getSplitPercentages = async () => {
  try {
    const settings = await PlatformSetting.getPlatform();
    return deriveSplitPercentages(settings.platformPercentage);
  } catch {
    return deriveSplitPercentages(SPLIT_PERCENTAGES.platform);
  }
};

/** Async variant of `computePaymentSplit` using the persisted platform take. */
export const resolvePaymentSplit = async (total) => {
  const percentages = await getSplitPercentages();
  return computePaymentSplit(total, percentages.platform);
};

/**
 * PayChangu wraps the useful transaction fields one or two levels deep
 * depending on the endpoint:
 *
 *   mobile money verify -> data.{ status, amount, currency }
 *   bank/card verify    -> data.transaction.{ status, amount, currency }
 *   webhook             -> { status, amount, currency } at the top level
 *
 * This normalises all three shapes without ever treating the wrapper's
 * request-level `status` ("successful" = "we answered") as the transaction
 * outcome. For a verify response the `data` object always wins.
 */
export const transactionOf = (response) => {
  if (!response || typeof response !== 'object') return {};
  const data = response.data;
  if (data && typeof data === 'object') {
    if (data.transaction && typeof data.transaction === 'object') {
      return data.transaction;
    }
    return data;
  }
  return response;
};

export const extractProviderStatus = (response) =>
  transactionOf(response).status ??
  transactionOf(response).transaction_status ??
  response?.transaction_status ??
  '';

/**
 * Classify a provider status string. Data-first: a verify response can have a
 * top-level status of "successful" while `data.status` is still "pending".
 */
export const classifyProviderStatus = (response) => {
  const raw = extractProviderStatus(response);
  const status = String(raw || '')
    .trim()
    .toLowerCase();

  if (
    status.includes('success') ||
    status.includes('complete') ||
    status.includes('paid') ||
    status.includes('settled')
  ) {
    return 'success';
  }
  if (
    status.includes('fail') ||
    status.includes('cancel') ||
    status.includes('expire') ||
    status.includes('declin') ||
    status.includes('reject') ||
    status.includes('error') ||
    status.includes('reverse')
  ) {
    return 'failed';
  }
  if (
    status.includes('pend') ||
    status.includes('process') ||
    status.includes('initi') ||
    status.includes('authoriz') ||
    status.includes('queue')
  ) {
    return 'pending';
  }
  if (status.includes('not_found') || status.includes('not found')) {
    return 'not_found';
  }
  return 'unknown';
};

export const extractProviderAmount = (response) => {
  const transaction = transactionOf(response);
  const raw =
    transaction.amount ??
    response?.data?.amount ??
    response?.amount ??
    null;
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
};

export const extractProviderCurrency = (response) => {
  const transaction = transactionOf(response);
  return (
    transaction.currency ??
    response?.data?.currency ??
    response?.currency ??
    null
  );
};

/**
 * Compare a provider response with what we expect to be paid.
 *
 * Per PayChangu's own verification guidance the paid amount only has to be
 * greater than or equal to the expected amount; missing fields must not turn a
 * successful charge into a failure. Currency codes are normalised first.
 */
export const evaluateProviderResponse = (payment, response) => {
  const providerStatus = classifyProviderStatus(response);
  const providerAmount = extractProviderAmount(response);
  const providerCurrency = extractProviderCurrency(response);

  const expectedAmount = Number(payment?.amount) || 0;
  const amountMatches =
    providerAmount === null ||
    (expectedAmount <= 0
      ? providerAmount >= 0
      : providerAmount + 0.001 >= expectedAmount);

  const currencyMatches =
    !providerCurrency ||
    normalizeCurrency(providerCurrency) === normalizeCurrency(CURRENCY);

  let outcome = 'pending';
  let reason = null;

  if (providerStatus === 'success') {
    if (!amountMatches) {
      outcome = 'failed';
      reason = 'provider_amount_below_expected';
    } else if (!currencyMatches) {
      outcome = 'failed';
      reason = 'provider_currency_mismatch';
    } else {
      outcome = 'success';
    }
  } else if (
    providerStatus === 'failed' ||
    providerStatus === 'not_found'
  ) {
    outcome = 'failed';
    reason = `provider_${providerStatus}`;
  }

  return {
    providerStatus,
    providerAmount,
    providerCurrency,
    amountMatches,
    currencyMatches,
    outcome,
    reason,
  };
};

const isRoomBooking = (booking) =>
  String(booking?.bookableItemType || (booking?.roomId ? 'Room' : '')).toLowerCase() ===
  'room';

export const resolveBookableOwner = async (booking) => {
  if (!booking) return null;

  const type = String(
    booking.bookableItemType || (booking.roomId ? 'Room' : ''),
  ).trim();
  const id = booking.bookableItemId || booking.roomId;
  if (!id) return null;

  if (type === 'Property') {
    const property = await Property.findById(id).select('owner landlord landlordPhone');
    return property ? property.owner : null;
  }

  const room = await Room.findById(id).select('owner propertyId');
  if (room?.owner) return room.owner;
  if (room?.propertyId) {
    const property = await Property.findById(room.propertyId).select('owner');
    return property ? property.owner : null;
  }
  return null;
};

/**
 * Permanently take the bookable item for a paid booking. Idempotent.
 */
export const confirmBookedItem = async (booking) => {
  if (!booking) return { confirmed: false, reason: 'booking_missing' };

  if (isRoomBooking(booking)) {
    return confirmRoom({
      roomId: booking.bookableItemId || booking.roomId,
      bookingId: booking._id,
    });
  }

  const property = await Property.findById(
    booking.bookableItemId || booking.roomId,
  );
  if (!property) return { confirmed: false, reason: 'property_missing' };
  if (
    property.available === false &&
    ![BookingStatus.CANCELLED, BookingStatus.EXPIRED].includes(booking.status)
  ) {
    return { confirmed: true, reason: 'property_reserved' };
  }

  const claimed = await Property.findOneAndUpdate(
    { _id: property._id, available: true },
    { $set: { available: false } },
    { returnDocument: 'after' },
  );
  return claimed
    ? { confirmed: true, reason: 'property_claimed' }
    : { confirmed: false, reason: 'property_taken' };
};

/**
 * Apply a successful payment to its booking. Returns the outcome so callers can
 * tell the client whether the room was actually secured.
 */
export const confirmBookingForPayment = async (booking) => {
  if (!booking) return { confirmed: false, reason: 'booking_missing' };

  if (booking.status === BookingStatus.CONFIRMED) {
    return { confirmed: true, reason: 'already_confirmed' };
  }

  if (booking.status === BookingStatus.REFUNDED) {
    // The booking was already deliberately refunded/released. Confirm the
    // payment arrived, but never silently re-take the room for it.
    return { confirmed: false, reason: 'booking_refunded' };
  }

  const outcome = await confirmBookedItem(booking);

  if (outcome.confirmed) {
    booking.status = BookingStatus.CONFIRMED;
    booking.expiresAt = null;
    await booking.save();
  }

  return outcome;
};

const notifySafely = async (payload) => {
  try {
    await createNotification(payload);
  } catch (err) {
    console.error('[paymentSettlement] notification failed:', err.message);
  }
};

const notifyPaymentSuccess = async (payment) => {
  const booking = await Booking.findById(payment.bookingId).populate(
    'bookableItemId',
  );
  const clientId = booking?.clientId;

  if (clientId) {
    await notifySafely({
      recipientRole: 'CLIENT',
      recipientId: clientId,
      kind: 'SYSTEM',
      title: 'Payment successful',
      message: 'Your payment was successful.',
      senderId: clientId,
      bookingId: payment.bookingId,
    });
  }

  const owner = await resolveBookableOwner(booking);
  if (owner) {
    await notifySafely({
      recipientRole: 'AGENT',
      recipientId: owner,
      kind: 'SYSTEM',
      title: 'Payment received',
      message: 'A client completed payment for a booking on your property.',
      senderId: clientId || undefined,
      bookingId: payment.bookingId,
    });
  }

  return { booking, owner };
};

const notifyPaymentFailure = async (payment) => {
  const booking = await Booking.findById(payment.bookingId);
  const clientId = booking?.clientId;
  if (!clientId) return;

  await notifySafely({
    recipientRole: 'CLIENT',
    recipientId: clientId,
    kind: 'SYSTEM',
    title: 'Payment failed',
    message:
      'Your payment could not be completed. You can retry while your hold is still active.',
    senderId: clientId,
    bookingId: payment.bookingId,
  });
};

const notifyBookingConflict = async (payment) => {
  const booking = await Booking.findById(payment.bookingId).populate(
    'bookableItemId',
  );
  const clientId = booking?.clientId;

  if (clientId) {
    await notifySafely({
      recipientRole: 'CLIENT',
      recipientId: clientId,
      kind: 'SYSTEM',
      title: 'Payment received - action needed',
      message:
        'Your payment succeeded but the room is no longer available to you. Our team will contact you about a refund.',
      senderId: null,
      bookingId: payment.bookingId,
    });
  }

  const owner = await resolveBookableOwner(booking);
  if (owner) {
    await notifySafely({
      recipientRole: 'AGENT',
      recipientId: owner,
      kind: 'SYSTEM',
      title: 'Payment received - conflict',
      message:
        'A payment was received for a booking whose room was no longer held. Reconciliation is required.',
      senderId: null,
      bookingId: payment.bookingId,
    });
  }
};

const extendRetryWindow = async (booking) => {
  if (
    !booking ||
    ![BookingStatus.PAYMENT_IN_FLIGHT, BookingStatus.PENDING_PAYMENT].includes(
      booking.status,
    )
  ) {
    return;
  }

  booking.status = BookingStatus.FAILED;
  const hardCap = booking.hardExpiresAt
    ? new Date(booking.hardExpiresAt).getTime()
    : Date.now() + HOLD_HARD_CAP_MS;
  const retryWindow = new Date(
    Math.min(Date.now() + PAYMENT_IN_FLIGHT_GRACE_MS, hardCap),
  );
  booking.expiresAt = retryWindow;
  await booking.save();

  if (isRoomBooking(booking)) {
    await Room.updateOne(
      { _id: booking.bookableItemId, holdRef: booking._id },
      { $set: { holdExpiresAt: retryWindow } },
    );
  }
};

/**
 * Apply the normalised provider outcome to a Payment and, when settled, to the
 * related Booking.
 *
 * Options:
 *   source        - 'verify' | 'webhook' | 'reconcile' (audit only)
 *   failurePolicy - 'hold'    keep the room held so the user can retry (default)
 *                   'release' mark the booking failed and free the room now
 *                   'none'    only update the payment record
 *   rawResponse   - provider payload stored for audit
 *   failureReason - override reason classification
 */
export const applyProviderOutcome = async (
  payment,
  evaluation,
  {
    source = 'verify',
    failurePolicy = 'hold',
    rawResponse = null,
    failureReason = null,
  } = {},
) => {
  if (!payment) return { payment: null, bookingOutcome: null, changed: false };

  const wasSuccess = payment.status === PaymentStatus.SUCCESS;
  const wasRefunded = payment.status === PaymentStatus.REFUNDED;
  const wasFailed = payment.status === PaymentStatus.FAILED;

  payment.lastProviderStatus = evaluation?.providerStatus || null;
  if (rawResponse !== null && rawResponse !== undefined) {
    payment.lastProviderResponse = rawResponse;
  }

  // A settled payment is final. Late probes are eventually-consistent and must
  // never regress it.
  if (wasSuccess || wasRefunded) {
    await payment.save();
    return { payment, bookingOutcome: null, changed: false };
  }

  if (evaluation?.outcome === 'success') {
    payment.status = PaymentStatus.SUCCESS;
    payment.paidAt = payment.paidAt || new Date();
    payment.failureReason = null;
    payment.failedAt = null;
    payment.settlementSource = source;

    const split = await resolvePaymentSplit(payment.amount);
    payment.platformAmount = split.platformAmount;
    payment.landlordAmount = split.landlordAmount;
    payment.agentAmount = split.agentAmount;
    payment.platformPercentage = split.platformPercentage;
    payment.landlordPercentage = split.landlordPercentage;
    payment.agentPercentage = split.agentPercentage;
    payment.splitAt = payment.splitAt || new Date();

    await payment.save();

    let booking = null;
    let bookingOutcome = null;

    if (payment.bookingId) {
      booking = await Booking.findById(payment.bookingId);
      bookingOutcome = await confirmBookingForPayment(booking);

      if (bookingOutcome?.confirmed) {
        const notified = await notifyPaymentSuccess(payment);
        // Capture who is owed what on the booking itself, so payouts do not
        // depend on the listing still existing or still being owned by the
        // same person months later.
        if (booking) {
          const owner = notified?.owner || (await resolveBookableOwner(booking));
          booking.agentId = owner || null;
          booking.platformAmount = split.platformAmount;
          booking.landlordAmount = split.landlordAmount;
          booking.agentAmount = split.agentAmount;
          await booking.save();
        }
      } else {
        await notifyBookingConflict(payment);
      }
    }

    return {
      payment,
      bookingOutcome,
      changed: !wasSuccess,
    };
  }

  if (evaluation?.outcome === 'failed') {
    if (wasFailed) {
      await payment.save();
      return { payment, bookingOutcome: null, changed: false };
    }

    payment.status = PaymentStatus.FAILED;
    payment.failureReason =
      failureReason || evaluation.reason || 'provider_failed';
    payment.failedAt = new Date();
    await payment.save();

    const booking = payment.bookingId
      ? await Booking.findById(payment.bookingId)
      : null;

    if (failurePolicy === 'hold') {
      await extendRetryWindow(booking);
    } else if (failurePolicy === 'release') {
      if (booking) {
        if (
          ![
            BookingStatus.CONFIRMED,
            BookingStatus.PAID,
            BookingStatus.REFUNDED,
          ].includes(booking.status)
        ) {
          booking.status = BookingStatus.FAILED;
          booking.expiresAt = null;
          await booking.save();
        }
      }
    }

    await notifyPaymentFailure(payment);

    return { payment, bookingOutcome: null, changed: true };
  }

  // pending / unknown: leave the payment Initiated so clients keep polling.
  await payment.save();
  return { payment, bookingOutcome: null, changed: false };
};
