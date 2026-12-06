import crypto from 'crypto';
import { asyncHandler, sendResponse, withId, withIdList } from '../utils/helpers.mjs';
import { Booking } from '../models/Booking.mjs';
import { Room } from '../models/Room.mjs';
import { Payment } from '../models/Payment.mjs';
import { Property } from '../models/Property.mjs';
import { User } from '../models/User.mjs';
import { BookingStatus } from '../models/enums/BookingStatus.mjs';
import { releaseHold } from '../services/holdService.mjs';
import {
  PAYMENT_IN_FLIGHT_GRACE_MS,
  HOLD_HARD_CAP_MS,
} from '../config/holdConfig.mjs';
import { v4 as uuidv4 } from 'uuid';
import paychangu from '../utils/paychangu.mjs';
import { PaymentStatus } from '../models/enums/PaymentStatus.mjs';
import { createNotification } from '../services/notificationService.mjs';
import mongoose from 'mongoose';
import {
  CURRENCY,
  classifyProviderStatus,
  resolvePaymentSplit,
  evaluateProviderResponse,
  applyProviderOutcome,
} from '../services/paymentSettlementService.mjs';

// PayChangu mobile money operator identifiers. Used only as a last-resort
// inference for payouts (where the recipient's operator is not supplied);
// direct charges always require an explicit operatorRefId from the client.
const MOMO_OPERATORS = Object.freeze({
  TNM: '27494cb5-ba9e-437f-a114-4e7a7686bcca',
  AIRTEL: '20be6c20-adeb-4b5b-a7ba-0769820df4fb',
});

const asString = (value) => String(value ?? '').trim();

const isRoomBooking = (booking) =>
  String(booking?.bookableItemType || (booking?.roomId ? 'Room' : '')).toLowerCase() ===
  'room';

const backfillBookableItemFields = (booking) => {
  if (!booking) return booking;
  const legacyRoomId =
    booking.roomId ||
    (typeof booking.get === 'function' ? booking.get('roomId') : null) ||
    booking._doc?.roomId ||
    null;

  if (!booking.bookableItemType) {
    booking.bookableItemType = 'Room';
  }
  if (!booking.bookableItemId && legacyRoomId) {
    booking.bookableItemId = legacyRoomId;
  }
  return booking;
};

const getBookableRef = (booking) => {
  if (!booking) return { type: null, id: null };

  const type = String(
    booking.bookableItemType || (booking.roomId ? 'Room' : ''),
  ).trim();

  return {
    type: type === 'Property' ? 'Property' : type === 'Room' ? 'Room' : null,
    id: booking.bookableItemId || booking.roomId || null,
  };
};

const releaseBookableForBooking = async (booking) => {
  const { type, id } = getBookableRef(booking);
  if (!id) return false;

  if (type === 'Property') {
    const property = await Property.findById(id);
    if (!property) return false;
    property.available = true;
    await property.save();
    return true;
  }

  return releaseHold({ roomId: id, bookingId: booking._id });
};

const extendHoldForPayment = async (bookingId) => {
  const booking = await Booking.findById(bookingId);
  if (!booking) return { holdExpiresAt: null };

  const extendable = [
    BookingStatus.PENDING_PAYMENT,
    BookingStatus.FAILED,
    BookingStatus.PAYMENT_IN_FLIGHT,
  ];

  if (!extendable.includes(booking.status)) {
    return { holdExpiresAt: booking.expiresAt ?? null };
  }

  const now = Date.now();
  const requested = new Date(now + PAYMENT_IN_FLIGHT_GRACE_MS);
  const hardCap = booking.hardExpiresAt
    ? new Date(booking.hardExpiresAt).getTime()
    : now + HOLD_HARD_CAP_MS;

  const nextExpiry = new Date(Math.min(requested.getTime(), hardCap));
  const stillLive =
    !booking.expiresAt || new Date(booking.expiresAt).getTime() > now;

  booking.status = BookingStatus.PAYMENT_IN_FLIGHT;
  booking.paymentInitiatedAt = booking.paymentInitiatedAt || new Date(now);
  booking.expiresAt = nextExpiry;
  await booking.save();

  if (stillLive && isRoomBooking(booking)) {
    await Room.updateOne(
      { _id: booking.bookableItemId, holdRef: booking._id },
      { $set: { holdExpiresAt: nextExpiry } },
    );
  }

  return { holdExpiresAt: nextExpiry };
};

const callerIdOf = (req) =>
  String(req.user?._id || req.user?.id || req.user?.sub || '');

const isAdmin = (req) =>
  ['ADMIN', 'SUPER_ADMIN'].includes(String(req.user?.role || '').toUpperCase());

/**
 * True when the caller may see/act on a payment: admins, the booking's client,
 * or the owner of the booked property/room. Used by the read/verify endpoints
 * so a charge id is not a bearer token for somebody else's payment.
 */
const canAccessPayment = async (req, payment) => {
  if (!payment) return false;
  if (isAdmin(req)) return true;

  const bookingId = payment.bookingId?._id || payment.bookingId;
  if (!bookingId) return false;

  const booking = await Booking.findById(bookingId).select(
    'clientId bookableItemType bookableItemId roomId',
  );
  if (!booking) return false;

  const caller = callerIdOf(req);
  if (String(booking.clientId || '') === caller) return true;

  const { type, id } = getBookableRef(booking);
  if (!id) return false;

  if (type === 'Property') {
    const property = await Property.findById(id).select('owner');
    return Boolean(property?.owner) && String(property.owner) === caller;
  }

  const room = await Room.findById(id).select('propertyId');
  if (!room?.propertyId) return false;
  const property = await Property.findById(room.propertyId).select('owner');
  return Boolean(property?.owner) && String(property.owner) === caller;
};

/**
 * Validate the booking is still payable by this caller: owned by them, not
 * already settled, and still inside its provisional hold. Returns
 * `{ booking, error }`; callers send `error` when present.
 */
