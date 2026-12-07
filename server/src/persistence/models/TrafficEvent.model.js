import mongoose from 'mongoose';

const { Schema } = mongoose;

const requestPayloadSchema = new Schema({
  event_id: { type: String, required: true },
  vehicle_id: { type: String, required: true },
  vehicle_type: { type: String, required: true },
  sequence_no: { type: Number, required: true, validate: Number.isInteger },
  timestamp: { type: String, required: true },
  junctionId: { type: String, required: true },
  direction: { type: String, required: true },
  eventType: { type: String, required: true },
}, { _id: false, strict: 'throw' });

const processingResultSchema = new Schema({
  outcome: { type: String, required: true, enum: ['ACCEPTED', 'REJECTED'] },
  eventId: { type: String, required: true },
  status: { type: String, required: true, enum: ['PROCESSED', 'REJECTED'] },
  vehicleId: { type: String, default: null },
  junctionId: { type: String, required: true },
  direction: { type: String, required: true },
  eventType: { type: String, required: true, enum: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] },
  sequenceNo: { type: Number, required: true, validate: Number.isInteger },
  outboxCommandId: { type: String, default: null },
  rejectionReason: { type: String, default: null },
  prioritySnapshot: { type: Number, default: null, min: 0, validate: (value) => value == null || Number.isInteger(value) },
  schedulerDecision: { type: Schema.Types.Mixed, default: null },
}, { _id: false, strict: 'throw' });

const trafficEventSchema = new Schema({
  eventId: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  requestPayload: { type: requestPayloadSchema, required: true, immutable: true },
  junctionId: { type: Schema.Types.ObjectId, ref: 'Junction', required: true },
  vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', default: null },
  externalVehicleId: { type: String, required: true, trim: true, minlength: 1 },
  vehicleType: { type: String, required: true, trim: true, minlength: 1 },
  eventType: { type: String, required: true, enum: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] },
  direction: { type: String, required: true, trim: true, minlength: 1 },
  sequenceNo: { type: Number, required: true, min: 1, validate: Number.isInteger },
  eventTimestamp: { type: Date, required: true },
  prioritySnapshot: { type: Number, default: null, min: 0, validate: (value) => value == null || Number.isInteger(value) },
  processedAt: { type: Date, default: null },
  status: { type: String, required: true, enum: ['PENDING', 'PROCESSED', 'REJECTED'], default: 'PENDING' },
  rejectionReason: { type: String, default: null, trim: true },
  processingVersion: { type: Number, default: null, validate: (value) => value == null || (value >= 0 && Number.isInteger(value)) },
  processingResult: { type: processingResultSchema, default: null },
}, { timestamps: false });

trafficEventSchema.index({ junctionId: 1, externalVehicleId: 1, eventTimestamp: 1 });
trafficEventSchema.index({ junctionId: 1, sequenceNo: 1, eventTimestamp: 1 });
trafficEventSchema.index({ junctionId: 1, vehicleId: 1, eventTimestamp: 1 });
trafficEventSchema.index({ externalVehicleId: 1, sequenceNo: 1, eventTimestamp: 1 });
trafficEventSchema.index({ status: 1 });

trafficEventSchema.pre('validate', function validateEventProcessingResult() {
  if (this.status === 'PENDING' && this.processingResult != null) {
    this.invalidate('processingResult', 'PENDING events cannot have a completed result');
  }
  if (this.status !== 'PENDING' && !this.processingResult) {
    this.invalidate('processingResult', 'Completed events require a durable processingResult');
  }
  if (this.processingResult) {
    const expectedOutcome = this.status === 'PROCESSED' ? 'ACCEPTED' : 'REJECTED';
    if (this.processingResult.outcome !== expectedOutcome ||
        this.processingResult.eventId !== this.eventId ||
        this.processingResult.status !== this.status) {
      this.invalidate('processingResult', 'processingResult must match the event status and identity');
    }
  }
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

trafficEventSchema.pre('save', async function guardSavedResultMutation() {
  if (this.isNew ||
      (!this.isModified('processingResult') && !this.isModified('status'))) return;
  let lookup = this.constructor.findById(this._id);
  const session = this.$session();
  if (session) lookup = lookup.session(session);
  const existing = await lookup.lean();
  if (existing?.processingResult != null) {
    throw new Error('A completed TrafficEvent processingResult and status are immutable');
  }
});

async function guardCompletedResultMutation() {
  const update = this.getUpdate() ?? {};
  const operations = Object.keys(update).some((key) => key.startsWith('$'))
    ? Object.values(update)
    : [update];
  const updatedPaths = operations.flatMap((operation) =>
    operation && typeof operation === 'object' ? Object.keys(operation) : []);
  const changesResult = updatedPaths.some((path) =>
    path === 'processingResult' || path.startsWith('processingResult.') ||
    path === 'status');
  if (!changesResult) return;

  const session = this.getOptions().session;
  let lookup = this.op === 'updateMany'
    ? this.model.find(this.getFilter())
    : this.model.findOne(this.getFilter());
  if (session) lookup = lookup.session(session);
  const existingEvents = await lookup.lean();
  const events = Array.isArray(existingEvents) ? existingEvents : [existingEvents];
  const setFields = update.$set ?? update;
  for (const existing of events) {
    if (!existing) continue;
    if (existing.processingResult != null &&
        changesResult) {
      throw new Error('A completed TrafficEvent processingResult and status are immutable');
    }
    if (['PROCESSED', 'REJECTED'].includes(setFields.status) &&
        !Object.prototype.hasOwnProperty.call(setFields, 'processingResult')) {
      throw new Error('Completing a TrafficEvent requires a processingResult');
    }
    if (Object.prototype.hasOwnProperty.call(setFields, 'processingResult') &&
        setFields.status === 'PENDING') {
      throw new Error('A processingResult cannot be attached to a PENDING event');
    }
  }
}

trafficEventSchema.pre(
  ['findOneAndUpdate', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndReplace'],
  guardCompletedResultMutation,
);

export const TrafficEvent =
  mongoose.models.TrafficEvent ?? mongoose.model('TrafficEvent', trafficEventSchema);
export default TrafficEvent;
