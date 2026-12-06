import mongoose from 'mongoose';
import { PropertyType } from './enums/PropertyType.mjs';

const physicalAddressSchema = new mongoose.Schema(
  {
    district: { type: String, trim: true },
    village: { type: String, trim: true },
  },
  { _id: false },
);

const propertySchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    bookingFee: {
      type: Number,
      min: 0,
      default: 0,
    },
    rentalFee: {
      type: Number,
      min: 0,
      default: 0,
    },

    propertyType: {
      type: String,
      enum: Object.values(PropertyType),
      default: PropertyType.WHOLE,
      uppercase: true,
    },

    physicalAddress: { type: physicalAddressSchema, default: () => ({}) },

    verificationStatus: {
      type: String,
      enum: ['PENDING', 'VERIFIED', 'REJECTED', 'DRAFT'],
      default: 'PENDING',
    },

    verificationReason: { type: String, trim: true, default: '' },

    // Admin user who approved this listing (VERIFIED). Stores a reference to
    // the User plus a denormalized name so clients can show "approved by"
    // without an extra users round-trip. Cleared when the listing moves away
    // from VERIFIED.
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    approvedByName: { type: String, trim: true, default: '' },

    // Admin user who rejected this listing (REJECTED). Stores a reference to
    // the User plus a denormalized name so clients can show "rejected by"
    // without an extra users round-trip. Cleared when the listing moves away
    // from REJECTED.
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    rejectedByName: { type: String, trim: true, default: '' },

    amenities: { type: [String], default: [] },

    landlord: { type: String, trim: true },
    landlordPhone: { type: String, trim: true },

    isActive: { type: Boolean, default: true },

    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    available: {
      type: Boolean,
      default: true,
    },
    media: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Media' }],
  },
  { timestamps: true },
);

// A listing is unique for an owner at a complete district/village address.
// Incomplete legacy addresses are excluded so they do not all collide.
propertySchema.index(
  {
    owner: 1,
    'physicalAddress.district': 1,
    'physicalAddress.village': 1,
  },
  {
    unique: true,
    name: 'unique_owner_physical_address',
    partialFilterExpression: {
      'physicalAddress.district': { $type: 'string' },
      'physicalAddress.village': { $type: 'string' },
    },
  },
);

propertySchema.pre('validate', function setInitialAvailability() {
  if (this.isNew) {
    this.available = this.propertyType === PropertyType.WHOLE;
  }
});

export const Property = mongoose.model('Property', propertySchema);