const loadPayableBooking = async (req, bookingId) => {
  if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
    return { error: { status: 400, message: 'Invalid booking ID format' } };
  }

  const booking = await Booking.findById(bookingId)
    .populate('clientId', 'firstName surname email phone')
    .populate('bookableItemId');

  if (!booking) {
    return { error: { status: 404, message: 'Booking not found' } };
  }

  const bookingClientId = String(booking.clientId?._id || booking.clientId || '');
  if (!isAdmin(req) && bookingClientId !== callerIdOf(req)) {
    return {
      error: { status: 403, message: 'You can only pay for your own booking' },
    };
  }

  if (booking.status === BookingStatus.CONFIRMED) {
    return {
      error: {
        status: 409,
        message: 'This booking is already paid and confirmed',
      },
    };
  }

  if (
    [
      BookingStatus.CANCELLED,
      BookingStatus.EXPIRED,
      BookingStatus.REFUNDED,
    ].includes(booking.status)
  ) {
    return {
      error: {
        status: 409,
        message: `This booking can no longer be paid (status: ${booking.status})`,
      },
    };
  }

  const payableStatuses = [
    BookingStatus.PENDING_PAYMENT,
    BookingStatus.PAYMENT_IN_FLIGHT,
    BookingStatus.FAILED,
    BookingStatus.PENDING, // legacy rows
  ];
  if (!payableStatuses.includes(booking.status)) {
    return {
      error: {
        status: 409,
        message: `This booking can no longer be paid (status: ${booking.status})`,
      },
    };
  }

  if (!(Number(booking.amount) > 0)) {
    return {
      error: { status: 400, message: 'Booking has no payable amount' },
    };
  }

  // An expired hold must not be charged: the room may already belong to
  // someone else. A payment that is already in flight gets the grace window
  // that extendHoldForPayment() wrote to expiresAt.
  if (
    booking.expiresAt &&
    new Date(booking.expiresAt).getTime() <= Date.now() &&
    booking.status === BookingStatus.PENDING_PAYMENT
  ) {
    return {
      error: {
        status: 409,
        message:
          'This booking hold has expired. Start a new booking if the room is still available.',
      },
    };
  }

  if (isRoomBooking(booking)) {
    const room = await Room.findById(
      booking.bookableItemId?._id || booking.bookableItemId,
    ).select('available holdRef');
    if (room) {
      if (room.available === false) {
        return {
          error: { status: 409, message: 'This room is already booked' },
        };
      }
      if (
        booking.status === BookingStatus.PENDING_PAYMENT &&
        String(room.holdRef || '') !== String(booking._id)
      ) {
        return {
          error: {
            status: 409,
            message:
              'This room is no longer held for this booking. Start a new booking if it is still available.',
          },
        };
      }
    }
  }

  const settled = await Payment.findOne({
    bookingId: booking._id,
    status: PaymentStatus.SUCCESS,
  });
  if (settled) {
    return {
      error: {
        status: 409,
        message: 'This booking has already been paid',
        data: withId(settled),
      },
    };
  }

  // A second charge while the first is still awaiting authorization would
  // debit the client twice. Keep the window short so a genuinely stuck attempt
  // can be retried (or cancelled) without waiting for reconciliation.
  const inFlight = await Payment.findOne({
    bookingId: booking._id,
    status: PaymentStatus.INITIATED,
    createdAt: { $gte: new Date(Date.now() - 10 * 60 * 1000) },
  }).sort({ createdAt: -1 });
  if (inFlight) {
    return {
      error: {
        status: 409,
        message:
          'A payment for this booking is already in progress. Wait for it to complete or cancel it before retrying.',
        data: withId(inFlight),
      },
    };
  }

  return { booking };
};

const sendPayableError = (res, error) =>
  sendResponse(res, error.status, false, error.message, error.data || null);

const paymentInitPayload = (payment, extra = {}) => ({
  ...extra,
  tx_ref: payment.transactionRef,
  payment: withId(payment),
  bookingId: String(payment.bookingId),
});

const startPaymentRecord = async ({
  bookingId,
  amount,
  method,
  transactionRef,
  status = PaymentStatus.INITIATED,
  failureReason = null,
  authorizationUrl = '',
  paymentAccountDetails = null,
}) => {
  const split = await resolvePaymentSplit(amount);
  const payment = new Payment({
    bookingId,
    amount,
    method,
    status,
    transactionRef,
    failureReason,
    failedAt: failureReason ? new Date() : null,
    authorizationUrl,
    paymentAccountDetails,
    platformAmount: split.platformAmount,
    landlordAmount: split.landlordAmount,
    agentAmount: split.agentAmount,
    platformPercentage: split.platformPercentage,
    landlordPercentage: split.landlordPercentage,
    agentPercentage: split.agentPercentage,
  });
  await payment.save();
  return payment;
};

// ---------------------------------------------------------------------------
// Mobile money direct charge
// ---------------------------------------------------------------------------

export const processMobilePayment = asyncHandler(async (req, res) => {
  const { phoneNumber, bookingId, amount, operatorRefId } = req.body;
  const finalBookingId = bookingId || req.params.bookingId;

  const { booking, error } = await loadPayableBooking(req, finalBookingId);
  if (error) return sendPayableError(res, error);

  const finalAmount = Number(booking.amount);
  if (
    amount !== undefined &&
    amount !== null &&
    amount !== '' &&
    Math.abs(Number(amount) - finalAmount) > 0.001
  ) {
    return sendResponse(
      res,
      400,
      false,
      'Payment amount does not match the booking amount',
    );
  }

  const client = booking.clientId || {};
  const mobile = asString(phoneNumber || client.phone);
  if (!mobile) {
    return sendResponse(
      res,
      400,
      false,
      'Phone number is required for mobile money payment',
    );
  }

  // Never guess the operator: charging an Airtel number through TNM (or vice
  // versa) sends the prompt to the wrong wallet. The client's operator picker
  // is the only reliable source.
  const mobile_money_operator_ref_id = asString(operatorRefId);
  if (!mobile_money_operator_ref_id) {
    return sendResponse(
      res,
      400,
      false,
      'operatorRefId is required for mobile money payment',
    );
  }

  const tx_ref = uuidv4();

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  let response;
  try {
    response = await paychangu.chargeMobileMoney({
      mobile_money_operator_ref_id,
      mobile,
      amount: String(finalAmount),
      email: client.email,
      first_name: client.firstName,
      last_name: client.surname,
      charge_id: tx_ref,
    });
  } catch (err) {
    const payment = await startPaymentRecord({
      bookingId: booking._id,
      amount: finalAmount,
      method: 'mobile_money',
      transactionRef: tx_ref,
      status: PaymentStatus.FAILED,
      failureReason: `provider_charge_failed: ${err.message}`,
    });

    return sendResponse(
      res,
      502,
      false,
      err.message || 'Could not start the mobile money payment',
      paymentInitPayload(payment),
    );
  }

  const requestAccepted =
    response?.success === true ||
    String(response?.status || '').toLowerCase() === 'success' ||
    String(response?.status || '').toLowerCase() === 'successful' ||
    ['success', 'pending'].includes(classifyProviderStatus(response));

  if (!requestAccepted) {
    const payment = await startPaymentRecord({
      bookingId: booking._id,
      amount: finalAmount,
      method: 'mobile_money',
      transactionRef: tx_ref,
      status: PaymentStatus.FAILED,
      failureReason:
        response?.message || 'provider_rejected_mobile_money_charge',
    });

    return sendResponse(
      res,
      502,
      false,
      response?.message || 'Mobile money payment was not accepted',
      paymentInitPayload(payment),
    );
  }

  const payment = await startPaymentRecord({
    bookingId: booking._id,
    amount: finalAmount,
    method: 'mobile_money',
    transactionRef: tx_ref,
    status: PaymentStatus.INITIATED,
  });

  // Extend the hold now that money is actually moving. Mobile money settles on
  // the provider's schedule and the app only learns the outcome when it next
  // calls GET /payments/verify/:chargeId.
  const hold = await extendHoldForPayment(booking._id);

  return sendResponse(
    res,
    200,
    true,
    'Mobile money payment initiated',
    paymentInitPayload(payment, {
      ...(response?.data || {}),
      holdExpiresAt: hold.holdExpiresAt,
    }),
  );
});

