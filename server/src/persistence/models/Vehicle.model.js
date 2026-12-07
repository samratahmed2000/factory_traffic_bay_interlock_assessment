import mongoose from 'mongoose';

const { Schema } = mongoose;

const vehicleSchema = new Schema({
  externalVehicleId: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  vehicleTypeKey: { type: String, required: true, trim: true, minlength: 1 },
  vehicleTypeRef: { type: Schema.Types.ObjectId, ref: 'VehicleType', default: null },
  prioritySnapshot: { type: Number, required: true, min: 0, validate: Number.isInteger },
  prioritySnapshotAt: { type: Date, required: true },
  lastProcessedSequenceNo: {
    type: Number,
    default: null,
    validate: (value) => value == null || (Number.isInteger(value) && value >= 0),
  },
  priority: { type: Number, default: null, validate: (value) => value == null || (value >= 0 && Number.isInteger(value)) },
  active: { type: Boolean, required: true, default: false },
  currentJunctionId: { type: Schema.Types.ObjectId, ref: 'Junction', default: null },
  currentDirection: { type: String, default: null, trim: true },
  arrivedAt: { type: Date, default: null },
  clearedAt: { type: Date, default: null },
}, { timestamps: true });

vehicleSchema.index({ vehicleTypeKey: 1 });
vehicleSchema.index({ vehicleTypeRef: 1 });
vehicleSchema.index({ currentJunctionId: 1, currentDirection: 1, active: 1 });

vehicleSchema.path('lastProcessedSequenceNo').validate((value) => value == null || (Number.isInteger(value) && value >= 0),
  'lastProcessedSequenceNo must be non-negative');

export const Vehicle =
  mongoose.models.Vehicle ?? mongoose.model('Vehicle', vehicleSchema);
export default Vehicle;
