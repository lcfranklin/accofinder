import mongoose from 'mongoose';
import { PaymentStatus } from './enums/PaymentStatus.mjs';

// One payout instruction per revenue recipient (landlord / agent). The platform
// share is retained in the PayChangu balance and therefore has no payout row.
const payoutEntrySchema = new mongoose.Schema(
  {
    role: {
      type: String,
      enum: ['platform', 'landlord', 'agent'],
      required: true,
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    recipientName: { type: String, trim: true, default: '' },
    mobile: { type: String, trim: true, default: '' },
    method: {
      type: String,
      enum: ['mobile_money', 'bank_transfer'],
      default: 'mobile_money',
    },
    operatorRefId: { type: String, trim: true, default: '' },
    bankUuid: { type: String, trim: true, default: '' },
    bankAccountName: { type: String, trim: true, default: '' },
    bankAccountNumber: { type: String, trim: true, default: '' },
    amount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['Pending', 'Processing', 'Paid', 'Failed'],
      default: 'Pending',
    },
    chargeId: { type: String, trim: true, default: '' },
    providerRef: { type: String, trim: true, default: '' },
    providerStatus: { type: String, trim: true, default: '' },
    requestedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    failureReason: { type: String, trim: true, default: '' },
  },
  { _id: true },
);

const paymentSchema = new mongoose.Schema(
  {
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      required: true,
    },
    amount: { type: Number, required: true },
    method: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(PaymentStatus),
      default: PaymentStatus.INITIATED,
    },
    transactionRef: { type: String, required: true, unique: true },

    // --- Revenue split (computed server-side on settlement) ---
    // P = amount collected. The platform takes the admin-configured share and
    // the landlord and agent split the remainder equally.
    platformAmount: { type: Number, default: 0 },
    landlordAmount: { type: Number, default: 0 },
    agentAmount: { type: Number, default: 0 },
    platformPercentage: { type: Number, default: 3 },
    landlordPercentage: { type: Number, default: 48.5 },
    agentPercentage: { type: Number, default: 48.5 },
    splitAt: { type: Date, default: null },
    settlementSource: { type: String, trim: true, default: '' },

    // --- Payout bookkeeping ---
    payoutStatus: { type: String, required: true, default: 'Pending' },
    payoutDate: { type: Date },
    payouts: { type: [payoutEntrySchema], default: [] },

    // Provider payload captured when a bank-transfer charge exposes the
    // account the client must pay into.
    paymentAccountDetails: { type: mongoose.Schema.Types.Mixed, default: null },
    authorizationUrl: { type: String, default: '' },

    paidAt: { type: Date },
    // Reconciliation tracking
    lastCheckedAt: { type: Date },
    reconcileAttempts: { type: Number, default: 0 },
    failureReason: { type: String },
    failedAt: { type: Date },
    // Optional provider response snapshot for audit
    lastProviderStatus: { type: String },
    lastProviderResponse: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true },
);

paymentSchema.index({ status: 1, createdAt: 1 });
paymentSchema.index({ bookingId: 1 });

export const Payment = mongoose.model('Payment', paymentSchema);