// ---------------------------------------------------------------------------
// Bank transfer direct charge
// ---------------------------------------------------------------------------

export const processBankPayment = asyncHandler(async (req, res) => {
  const { bookingId } = req.body || {};
  const finalBookingId = bookingId || req.params.bookingId;

  const { booking, error } = await loadPayableBooking(req, finalBookingId);
  if (error) return sendPayableError(res, error);

  const finalAmount = Number(booking.amount);
  const tx_ref = uuidv4();

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  let response;
  try {
    response = await paychangu.chargeBankTransfer({
      payment_method: 'mobile_bank_transfer',
      amount: String(finalAmount),
      currency: CURRENCY,
      charge_id: tx_ref,
      create_permanent_account: 'false',
    });
  } catch (err) {
    const payment = await startPaymentRecord({
      bookingId: booking._id,
      amount: finalAmount,
      method: 'bank_transfer',
      transactionRef: tx_ref,
      status: PaymentStatus.FAILED,
      failureReason: `provider_charge_failed: ${err.message}`,
    });

    return sendResponse(
      res,
      502,
      false,
      err.message || 'Could not start the bank transfer',
      paymentInitPayload(payment),
    );
  }

  const accepted =
    response?.success === true ||
    String(response?.status || '').toLowerCase().includes('success');

  if (!accepted) {
    const payment = await startPaymentRecord({
      bookingId: booking._id,
      amount: finalAmount,
      method: 'bank_transfer',
      transactionRef: tx_ref,
      status: PaymentStatus.FAILED,
      failureReason: response?.message || 'provider_rejected_bank_transfer',
    });

    return sendResponse(
      res,
      502,
      false,
      response?.message || 'Bank transfer was not accepted',
      paymentInitPayload(payment),
    );
  }

  const accountDetails = response?.data?.payment_account_details || null;
  const payment = await startPaymentRecord({
    bookingId: booking._id,
    amount: finalAmount,
    method: 'bank_transfer',
    transactionRef: tx_ref,
    status: PaymentStatus.INITIATED,
    paymentAccountDetails: accountDetails,
  });

  const hold = await extendHoldForPayment(booking._id);

  return sendResponse(res, 200, true, 'Bank transfer charge initiated', {
    ...paymentInitPayload(payment, {
      holdExpiresAt: hold.holdExpiresAt,
      accountDetails,
    }),
    verification: response?.data?.transaction || null,
  });
});

// ---------------------------------------------------------------------------
// Card direct charge
// ---------------------------------------------------------------------------

export const processCardPayment = asyncHandler(async (req, res) => {
  const {
    bookingId,
    cardNumber,
    card_number,
    expiry,
    cvv,
    cardholderName,
    cardholder_name,
  } = req.body || {};
  const finalBookingId = bookingId || req.params.bookingId;

  const { booking, error } = await loadPayableBooking(req, finalBookingId);
  if (error) return sendPayableError(res, error);

  const finalAmount = Number(booking.amount);
  const client = booking.clientId || {};
  const tx_ref = uuidv4();

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  let response;
  try {
    response = await paychangu.chargeCard({
      card_number: asString(cardNumber || card_number),
      expiry: asString(expiry),
      cvv: asString(cvv),
      cardholder_name: asString(cardholderName || cardholder_name),
      amount: String(finalAmount),
      currency: CURRENCY,
      email: client.email,
      charge_id: tx_ref,
      redirect_url: `${process.env.BACKEND_URL || ''}/api/payments/card/return`,
    });
  } catch (err) {
    const payment = await startPaymentRecord({
      bookingId: booking._id,
      amount: finalAmount,
      method: 'card',
      transactionRef: tx_ref,
      status: PaymentStatus.FAILED,
      failureReason: `provider_charge_failed: ${err.message}`,
    });

    return sendResponse(
      res,
      502,
      false,
      err.message || 'Could not start the card payment',
      paymentInitPayload(payment),
    );
  }

  const accepted =
    response?.success === true ||
    String(response?.status || '').toLowerCase().includes('success');

  if (!accepted) {
    const payment = await startPaymentRecord({
      bookingId: booking._id,
      amount: finalAmount,
      method: 'card',
      transactionRef: tx_ref,
      status: PaymentStatus.FAILED,
      failureReason: response?.message || 'provider_rejected_card_charge',
    });

    return sendResponse(
      res,
      502,
      false,
      response?.message || 'Card payment was not accepted',
      paymentInitPayload(payment),
    );
  }

  const requires3ds = Boolean(response?.requires_3ds_auth);
  const authUrl =
    response?.['3ds_auth_link'] || response?.authorization_url || '';

  const payment = await startPaymentRecord({
    bookingId: booking._id,
    amount: finalAmount,
    method: 'card',
    transactionRef: tx_ref,
    status: PaymentStatus.INITIATED,
    authorizationUrl: authUrl,
  });

  const hold = await extendHoldForPayment(booking._id);

  return sendResponse(res, 200, true, 'Card payment initiated', {
    ...paymentInitPayload(payment, {
      holdExpiresAt: hold.holdExpiresAt,
    }),
    requires3dsAuth: requires3ds,
    authUrl: requires3ds ? authUrl : '',
  });
});

