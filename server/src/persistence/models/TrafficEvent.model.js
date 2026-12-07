import mongoose from 'mongoose';

const { Schema } = mongoose;

const trafficEventSchema = new Schema({
  eventId: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  junctionId: { type: Schema.Types.ObjectId, ref: 'Junction', required: true },
  vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', default: null },
  externalVehicleId: { type: String, required: true, trim: true, minlength: 1 },
  vehicleType: { type: String, required: true, trim: true, minlength: 1 },
  eventType: { type: String, required: true, enum: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] },
  direction: { type: String, required: true, trim: true, minlength: 1 },
  sequenceNo: { type: Number, required: true, min: 0, validate: Number.isInteger },
  eventTimestamp: { type: Date, required: true },
  processedAt: { type: Date, default: null },
  status: { type: String, required: true, enum: ['PENDING', 'PROCESSED', 'REJECTED'], default: 'PENDING' },
  rejectionReason: { type: String, default: null, trim: true },
  processingVersion: { type: Number, default: null, validate: (value) => value == null || (value >= 0 && Number.isInteger(value)) },
}, { timestamps: false });

trafficEventSchema.index({ junctionId: 1, externalVehicleId: 1, eventTimestamp: 1 });
trafficEventSchema.index({ junctionId: 1, sequenceNo: 1, eventTimestamp: 1 });
trafficEventSchema.index({ junctionId: 1, vehicleId: 1, eventTimestamp: 1 });
trafficEventSchema.index({ externalVehicleId: 1, sequenceNo: 1, eventTimestamp: 1 });
trafficEventSchema.index({ status: 1 });

trafficEventSchema.pre('validate', function validateEventProcessingResult() {
  if (this.status === 'REJECTED' && !this.rejectionReason) {
    this.invalidate('rejectionReason', 'REJECTED events require a rejectionReason');
  }
  if (this.status === 'PROCESSED' && !this.processedAt) {
    this.invalidate('processedAt', 'PROCESSED events require processedAt');
  }
  if (this.status === 'PROCESSED' && !this.vehicleId) {
    this.invalidate('vehicleId', 'PROCESSED events require a vehicle reference');
  }
  if (this.status === 'REJECTED' && this.processingVersion != null) {
    this.invalidate('processingVersion', 'REJECTED events without state mutation must not have a processingVersion');
  }
});

export const TrafficEvent =
  mongoose.models.TrafficEvent ?? mongoose.model('TrafficEvent', trafficEventSchema);
export default TrafficEvent;
