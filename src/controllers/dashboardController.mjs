import { User } from '../models/User.mjs';
import { Property } from '../models/Property.mjs';
import { Booking } from '../models/Booking.mjs';
import { Room } from '../models/Room.mjs';
import { Dispute } from '../models/Dispute.mjs';
import { Payment } from '../models/Payment.mjs';
import { PlatformSetting } from '../models/PlatformSetting.mjs';
import { deriveSplitPercentages } from '../services/paymentSettlementService.mjs';
import { UserRole } from '../models/enums/UserRole.mjs';
import { BookingStatus } from '../models/enums/BookingStatus.mjs';
import { asyncHandler, sendResponse, withIdList } from '../utils/helpers.mjs';

// A booking only represents realised revenue once its payment has been
// verified. Under the provisional-hold model a booking starts as
// PendingPayment / PaymentInFlight and can end as Expired, Failed, Cancelled or
// Refunded without ever being paid, so none of those may inflate booking value
// or platform commission. Legacy 'Paid' rows (pre-hold model) are counted too.
const CONFIRMED_BOOKING_STATUSES = [
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
];

//  Admin dashboard stats.
//
//  Every value comes from the database so the UI never shows hard-coded zeros;
//  a metric with no data yet simply returns 0 from the aggregation below. All
//  counts/amounts are aggregated server-side and returned in one payload.
export const getDashboardStats = asyncHandler(async (req, res, next) => {
  try {
    const [
      totalUsers,
      totalAgents,
      totalProperties,
      pendingVerifications,
      totalBookings,
      bookingValueAgg,
      openDisputes,
      platformSetting,
    ] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ role: UserRole.AGENT }),
      Property.countDocuments({}),
      Property.countDocuments({ verificationStatus: 'PENDING' }),
      Booking.countDocuments({}),
      Booking.aggregate([
        { $match: { status: { $in: CONFIRMED_BOOKING_STATUSES } } },
        {
          $group: {
            _id: null,
            total: { $sum: '$amount' },
            // Platform revenue is the share frozen at settlement. Legacy
            // bookings predate the split, so their share is derived from the
            // admin-set platform percentage instead of the retired
            // per-booking `commissionAmount`.
            settledPlatform: {
              $sum: {
                $cond: [
                  { $gt: [{ $ifNull: ['$platformAmount', 0] }, 0] },
                  '$platformAmount',
                  0,
                ],
              },
            },
            legacyTotal: {
              $sum: {
                $cond: [
                  { $gt: [{ $ifNull: ['$platformAmount', 0] }, 0] },
                  0,
                  { $ifNull: ['$amount', 0] },
                ],
              },
            },
          },
        },
      ]),
      Dispute.countDocuments({ status: 'Open' }),
      PlatformSetting.getPlatform(),
    ]);

    const totalBookingValue = bookingValueAgg[0]?.total || 0;
    const split = deriveSplitPercentages(platformSetting.platformPercentage);
    const platformCommission =
      (bookingValueAgg[0]?.settledPlatform || 0) +
      ((bookingValueAgg[0]?.legacyTotal || 0) * split.platform) / 100;

    const data = {
      totalUsers,
      totalAgents,
      totalProperties,
      pendingVerifications,
      totalBookings,
      totalBookingValue,
      platformCommission,
      openDisputes,
    };

    return sendResponse(res, 200, true, 'Dashboard stats retrieved', data);
  } catch (error) {
    next(error);
  }
});

//  Admin payments & commission oversight.
//
//  Returns the summary cards plus the underlying lists for the three oversight
//  tabs (payments / commissions / payouts). Values are derived from real
//  Payment and Booking rows; empty collections simply yield empty lists and
//  zero summaries.
const toPaymentsList = async () => {
  const payments = await Payment.find()
    .populate({
      path: 'bookingId',
      select: 'amount clientId clientName clientFirstName clientSurname clientEmail clientPhone',
      populate: {
        path: 'clientId',
        select: 'firstName surname email phone',
      },
    })
    .sort({ createdAt: -1 })
    .limit(100);

  let totalCollected = 0;
  let pendingCount = 0;

  const list = payments.map((p) => {
    if (p.status === 'Success') totalCollected += p.amount || 0;
    else if (p.status === 'Initiated') pendingCount += 1;

    const booking = p.bookingId || {};
    const client = booking.clientId || {};
    const userName =
      booking.clientName ||
      [client.firstName || booking.clientFirstName, client.surname || booking.clientSurname]
        .filter(Boolean)
        .join(' ') ||
      booking.clientEmail ||
      client.email ||
      booking.clientPhone ||
      client.phone ||
      '';

    return {
      paymentId: String(p._id),
      amount: p.amount || 0,
      status: p.status,
      method: p.method || '',
      date: p.paidAt
        ? p.paidAt.toISOString().slice(0, 10)
        : p.createdAt.toISOString().slice(0, 10),
      booking: booking._id ? String(booking._id) : p.bookingId ? String(p.bookingId) : '',
      bookingId: booking._id ? String(booking._id) : p.bookingId ? String(p.bookingId) : '',
      kind: 'Payment',
      user: userName,
      transactionRef: p.transactionRef || '',
    };
  });

  return { list, totalCollected, pendingCount };
};