// ---------------------------------------------------------------------------
// Provider verification
// ---------------------------------------------------------------------------

export const getSupportedMomoOperators = asyncHandler(
  async (req, res, next) => {
    paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);
    const response = await paychangu.supportedMomoOperators();

    return sendResponse(
      res,
      200,
      true,
      'Supported mobile money operators retrieved',
      response?.data,
    );
  },
);

export const verifyMobilePayment = asyncHandler(async (req, res, next) => {
  let { chargeId } = req.params;

  if (!chargeId) {
    return sendResponse(res, 400, false, 'chargeId is required in parameters');
  }

  let foundPayment = await Payment.findOne({ transactionRef: chargeId });

  // The app may pass a payment record id (uuid or Mongo _id) instead of the
  // PayChangu charge id; resolve it to the stored transaction ref.
  if (!foundPayment && mongoose.Types.ObjectId.isValid(chargeId)) {
    foundPayment = await Payment.findById(chargeId);
    if (foundPayment) {
      chargeId = foundPayment.transactionRef;
    }
  }

  if (!foundPayment) {
    return sendResponse(
      res,
      200,
      true,
      'Payment verification status',
      { verification: null, payment: null },
    );
  }

  if (!(await canAccessPayment(req, foundPayment))) {
    return sendResponse(
      res,
      403,
      false,
      'You are not allowed to verify this payment',
    );
  }

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  let verifyResponse;
  try {
    verifyResponse =
      foundPayment.method === 'card'
        ? await paychangu.verifyCardCharge({ chargeId })
        : await paychangu.verifyDirectChargeStatus({ chargeId });
  } catch (err) {
    const message = String(err?.message || '').toLowerCase();
    if (message.includes('not found') || message.includes('404')) {
      verifyResponse = { data: { status: 'not_found' } };
    } else {
      // A network/timeout error tells us nothing about the transaction. Do
      // not fail the payment for it; report that verification is unavailable
      // so the client keeps polling.
      console.error('[verifyPayment] provider verify failed:', err.message);
      return sendResponse(
        res,
        502,
        false,
        'Could not reach the payment provider. Please try again.',
        { verification: null, payment: withId(foundPayment) },
      );
    }
  }

  const evaluation = evaluateProviderResponse(foundPayment, verifyResponse);
  const result = await applyProviderOutcome(foundPayment, evaluation, {
    source: 'verify',
    failurePolicy: 'hold',
    rawResponse: verifyResponse,
  });

  return sendResponse(res, 200, true, 'Payment verification status', {
    verification: verifyResponse?.data,
    payment: withId(foundPayment),
    bookingOutcome: result.bookingOutcome,
    providerStatus: evaluation.providerStatus,
  });
});

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

const webhookSecret = () =>
  process.env.PAYCHANGU_WEBHOOK_SECRET ||
  process.env.PAYCHANGU_WEBHOOK_SECRET_KEY ||
  '';

const safeEqual = (a, b) => {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const updatePayoutFromProvider = async (payment, entry, providerResponse) => {
  const status = classifyProviderStatus(providerResponse);
  entry.providerStatus = status;
  const transaction =
    providerResponse?.data?.transaction ||
    providerResponse?.data ||
    providerResponse ||
    {};
  entry.providerRef =
    transaction?.ref_id || transaction?.charge_id || entry.providerRef;

  if (status === 'success') {
    entry.status = 'Paid';
    entry.completedAt = entry.completedAt || new Date();
    entry.failureReason = '';
  } else if (status === 'failed') {
    entry.status = 'Failed';
    entry.failureReason = 'provider_payout_failed';
  } else {
    entry.status = 'Processing';
  }
};

const derivePayoutStatus = (payment) => {
  const entries = payment.payouts || [];
  const relevant = entries.filter((e) => ['landlord', 'agent'].includes(e.role));
  if (relevant.length === 0) return payment.payoutStatus || 'Pending';
  if (relevant.every((e) => e.status === 'Paid')) return 'Paid';
  if (relevant.some((e) => e.status === 'Failed')) return 'Failed';
  if (relevant.some((e) => e.status === 'Processing')) return 'Processing';
  return 'Pending';
};

export const handlePaychanguWebhook = asyncHandler(async (req, res) => {
  const secret = webhookSecret();
  if (!secret) {
    console.error(
      '[paychanguWebhook] PAYCHANGU_WEBHOOK_SECRET is not configured; refusing webhook requests',
    );
    return res.status(503).json({
      success: false,
      message: 'Webhook endpoint is not configured',
    });
  }

  const rawBody = Buffer.isBuffer(req.rawBody)
    ? req.rawBody
    : Buffer.from(
        typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
        'utf8',
      );

  const signature =
    req.get('Signature') ||
    req.get('signature') ||
    req.get('X-PayChangu-Signature') ||
    '';

  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  if (!safeEqual(signature, expected)) {
    return res.status(401).json({
      success: false,
      message: 'Invalid webhook signature',
    });
  }

  let payload = req.body;
  if (!payload || typeof payload !== 'object') {
    try {
      payload = JSON.parse(rawBody.toString('utf8') || '{}');
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: 'Invalid webhook payload',
      });
    }
  }

  const eventType = asString(payload.event_type);
  const chargeId = asString(
    payload.charge_id || payload.chargeId || payload.tx_ref,
  );

  if (!chargeId) {
    return res.status(200).json({
      success: true,
      received: true,
      ignored: 'missing_charge_id',
    });
  }

  // Payout events carry the payout charge id, not the collection charge id.
  if (eventType === 'api.payout') {
    const payment = await Payment.findOne({
      'payouts.chargeId': chargeId,
    });
    if (!payment) {
      return res.status(200).json({ success: true, received: true });
    }
    const entry = payment.payouts.find((p) => p.chargeId === chargeId);
    if (!entry) return res.status(200).json({ success: true, received: true });

    paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);
    try {
      const details = await paychangu.payoutDetails({
        chargeId,
        method: entry.method || 'mobile_money',
      });
      await updatePayoutFromProvider(payment, entry, details);
    } catch (err) {
      console.error('[paychanguWebhook] payout re-query failed:', err.message);
      // Let PayChangu retry rather than acknowledging a settlement we could
      // not verify.
      return res.status(500).json({
        success: false,
        message: 'Could not verify payout with provider',
      });
    }

    payment.payoutStatus = derivePayoutStatus(payment);
    if (payment.payoutStatus === 'Paid') {
      payment.payoutDate = payment.payoutDate || new Date();
    }
    await payment.save();
    return res.status(200).json({ success: true, received: true });
  }

  const payment = await Payment.findOne({ transactionRef: chargeId });
  if (!payment) {
    // Acknowledge unknown charges: retrying will not make them appear in our
    // database, and the payment may belong to another product/merchant.
    return res.status(200).json({ success: true, received: true });
  }

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  let verifyResponse;
  try {
    verifyResponse =
      payment.method === 'card'
        ? await paychangu.verifyCardCharge({ chargeId })
        : await paychangu.verifyDirectChargeStatus({ chargeId });
  } catch (err) {
    console.error('[paychanguWebhook] provider re-query failed:', err.message);
    // Do not settle on the strength of the webhook body alone. Returning a
    // non-200 makes PayChangu retry (up to three times, 30 minutes apart).
    return res.status(500).json({
      success: false,
      message: 'Could not verify payment with provider',
    });
  }

  const evaluation = evaluateProviderResponse(payment, verifyResponse);
  const result = await applyProviderOutcome(payment, evaluation, {
    source: 'webhook',
    failurePolicy: 'hold',
    rawResponse: verifyResponse,
  });

  return res.status(200).json({
    success: true,
    received: true,
    paymentId: String(payment._id),
    providerStatus: evaluation.providerStatus,
    bookingOutcome: result.bookingOutcome,
  });
});

