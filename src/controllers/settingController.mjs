import { PlatformSetting } from '../models/PlatformSetting.mjs';
import { deriveSplitPercentages } from '../services/paymentSettlementService.mjs';
import { asyncHandler, sendResponse } from '../utils/helpers.mjs';

// The platform's share is the only admin-tunable part of the revenue split.
// The landlord and the agent always receive the remainder in equal halves, so
// the API derives their percentages rather than trusting those sent by a
// client. Keeping the derivation in one place also means GET and PUT can never
// return inconsistent values.
const splitPayload = (settings) => {
  const split = deriveSplitPercentages(settings.platformPercentage);

  return {
    bookingFee: settings.bookingFee,
    platformPercentage: split.platform,
    landlordPercentage: split.landlord,
    agentPercentage: split.agent,
  };
};

// GET /api/settings/platform
// Public: the booking fee and revenue split are shown to every client on the
// booking screen, so the app can fetch them on startup before the user has
// authenticated.
export const getPlatformSettings = asyncHandler(async (req, res, next) => {
  try {
    const settings = await PlatformSetting.getPlatform();

    return sendResponse(
      res,
      200,
      true,
      'Platform settings fetched',
      splitPayload(settings),
    );
  } catch (error) {
    next(error);
  }
});

// PUT /api/settings/platform  (ADMIN)
export const updatePlatformSettings = asyncHandler(async (req, res, next) => {
  try {
    const {
      bookingFee,
      platformPercentage,
    } = req.validatedData || req.body;

    const update = {};
    if (bookingFee !== undefined) update.bookingFee = bookingFee;

    if (platformPercentage !== undefined) {
      const split = deriveSplitPercentages(platformPercentage);
      update.platformPercentage = split.platform;
      // Persist the derived values too so other readers (and older clients
      // that still fetch these fields) see a consistent split.
      update.landlordPercentage = split.landlord;
      update.agentPercentage = split.agent;
    }

    if (Object.keys(update).length === 0) {
      return sendResponse(res, 400, false, 'No settings provided to update');
    }

    const settings = await PlatformSetting.findOneAndUpdate(
      { key: 'platform' },
      { $set: update, $setOnInsert: { key: 'platform' } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );

    return sendResponse(
      res,
      200,
      true,
      'Platform settings updated',
      splitPayload(settings),
    );
  } catch (error) {
    next(error);
  }
});