const toCommissionsList = async () => {
  const [agents, settings] = await Promise.all([
    User.find({ role: UserRole.AGENT }).select(
      'firstName surname assignedArea',
    ),
    PlatformSetting.getPlatform(),
  ]);
  const split = deriveSplitPercentages(settings.platformPercentage);

  // Resolve the owner through the bookable item, whether the booking targets a
  // whole Property or a Room nested under one.
  const bookings = await Booking.find({
    status: { $in: CONFIRMED_BOOKING_STATUSES },
  })
    .select('amount agentAmount bookableItemId bookableItemType')
    .populate('bookableItemId');

  // Collect the property ids we need to resolve owners, avoiding a nested
  // populate that Mongoose rejects (bookableItemId may be a Property, which
  // has no `propertyId` field).
  const propertyIds = new Set();
  for (const booking of bookings) {
    const bookable = booking.bookableItemId;
    if (!bookable) continue;
    if (booking.bookableItemType === 'Property') {
      // bookable is the property itself
    } else if (booking.bookableItemType === 'Room' && bookable.propertyId) {
      propertyIds.add(String(bookable.propertyId));
    }
  }
  // Property bookings contribute their own _id
  for (const booking of bookings) {
    if (booking.bookableItemType === 'Property' && booking.bookableItemId?._id) {
      propertyIds.add(String(booking.bookableItemId._id));
    }
  }
  const properties = propertyIds.size
    ? await Property.find({ _id: { $in: [...propertyIds] } }).select('_id owner')
    : [];
  const propertyMap = new Map(properties.map((p) => [String(p._id), p]));

  // Aggregate per owner once, then read each agent's bucket by id.
  const byOwner = new Map();
  for (const booking of bookings) {
    let owner = null;
    const bookable = booking.bookableItemId;
    if (!bookable) continue;
    if (booking.bookableItemType === 'Property') {
      owner = bookable.owner || propertyMap.get(String(bookable._id))?.owner;
    } else if (booking.bookableItemType === 'Room') {
      const prop = bookable.propertyId
        ? propertyMap.get(String(bookable.propertyId))
        : null;
      owner = prop?.owner || bookable.owner;
    }
    if (!owner) continue;
    const key = String(owner);
    const agg = byOwner.get(key) || { count: 0, amount: 0 };
    agg.count += 1;
    // The agent's earning is the share recorded at settlement. Legacy rows
    // predate the split, so derive their share from the admin-set percentage
    // instead of the retired `commissionAmount`.
    agg.amount +=
      Number(booking.agentAmount) > 0
        ? booking.agentAmount
        : ((Number(booking.amount) || 0) * split.agent) / 100;
    byOwner.set(key, agg);
  }

  const commissions = agents.map((agent) => {
    const agg = byOwner.get(String(agent._id)) || { count: 0, amount: 0 };
    return {
      agent: `${agent.firstName || ''} ${agent.surname || ''}`.trim(),
      agentId: String(agent._id),
      amount: agg.amount,
      status: agg.amount > 0 ? 'Due' : 'Settled',
      bookings: agg.count,
      area: agent.assignedArea || '',
      // Every agent earns the same share under the current model.
      rate: split.agent,
    };
  });

  const commissionsDue = commissions.reduce(
    (sum, c) => (c.status === 'Due' ? sum + c.amount : sum),
    0,
  );

  return { list: commissions, commissionsDue };
};

const toPayoutsList = async () => {
  const payments = await Payment.find({
    status: 'Success',
    payoutStatus: 'Pending',
  })
    .populate('bookingId', 'amount')
    .sort({ paidAt: -1 })
    .limit(100);

  const list = payments.map((p) => ({
    paymentId: String(p._id),
    landlord: `Landlord ${String(p.bookingId?._id || '').slice(-4)}`,
    // What the landlord is owed, not the gross collected amount. Legacy rows
    // settled before the split existed have landlordAmount 0, so fall back.
    amount: Number(p.landlordAmount) > 0 ? p.landlordAmount : p.amount || 0,
    status: p.payoutStatus || 'Pending',
    property: p.bookingId ? String(p.bookingId._id || p.bookingId) : '',
    bookingId: p.bookingId ? String(p.bookingId._id || p.bookingId) : '',
    period: p.paidAt ? p.paidAt.toISOString().slice(0, 7) : '',
  }));

  return { list, payoutsPending: list.length };
};

export const getPaymentsOverview = asyncHandler(async (req, res, next) => {
  try {
    const [payments, commissions, payouts] = await Promise.all([
      toPaymentsList(),
      toCommissionsList(),
      toPayoutsList(),
    ]);

    const data = {
      totalCollected: payments.totalCollected,
      pendingCount: payments.pendingCount,
      commissionsDue: commissions.commissionsDue,
      payoutsPending: payouts.payoutsPending,
      payments: payments.list,
      commissions: commissions.list,
      payouts: payouts.list,
    };

    return sendResponse(res, 200, true, 'Payments overview retrieved', data);
  } catch (error) {
    next(error);
  }
});