// ---------------------------------------------------------------------------
// Payment history / lookup
// ---------------------------------------------------------------------------

export const getPayments = asyncHandler(async (req, res, next) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 10)));
  const caller = callerIdOf(req);
  const admin = isAdmin(req);

  let filter = {};
  if (!admin) {
    const bookings = await Booking.find({ clientId: caller }).select('_id');
    filter.bookingId = { $in: bookings.map((b) => b._id) };
  }

  const total = await Payment.countDocuments(filter);
  const payments = await Payment.find(filter)
    .populate('bookingId')
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  return sendResponse(
    res,
    200,
    true,
    'Payments retrieved',
    withIdList(payments),
    { page, limit, total },
  );
});

export const getPaymentsByUser = asyncHandler(async (req, res, next) => {
  const { userId } = req.params;
  const caller = callerIdOf(req);
  const admin = isAdmin(req);

  let payment = null;

  if (mongoose.Types.ObjectId.isValid(userId)) {
    payment = await Payment.findById(userId).populate('bookingId');
  }

  if (payment) {
    const bookingOwnerId = String(payment.bookingId?.clientId || '');
    if (!admin && bookingOwnerId !== caller) {
      return sendResponse(
        res,
        403,
        false,
        'You can only view your own payments',
      );
    }
    return sendResponse(
      res,
      200,
      true,
      'Payment retrieved successfully',
      withId(payment),
    );
  }

  if (!admin && userId !== caller) {
    return sendResponse(res, 403, false, 'You can only view your own payments');
  }

  const bookings = await Booking.find({ clientId: userId })
    .sort({ createdAt: -1 })
    .select('_id');
  const bookingIds = bookings.map((b) => b._id);
  if (bookingIds.length > 0) {
    payment = await Payment.findOne({ bookingId: { $in: bookingIds } })
      .sort({ createdAt: -1 })
      .populate('bookingId');
  }

  if (!payment) {
    return sendResponse(res, 404, false, 'No payment found for this user');
  }

  return sendResponse(
    res,
    200,
    true,
    'Payment retrieved successfully',
    withId(payment),
  );
});

export const getPaymentsByBooking = asyncHandler(async (req, res, next) => {
  const { bookingId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    return sendResponse(res, 400, false, 'Invalid booking ID format');
  }

  const booking = await Booking.findById(bookingId);
  if (!booking) {
    return sendResponse(res, 404, false, 'Booking not found');
  }

  const caller = callerIdOf(req);
  const admin = isAdmin(req);
  const isClient = String(booking.clientId || '') === caller;

  let isOwner = false;
  if (!admin && !isClient) {
    let property = null;
    if (String(booking.bookableItemType).toLowerCase() === 'property') {
      property = await Property.findById(booking.bookableItemId).select('owner');
    } else {
      const room = await Room.findById(booking.bookableItemId).select(
        'propertyId',
      );
      if (room?.propertyId) {
        property = await Property.findById(room.propertyId).select('owner');
      }
    }
    isOwner = Boolean(property?.owner) && String(property.owner) === caller;
  }

  if (!admin && !isClient && !isOwner) {
    return sendResponse(
      res,
      403,
      false,
      'You are not allowed to view this payment',
    );
  }

  const payment = await Payment.findOne({ bookingId }).sort({ createdAt: -1 });

  return sendResponse(
    res,
    200,
    true,
    payment
      ? 'Payment retrieved successfully'
      : 'No payment found for this booking',
    payment ? withId(payment) : null,
  );
});

// ---------------------------------------------------------------------------
// Cancel / refund
// ---------------------------------------------------------------------------

