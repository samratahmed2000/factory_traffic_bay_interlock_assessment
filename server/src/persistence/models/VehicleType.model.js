import mongoose from 'mongoose';

const { Schema } = mongoose;

const vehicleTypeSchema = new Schema({
  key: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  displayName: { type: String, required: true, trim: true, minlength: 1 },
  priority: { type: Number, required: true, min: 0, validate: Number.isInteger },
  preemptionLevel: { type: Number, required: true, default: 0, min: 0, max: 3, validate: Number.isInteger },
  enabled: { type: Boolean, required: true, default: true },
}, { timestamps: true });

vehicleTypeSchema.index({ priority: -1 });

export const VehicleType =
  mongoose.models.VehicleType ?? mongoose.model('VehicleType', vehicleTypeSchema);
export default VehicleType;
