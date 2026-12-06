import Joi from 'joi';

export const updatePlatformSettingSchema = Joi.object({
  bookingFee: Joi.number().min(0).optional().messages({
    'number.base': 'Booking fee must be a number',
    'number.min': 'Booking fee cannot be negative',
  }),
  commissionRate: Joi.number().min(0).max(100).forbidden().messages({
    'any.unknown': 'Per-agent commission is retired; set platformPercentage instead',
    'any.forbidden': 'Per-agent commission is retired; set platformPercentage instead',
  }),
  platformPercentage: Joi.number().min(0).max(100).optional().messages({
    'number.base': 'Platform percentage must be a number',
    'number.min': 'Platform percentage cannot be negative',
    'number.max': 'Platform percentage cannot exceed 100',
  }),
}).min(1).messages({
  'object.min': 'Provide at least one setting to update',
});