export const cancelPayment = asyncHandler(async (req, res, next) => {
  const { id, bookingId, transactionRef } = req.body;

  let payment = null;

  if (id && mongoose.Types.ObjectId.isValid(id)) {
    payment = await Payment.findById(id);
  }
  if (!payment && bookingId) {
    payment = await Payment.findOne({ bookingId }).sort({ createdAt: -1 });
  }
  if (!payment && transactionRef) {
    payment = await Payment.findOne({ transactionRef });
  }

  if (!payment) {
    return sendResponse(res, 404, false, 'No payment found to cancel');
  }

  const paymentBooking = payment.bookingId
    ? await Booking.findById(payment.bookingId)
    : null;

  if (paymentBooking) {
    const bookingClientId = String(paymentBooking.clientId || '');
    if (!isAdmin(req) && bookingClientId !== callerIdOf(req)) {
      return sendResponse(
        res,
        403,
        false,
        'You can only cancel your own payment',
      );
    }
  }

  const alreadySettled =
    payment.status === PaymentStatus.SUCCESS && Boolean(payment.paidAt);

  if (!alreadySettled) {
    payment.status = PaymentStatus.FAILED;
    payment.failureReason = payment.failureReason || 'cancelled_by_user';
    payment.failedAt = payment.failedAt || new Date();
    await payment.save();
  }

  let roomReleased = false;

  if (payment.bookingId) {
    const booking = paymentBooking || (await Booking.findById(payment.bookingId));
    if (booking) {
      if (booking.status === BookingStatus.CONFIRMED || alreadySettled) {
        return sendResponse(
          res,
          409,
          false,
          'This payment already completed, so the booking stays confirmed. Contact support to request a refund.',
          withId(payment),
          { roomReleased: false, roomRemainsBooked: true },
        );
      }

      backfillBookableItemFields(booking);

      booking.status = BookingStatus.CANCELLED;
      booking.expiresAt = null;
      try {
        await booking.save();
      } catch (e) {
        if (e.name === 'ValidationError') {
          console.warn(
            '[cancelPayment] saving booking without validation:',
            e.message,
          );
          await booking.save({ validateBeforeSave: false });
        } else {
          throw e;
        }
      }
      try {
        roomReleased = await releaseBookableForBooking(booking);
      } catch (e) {
        console.error('[cancelPayment] releaseHold failed:', e.message);
      }

      const isProperty =
        String(booking.bookableItemType || '').toLowerCase() === 'property';
      const bookableItem = isProperty
        ? await Property.findById(booking.bookableItemId)
        : await Room.findById(booking.bookableItemId);
      if (bookableItem && isProperty) {
        bookableItem.available = true;
        await bookableItem.save();
        roomReleased = true;
      } else if (bookableItem) {
        roomReleased = await releaseHold({
          roomId: booking.bookableItemId,
          bookingId: booking._id,
        });
      }

      if (booking.clientId) {
        await createNotification({
          recipientRole: 'CLIENT',
          recipientId: booking.clientId,
          kind: 'SYSTEM',
          title: 'Payment cancelled',
          message:
            'Your payment was cancelled and the room is available to other users again.',
          senderId: booking.clientId,
          bookingId: payment.bookingId,
        });
      }
    }
  }

  return sendResponse(
    res,
    200,
    true,
    'Payment cancelled successfully',
    withId(payment),
    { roomReleased },
  );
});

export const refundPayment = asyncHandler(async (req, res, next) => {
  const { id, paymentId, bookingId, transactionRef, reason } = req.body || {};

  let payment = null;

  if (id && mongoose.Types.ObjectId.isValid(id)) {
    payment = await Payment.findById(id);
  }
  if (!payment && paymentId && mongoose.Types.ObjectId.isValid(paymentId)) {
    payment = await Payment.findById(paymentId);
  }
  if (!payment && bookingId) {
    payment = await Payment.findOne({ bookingId }).sort({ createdAt: -1 });
  }
  if (!payment && transactionRef) {
    payment = await Payment.findOne({ transactionRef });
  }

  if (!payment) {
    return sendResponse(res, 404, false, 'No payment found to refund');
  }

  payment.status = PaymentStatus.REFUNDED;
  payment.failureReason = reason || payment.failureReason || 'refunded';
  payment.failedAt = payment.failedAt || new Date();
  await payment.save();

  let roomReleased = false;

  if (payment.bookingId) {
    const booking = await Booking.findById(payment.bookingId);
    if (booking) {
      backfillBookableItemFields(booking);
      booking.refundedAt = booking.refundedAt || new Date();
      if (booking.status !== BookingStatus.CANCELLED) {
        booking.status = BookingStatus.CANCELLED;
      }
      booking.expiresAt = null;
      try {
        await booking.save();
      } catch (e) {
        if (e.name === 'ValidationError') {
          console.warn(
            '[refundPayment] saving booking without validation:',
            e.message,
          );
          await booking.save({ validateBeforeSave: false });
        } else {
          throw e;
        }
      }

      try {
        const released = await releaseBookableForBooking(booking);
        if (released) roomReleased = released;
      } catch (e) {
        console.error('[refundPayment] releaseHold failed:', e.message);
      }

      const bookableItem =
        booking.bookableItemType === 'Property'
          ? await Property.findById(booking.bookableItemId)
          : await Room.findById(booking.bookableItemId);
      if (bookableItem) {
        bookableItem.available = true;
        await bookableItem.save();
      }

      if (booking.clientId) {
        try {
          await createNotification({
            recipientRole: 'CLIENT',
            recipientId: booking.clientId,
            kind: 'SYSTEM',
            title: 'Booking refunded',
            message:
              'Your booking has been refunded and released. The room is available again.',
            senderId: booking.clientId,
            bookingId: payment.bookingId,
          });
        } catch (e) {
          console.error('[refundPayment] notification failed:', e.message);
        }
      }
    }
  }

  return sendResponse(
    res,
    200,
    true,
    'Payment refunded successfully',
    withId(payment),
    { roomReleased },
  );
});

// ---------------------------------------------------------------------------
// Payouts (disbursements)
// ---------------------------------------------------------------------------

const findPaymentForPayout = async (paymentId, bookingId) => {
  if (paymentId && mongoose.Types.ObjectId.isValid(paymentId)) {
    const payment = await Payment.findById(paymentId);
    if (payment) return payment;
  }
  if (bookingId && mongoose.Types.ObjectId.isValid(bookingId)) {
    return Payment.findOne({ bookingId }).sort({ createdAt: -1 });
  }
  return null;
};

const resolvePayoutContext = async (payment) => {
  if (!payment?.bookingId) return {};

  const booking = await Booking.findById(payment.bookingId).populate(
    'bookableItemId',
  );
  if (!booking) return {};

  const bookable = booking.bookableItemId;
  let property = null;
  if (
    String(booking.bookableItemType || '').toLowerCase() === 'property'
  ) {
    property = bookable || (await Property.findById(booking.bookableItemId));
  } else if (bookable?.propertyId) {
    property = await Property.findById(bookable.propertyId);
  }

  const ownerId = bookable?.owner || property?.owner || booking.agentId || null;
  const owner = ownerId
    ? await User.findById(ownerId).select(
        'firstName surname phone email bankName bankAccountNumber paymentMethod',
      )
    : null;

  return { booking, bookable, property, ownerId, owner };
};

