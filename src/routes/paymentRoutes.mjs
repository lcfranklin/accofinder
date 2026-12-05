import express from 'express';
import {
  processMobilePayment,
  processBankPayment,
  processCardPayment,
  getSupportedMomoOperators,
  verifyMobilePayment,
  handlePaychanguWebhook,
  getSingleChargeDetails,
  cardChargeReturn,
  getPayments,
  getPaymentsByUser,
  getPaymentsByBooking,
  cancelPayment,
  refundPayment,
  settleCommission,
  releasePayout,
  verifyPayout,
} from '../controllers/paymentController.mjs';

import { isAuthenticated, checkRole } from '../middleware/authMiddleware.mjs';
import { validateRequest } from '../middleware/requestValidationMiddleware.mjs';
import {
  processMobilePaymentSchema,
  verifyPaymentSchema,
} from '../validators/paymentSchema.mjs';

const paymentRoutes = express.Router();

// PayChangu webhook. Unauthenticated by design: authenticity is proven by the
// HMAC-SHA256 `Signature` header over the raw request body. Must stay above the
// authenticated routes so it can never be shadowed by one.
paymentRoutes.post('/webhook/paychangu', handlePaychanguWebhook);

// Get list of supported mobile money operators
paymentRoutes.get('/operators', isAuthenticated, getSupportedMomoOperators);

// Initiate mobile money payment for a booking
paymentRoutes.post(
  '/process/:bookingId',
  isAuthenticated,
  checkRole(['CLIENT']),
  validateRequest(processMobilePaymentSchema),
  processMobilePayment,
);

// Initiate a bank-transfer direct charge for a booking
paymentRoutes.post(
  '/process-bank/:bookingId',
  isAuthenticated,
  checkRole(['CLIENT']),
  processBankPayment,
);

// Initiate a card direct charge for a booking. Card data is forwarded to
// PayChangu; this server never stores PAN/CVV.
paymentRoutes.post(
  '/process-card/:bookingId',
  isAuthenticated,
  checkRole(['CLIENT']),
  processCardPayment,
);

// Verify payment status by charge ID
paymentRoutes.get(
  '/verify/:chargeId',
  isAuthenticated,
  validateRequest(verifyPaymentSchema, 'params'),
  verifyMobilePayment,
);

// Card 3DS return page (browser redirect from PayChangu, not the app)
paymentRoutes.get('/card/return', cardChargeReturn);

// Get single charge details from PayChangu
paymentRoutes.get(
  '/details/:chargeId',
  isAuthenticated,
  getSingleChargeDetails,
);

// Payment history (paginated, role-scoped)
paymentRoutes.get('/', isAuthenticated, getPayments);

// Get the latest payment for a user (supports the app's payment refresh)
paymentRoutes.get('/user/:userId', isAuthenticated, getPaymentsByUser);

// Get the latest payment for a booking (payment status refresh)
paymentRoutes.get('/booking/:bookingId', isAuthenticated, getPaymentsByBooking);

// Cancel a payment (returns booking to PENDING and releases the room)
paymentRoutes.post('/cancel', isAuthenticated, cancelPayment);
// Refund a successful payment (admin/support)
paymentRoutes.post('/refund', isAuthenticated, checkRole(['ADMIN']), refundPayment);
// Settle agent commission
paymentRoutes.post('/commissions/settle', isAuthenticated, checkRole(['ADMIN']), settleCommission);
// Release landlord payout
paymentRoutes.post('/payouts/release', isAuthenticated, checkRole(['ADMIN']), releasePayout);
// Re-query a previously submitted payout (idempotent status refresh)
paymentRoutes.post('/payouts/verify', isAuthenticated, checkRole(['ADMIN']), verifyPayout);

export default paymentRoutes;
