import crypto from 'crypto';
import request from 'supertest';
import app from '../../app.mjs';
import paychangu from '../../utils/paychangu.mjs';
import { User } from '../../models/User.mjs';
import { Property } from '../../models/Property.mjs';
import { Room } from '../../models/Room.mjs';
import { Booking } from '../../models/Booking.mjs';
import { Payment } from '../../models/Payment.mjs';
import { BookingStatus } from '../../models/enums/BookingStatus.mjs';
import { PaymentStatus } from '../../models/enums/PaymentStatus.mjs';
import { createTestUser } from '../../test-utils/testUser.mjs';
import {
  SPLIT_PERCENTAGES,
  classifyProviderStatus,
  computePaymentSplit,
  deriveSplitPercentages,
  evaluateProviderResponse,
} from '../../services/paymentSettlementService.mjs';

describe('Payment settlement', () => {
  describe('computePaymentSplit', () => {
    it('splits the total into 3 / 48.5 / 48.5 and the parts add up', () => {
      const split = computePaymentSplit(40000);

      expect(SPLIT_PERCENTAGES).toEqual({
        platform: 3,
        landlord: 48.5,
        agent: 48.5,
      });
      expect(split.platformAmount).toBe(1200);
      expect(split.landlordAmount).toBe(19400);
      expect(split.agentAmount).toBe(19400);
      expect(
        split.platformAmount + split.landlordAmount + split.agentAmount,
      ).toBe(40000);
    });

    it('never loses a cent to rounding', () => {
      for (const total of [0.01, 1, 999.99, 12345.67, 55000]) {
        const split = computePaymentSplit(total);
        const sum =
          split.platformAmount + split.landlordAmount + split.agentAmount;
        expect(Math.round(sum * 100)).toBe(Math.round(total * 100));
      }
    });

    it('gives the landlord and agent the equal remainder of an admin-set platform share', () => {
      const split = computePaymentSplit(40000, 10);

      expect(split.platformAmount).toBe(4000);
      expect(split.landlordAmount).toBe(18000);
      expect(split.agentAmount).toBe(18000);
      expect(split.platformPercentage).toBe(10);
      expect(split.landlordPercentage).toBe(45);
      expect(split.agentPercentage).toBe(45);
    });

    it('derives equal partner percentages that always total 100', () => {
      for (const platform of [0, 3, 5, 7.5, 33.3, 100]) {
        const split = deriveSplitPercentages(platform);
        expect(split.landlord).toBe(split.agent);
        expect(split.platform + split.landlord + split.agent).toBeCloseTo(100, 6);
      }
    });
  });

  describe('classifyProviderStatus', () => {
    it('prefers data.status over a successful wrapper status', () => {
      expect(
        classifyProviderStatus({
          status: 'successful',
          data: { status: 'pending' },
        }),
      ).toBe('pending');

      expect(
        classifyProviderStatus({
          status: 'successful',
          data: { status: 'success' },
        }),
      ).toBe('success');
    });

    it('reads data.transaction.status for bank/card verify', () => {
      expect(
        classifyProviderStatus({
          status: 'successful',
          data: { transaction: { status: 'failed' } },
        }),
      ).toBe('failed');
    });

    it('reads a top-level status (webhook body)', () => {
      expect(classifyProviderStatus({ status: 'success' })).toBe('success');
    });
  });

  describe('evaluateProviderResponse', () => {
    const payment = { amount: 40000 };

    it('accepts the MK alias of MWK', () => {
      const evaluation = evaluateProviderResponse(payment, {
        status: 'successful',
        data: { status: 'success', amount: 40000, currency: 'MK' },
      });
      expect(evaluation.outcome).toBe('success');
    });

    it('accepts a provider amount greater than expected', () => {
      const evaluation = evaluateProviderResponse(payment, {
        data: { status: 'success', amount: 42000, currency: 'MWK' },
      });
      expect(evaluation.outcome).toBe('success');
    });

    it('fails a successful charge that is below the expected amount', () => {
      const evaluation = evaluateProviderResponse(payment, {
        data: { status: 'success', amount: 39999, currency: 'MWK' },
      });
      expect(evaluation.outcome).toBe('failed');
      expect(evaluation.reason).toBe('provider_amount_below_expected');
    });

    it('leaves pending charges pending', () => {
      const evaluation = evaluateProviderResponse(payment, {
        data: { status: 'pending' },
      });
      expect(evaluation.outcome).toBe('pending');
    });
  });

  describe('POST /api/payments/webhook/paychangu', () => {
    let clientUser;
    let ownerUser;
    let property;
    let room;
    let booking;
    let payment;
    const secret = 'test-webhook-secret';

    const sign = (body) =>
      crypto.createHmac('sha256', secret).update(body).digest('hex');

    beforeAll(async () => {
      ({ user: clientUser } = await createTestUser({
        firstName: 'Webhook',
        surname: 'Client',
        email: 'webhook-client@test.com',
      }));
      ({ user: ownerUser } = await createTestUser({
        firstName: 'Webhook',
        surname: 'Owner',
        email: 'webhook-owner@test.com',
        role: 'AGENT',
      }));

      property = await Property.create({
        title: 'Webhook property',
        owner: ownerUser._id,
        landlord: 'Webhook Owner',
        landlordPhone: '+265991000000',
      });

      room = await Room.create({
        propertyId: property._id,
        type: 'Single',
        bookingFee: 40000,
        rentalFee: 40000,
        available: true,
      });

      booking = await Booking.create({
        clientId: clientUser._id,
        bookableItemType: 'Room',
        bookableItemId: room._id,
        bookingDate: new Date(),
        status: BookingStatus.PAYMENT_IN_FLIGHT,
        amount: 40000,
        commissionAmount: 4000,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      room.holdRef = booking._id;
      room.holdExpiresAt = booking.expiresAt;
      await room.save();

      payment = await Payment.create({
        bookingId: booking._id,
        amount: 40000,
        method: 'mobile_money',
        status: PaymentStatus.INITIATED,
        transactionRef: 'webhook-charge-1',
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      delete process.env.PAYCHANGU_WEBHOOK_SECRET;
    });

    it('refuses webhooks when no secret is configured', async () => {
      delete process.env.PAYCHANGU_WEBHOOK_SECRET;

      const raw = JSON.stringify({ status: 'success', charge_id: 'webhook-charge-1' });
      const res = await request(app)
        .post('/api/payments/webhook/paychangu')
        .set('Content-Type', 'application/json')
        .set('Signature', sign(raw))
        .send(raw);

      expect(res.statusCode).toBe(503);
    });

    it('rejects a bad signature', async () => {
      process.env.PAYCHANGU_WEBHOOK_SECRET = secret;

      const raw = JSON.stringify({ status: 'success', charge_id: 'webhook-charge-1' });
      const res = await request(app)
        .post('/api/payments/webhook/paychangu')
        .set('Content-Type', 'application/json')
        .set('Signature', 'deadbeef')
        .send(raw);

      expect(res.statusCode).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it('re-queries the provider and settles the payment and booking', async () => {
      process.env.PAYCHANGU_WEBHOOK_SECRET = secret;
      jest.spyOn(paychangu, 'verifyDirectChargeStatus').mockResolvedValue({
        status: 'successful',
        data: {
          status: 'success',
          amount: 40000,
          currency: 'MK',
          charge_id: 'webhook-charge-1',
        },
      });

      const raw = JSON.stringify({
        event_type: 'api.charge',
        status: 'success',
        charge_id: 'webhook-charge-1',
        amount: 40000,
        currency: 'MK',
      });
      const res = await request(app)
        .post('/api/payments/webhook/paychangu')
        .set('Content-Type', 'application/json')
        .set('Signature', sign(raw))
        .send(raw);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);

      const settledPayment = await Payment.findById(payment._id);
      expect(settledPayment.status).toBe(PaymentStatus.SUCCESS);
      expect(settledPayment.platformAmount).toBe(1200);
      expect(settledPayment.landlordAmount).toBe(19400);
      expect(settledPayment.agentAmount).toBe(19400);
      expect(settledPayment.settlementSource).toBe('webhook');

      const settledBooking = await Booking.findById(booking._id);
      expect(settledBooking.status).toBe(BookingStatus.CONFIRMED);
      expect(settledBooking.platformAmount).toBe(1200);
      expect(settledBooking.landlordAmount).toBe(19400);
      expect(settledBooking.agentAmount).toBe(19400);

      const settledRoom = await Room.findById(room._id);
      expect(settledRoom.available).toBe(false);
    });

    it('does not regress a settled payment when a later webhook says pending', async () => {
      process.env.PAYCHANGU_WEBHOOK_SECRET = secret;
      jest.spyOn(paychangu, 'verifyDirectChargeStatus').mockResolvedValue({
        data: { status: 'pending' },
      });

      const raw = JSON.stringify({
        status: 'pending',
        charge_id: 'webhook-charge-1',
      });
      const res = await request(app)
        .post('/api/payments/webhook/paychangu')
        .set('Content-Type', 'application/json')
        .set('Signature', sign(raw))
        .send(raw);

      expect(res.statusCode).toBe(200);

      const stillSettled = await Payment.findById(payment._id);
      expect(stillSettled.status).toBe(PaymentStatus.SUCCESS);
    });
  });
});