const inferOperatorRefId = (mobile) => {
  const digits = String(mobile || '').replace(/[^0-9]/g, '');
  const local = digits.startsWith('265')
    ? `0${digits.slice(3)}`
    : digits.startsWith('0')
      ? digits
      : `0${digits}`;

  if (/^0(88|89)/.test(local)) return MOMO_OPERATORS.TNM;
  if (/^0(96|97|98|99)/.test(local)) return MOMO_OPERATORS.AIRTEL;
  return '';
};

const findPayoutEntry = (payment, role) =>
  (payment.payouts || []).find((entry) => entry.role === role);

const runPayout = async (req, res, defaultRole) => {
  const {
    paymentId,
    bookingId,
    role: requestedRole,
    mobile,
    operatorRefId,
    amount,
    method: requestedMethod,
    bankUuid,
    bankAccountName,
    bankAccountNumber,
    recipientName,
  } = req.body || {};

  const role = requestedRole || defaultRole;
  if (!['landlord', 'agent'].includes(role)) {
    return sendResponse(res, 400, false, 'Payout role must be landlord or agent');
  }

  const payment = await findPaymentForPayout(paymentId, bookingId);
  if (!payment) {
    return sendResponse(res, 404, false, 'No payment found for this payout');
  }

  if (payment.status !== PaymentStatus.SUCCESS) {
    return sendResponse(
      res,
      400,
      false,
      'Only a successful payment can be paid out',
    );
  }

  const context = await resolvePayoutContext(payment);
  const split = await resolvePaymentSplit(payment.amount);
  // Prefer the amounts frozen at settlement so a later settings change cannot
  // alter what an already-settled payment owes. Fall back to the current split
  // only for legacy rows that predate it.
  const storedAmount = Number(
    payment[role === 'landlord' ? 'landlordAmount' : 'agentAmount'],
  );
  const defaultAmount =
    Number.isFinite(storedAmount) && storedAmount > 0
      ? storedAmount
      : role === 'landlord'
        ? split.landlordAmount
        : split.agentAmount;
  const payoutAmount = Number(amount ?? defaultAmount);

  if (!Number.isFinite(payoutAmount) || payoutAmount <= 0) {
    return sendResponse(res, 400, false, 'Payout amount must be greater than 0');
  }

  const method =
    requestedMethod ||
    (bankUuid || bankAccountNumber ? 'bank_transfer' : 'mobile_money');

  const recipientMobile = asString(
    mobile ||
      (role === 'landlord'
        ? context.property?.landlordPhone
        : context.owner?.phone),
  );

  const name = asString(
    recipientName ||
      (role === 'landlord'
        ? context.property?.landlord
        : `${context.owner?.firstName || ''} ${context.owner?.surname || ''}`),
  );

  let resolvedOperator = asString(operatorRefId);
  if (method === 'mobile_money' && !resolvedOperator) {
    resolvedOperator = inferOperatorRefId(recipientMobile);
  }

  if (method === 'mobile_money') {
    if (!recipientMobile) {
      return sendResponse(
        res,
        400,
        false,
        'A mobile number is required for a mobile money payout',
      );
    }
    if (!resolvedOperator) {
      return sendResponse(
        res,
        400,
        false,
        'operatorRefId is required when the mobile operator cannot be inferred',
      );
    }
  } else {
    if (!bankUuid || !bankAccountNumber) {
      return sendResponse(
        res,
        400,
        false,
        'bankUuid and bankAccountNumber are required for a bank payout',
      );
    }
  }

  let entry = findPayoutEntry(payment, role);
  if (!entry) {
    payment.payouts.push({
      role,
      recipientId: role === 'agent' ? context.ownerId : null,
      recipientName: name,
      mobile: recipientMobile,
      method,
      operatorRefId: resolvedOperator,
      bankUuid: asString(bankUuid),
      bankAccountName: asString(bankAccountName || name),
      bankAccountNumber: asString(bankAccountNumber),
      amount: payoutAmount,
      status: 'Pending',
    });
    entry = payment.payouts[payment.payouts.length - 1];
  }

  // Idempotent replay: do not send the same recipient their money twice.
  if (entry.status === 'Paid') {
    return sendResponse(res, 200, true, 'Payout already completed', {
      paymentId: String(payment._id),
      bookingId: payment.bookingId ? String(payment.bookingId) : null,
      payout: entry,
      status: entry.status,
    });
  }

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  // If a previous attempt is still processing, re-query it instead of creating
  // a second transfer.
  if (entry.status === 'Processing' && entry.chargeId) {
    try {
      const details = await paychangu.payoutDetails({
        chargeId: entry.chargeId,
        method: entry.method,
      });
      await updatePayoutFromProvider(payment, entry, details);
      payment.payoutStatus = derivePayoutStatus(payment);
      if (payment.payoutStatus === 'Paid') {
        payment.payoutDate = payment.payoutDate || new Date();
      }
      await payment.save();

      if (entry.status === 'Paid' || entry.status === 'Failed') {
        return sendResponse(res, 200, true, `Payout ${entry.status.toLowerCase()}`, {
          paymentId: String(payment._id),
          payout: entry,
          status: entry.status,
        });
      }
    } catch (err) {
      console.error('[payout] re-query failed:', err.message);
    }
  }

  entry.recipientId = role === 'agent' ? context.ownerId : entry.recipientId;
  entry.recipientName = name || entry.recipientName;
  entry.mobile = recipientMobile || entry.mobile;
  entry.method = method;
  entry.operatorRefId = resolvedOperator || entry.operatorRefId;
  entry.bankUuid = asString(bankUuid) || entry.bankUuid;
  entry.bankAccountName =
    asString(bankAccountName || name) || entry.bankAccountName;
  entry.bankAccountNumber =
    asString(bankAccountNumber) || entry.bankAccountNumber;
  entry.amount = payoutAmount;
  entry.status = 'Processing';
  entry.chargeId =
    entry.chargeId || `payout-${String(payment._id)}-${role}`;
  entry.requestedAt = entry.requestedAt || new Date();
  entry.failureReason = '';
  payment.payoutStatus = derivePayoutStatus(payment);
  await payment.save();

  let response;
  try {
    if (method === 'bank_transfer') {
      response = await paychangu.initializeBankPayout({
        payout_method: 'bank_transfer',
        bank_uuid: entry.bankUuid,
        amount: String(payoutAmount),
        charge_id: entry.chargeId,
        bank_account_name: entry.bankAccountName,
        bank_account_number: entry.bankAccountNumber,
      });
    } else {
      response = await paychangu.initializeMobileMoneyPayout({
        mobile_money_operator_ref_id: entry.operatorRefId,
        mobile: entry.mobile,
        amount: String(payoutAmount),
        charge_id: entry.chargeId,
        email: context.owner?.email,
        first_name: context.owner?.firstName,
        last_name: context.owner?.surname,
      });
    }
  } catch (err) {
    entry.status = 'Failed';
    entry.failureReason = `provider_payout_failed: ${err.message}`;
    payment.payoutStatus = derivePayoutStatus(payment);
    await payment.save();

    return sendResponse(
      res,
      502,
      false,
      err.message || 'Could not send the payout',
      {
        paymentId: String(payment._id),
        payout: entry,
        status: entry.status,
      },
    );
  }

  const providerStatus = classifyProviderStatus(response);
  entry.providerStatus = providerStatus;
  entry.providerRef =
    response?.data?.transaction?.ref_id ||
    response?.data?.transaction?.charge_id ||
    response?.data?.ref_id ||
    response?.data?.charge_id ||
    entry.providerRef;

  if (providerStatus === 'success') {
    entry.status = 'Paid';
    entry.completedAt = new Date();
  } else if (providerStatus === 'failed') {
    entry.status = 'Failed';
    entry.failureReason = 'provider_payout_failed';
  } else {
    entry.status = 'Processing';
  }

  payment.payoutStatus = derivePayoutStatus(payment);
  if (payment.payoutStatus === 'Paid') {
    payment.payoutDate = payment.payoutDate || new Date();
  }
  await payment.save();

  return sendResponse(res, 200, true, 'Payout submitted', {
    id: String(entry._id || ''),
    paymentId: String(payment._id),
    bookingId: payment.bookingId ? String(payment.bookingId) : null,
    landlordId: role === 'landlord' ? String(context.property?.owner || '') : null,
    landlord: role === 'landlord' ? entry.recipientName : null,
    agentId: role === 'agent' ? String(context.ownerId || '') : null,
    agentName: role === 'agent' ? entry.recipientName : null,
    amount: entry.amount,
    chargeId: entry.chargeId,
    payout: entry,
    status: entry.status,
    payoutDate: payment.payoutDate || null,
    provider: response?.data || null,
  });
};

