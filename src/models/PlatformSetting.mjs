import mongoose from 'mongoose';

// Platform-wide, admin-controlled settings. There is exactly one document
// (keyed `platform`) so callers never have to search for "the" settings row.
const platformSettingSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'platform',
    },
    // Flat fee (in MK) a client pays to book any listing. This is what the
    // mobile app caches locally and uses at checkout, so it must be readable
    // before the user has signed in.
    bookingFee: {
      type: Number,
      min: 0,
      default: 0,
    },
    // LEGACY: per-booking agent commission (a percentage of the booking fee).
    // The revenue-split model below replaced it. It is kept only so bookings
    // created by older clients still carry a `commissionAmount`; nothing in
    // the payout path reads it.
    commissionRate: {
      type: Number,
      min: 0,
      max: 100,
      default: 10,
    },
    // Revenue split percentages (of the total collected amount P).
    // `platformPercentage` is the single admin-controlled input. The landlord
    // and agent percentages are always the equal remainder and are derived
    // server-side - never trust a split supplied by a client.
    platformPercentage: {
      type: Number,
      min: 0,
      max: 100,
      default: 3,
    },
    landlordPercentage: {
      type: Number,
      min: 0,
      max: 100,
      default: 48.5,
    },
    agentPercentage: {
      type: Number,
      min: 0,
      max: 100,
      default: 48.5,
    },
  },
  { timestamps: true },
);

// Returns the singleton settings document, creating it with defaults on first
// access. `setDefaultsOnInsert` + `$setOnInsert` keeps the upsert from
// clobbering a fee an admin has already saved.
platformSettingSchema.statics.getPlatform = function getPlatform() {
  return this.findOneAndUpdate(
    { key: 'platform' },
    { $setOnInsert: {
        key: 'platform',
        bookingFee: 0,
        commissionRate: 10,
        platformPercentage: 3,
        landlordPercentage: 48.5,
        agentPercentage: 48.5,
      }
    },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
};

export const PlatformSetting = mongoose.model('PlatformSetting', platformSettingSchema);