export const settleCommission = asyncHandler(async (req, res) =>
  runPayout(req, res, 'agent'),
);

export const releasePayout = asyncHandler(async (req, res) =>
  runPayout(req, res, 'landlord'),
);

export const verifyPayout = asyncHandler(async (req, res) => {
  const { paymentId, bookingId, role, chargeId } = req.body || {};

  const payment = await findPaymentForPayout(paymentId, bookingId);
  if (!payment) {
    return sendResponse(res, 404, false, 'No payment found for this payout');
  }

  const entry =
    (role && findPayoutEntry(payment, role)) ||
    (chargeId
      ? (payment.payouts || []).find((p) => p.chargeId === chargeId)
      : null);

  if (!entry || !entry.chargeId) {
    return sendResponse(res, 404, false, 'No payout found to verify');
  }

  if (entry.status === 'Paid') {
    return sendResponse(res, 200, true, 'Payout already completed', {
      paymentId: String(payment._id),
      payout: entry,
      status: entry.status,
    });
  }

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);

  let details;
  try {
    details = await paychangu.payoutDetails({
      chargeId: entry.chargeId,
      method: entry.method,
    });
  } catch (err) {
    console.error('[verifyPayout] provider re-query failed:', err.message);
    return sendResponse(
      res,
      502,
      false,
      err.message || 'Could not verify the payout with the provider',
      { paymentId: String(payment._id), payout: entry },
    );
  }

  await updatePayoutFromProvider(payment, entry, details);
  payment.payoutStatus = derivePayoutStatus(payment);
  if (payment.payoutStatus === 'Paid') {
    payment.payoutDate = payment.payoutDate || new Date();
  }
  await payment.save();

  return sendResponse(res, 200, true, 'Payout status retrieved', {
    paymentId: String(payment._id),
    payout: entry,
    status: entry.status,
    verification: details?.data || null,
  });
});

export const getSingleChargeDetails = asyncHandler(async (req, res, next) => {
  const { chargeId } = req.params;

  if (!chargeId) {
    return sendResponse(res, 400, false, 'chargeId is required in parameters');
  }

  const payment = await Payment.findOne({ transactionRef: chargeId });
  if (!payment) {
    return sendResponse(res, 404, false, 'No payment found for this charge');
  }

  if (!(await canAccessPayment(req, payment))) {
    return sendResponse(
      res,
      403,
      false,
      'You are not allowed to view this payment',
    );
  }

  paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);
  const detailsResponse = await paychangu.singleChargeDetails({ chargeId });

  return sendResponse(
    res,
    200,
    true,
    'Charge details retrieved successfully',
    detailsResponse?.data,
  );
});

/**
 * Browser landing page for a card 3DS redirect. PayChangu sends the user back
 * here with `charge_id`; we re-query the charge so the payment settles even if
 * the webhook is delayed, then point the browser at the app.
 */
export const cardChargeReturn = asyncHandler(async (req, res) => {
  const chargeId = asString(
    req.query.charge_id || req.query.chargeId || req.query.tx_ref,
  );
  const appUrl = process.env.CLIENT_CARD_RETURN_URL || 'accofinder://payment/card';

  if (!chargeId) {
    return res.redirect(302, `${appUrl}?status=failed&reason=missing_charge_id`);
  }

  const payment = await Payment.findOne({ transactionRef: chargeId });
  if (!payment) {
    return res.redirect(302, `${appUrl}?status=failed&reason=unknown_charge`);
  }

  let outcome = 'pending';
  try {
    paychangu.auth(`Bearer ${process.env.PAYCHANGU_SECRET_KEY}`);
    const verifyResponse = await paychangu.verifyCardCharge({ chargeId });
    const evaluation = evaluateProviderResponse(payment, verifyResponse);
    outcome = evaluation.outcome;
    await applyProviderOutcome(payment, evaluation, {
      source: 'card_return',
      failurePolicy: 'hold',
      rawResponse: verifyResponse,
    });
  } catch (err) {
    console.error('[cardReturn] verify failed:', err.message);
  }

  return res.redirect(
    302,
    `${appUrl}?status=${encodeURIComponent(outcome)}&charge_id=${encodeURIComponent(
      chargeId,
    )}`,
  );
});
