import mongoose from 'mongoose';

const { Schema } = mongoose;

const outboxSchema = new Schema({
  commandId: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  junctionId: { type: Schema.Types.ObjectId, ref: 'Junction', required: true },
  commandType: { type: String, default: null, trim: true, minlength: 1 },
  payload: { type: Schema.Types.Mixed, default: null },
  desiredState: { type: Map, of: { type: String, enum: ['RED', 'YELLOW', 'GREEN'] }, required: true },
  transitionId: { type: String, default: null, trim: true },
  stage: { type: String, default: null, enum: [null, 'YELLOW', 'ALL_RED', 'TARGET_GREEN'] },
  order: { type: Number, required: true, min: 1, validate: Number.isInteger },
  correlationId: { type: String, required: true, trim: true, minlength: 1 },
  status: {
    type: String,
    required: true,
    enum: ['PENDING', 'PROCESSING', 'DISPATCHED', 'ACKNOWLEDGED', 'FAILED'],
    default: 'PENDING',
  },
  deliveryAttempts: { type: Number, required: true, default: 0, min: 0, validate: Number.isInteger },
  nextAttemptAt: { type: Date, default: null },
  ackDeadline: { type: Date, default: null },
  lastError: { type: String, default: null, trim: true },
  workerId: { type: String, default: null, trim: true },
  claimedAt: { type: Date, default: null },
  leaseExpiresAt: { type: Date, default: null },
  dispatchIdempotencyKey: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  acknowledgedAt: { type: Date, default: null },
  acknowledgedActualState: { type: Map, of: { type: String, enum: ['RED', 'YELLOW', 'GREEN'] }, default: null },
  terminalOutcome: { type: String, default: null, enum: [null, 'ACK', 'NACK', 'OFFLINE', 'TIMEOUT', 'STALE'] },
}, { timestamps: true });

outboxSchema.pre('validate', function validateStatusFields() {
  const leaseFields = [this.workerId, this.claimedAt, this.leaseExpiresAt];
  const hasLease = leaseFields.every((value) => value != null);
  const hasNoLease = leaseFields.every((value) => value == null);
  if (!hasLease && !hasNoLease) {
    this.invalidate('workerId', 'workerId, claimedAt, and leaseExpiresAt must be set together');
  }
  if (this.status === 'PROCESSING' && (!hasLease || !(this.leaseExpiresAt > this.claimedAt))) {
    this.invalidate('status', 'PROCESSING requires an active lease');
  }
  if (this.status === 'PENDING') {
    if (hasLease) this.invalidate('status', 'PENDING cannot have a lease');
    if (this.ackDeadline != null) this.invalidate('ackDeadline', 'PENDING must not have an ACK deadline');
    if (this.acknowledgedAt != null || this.acknowledgedActualState != null) {
      this.invalidate('status', 'PENDING cannot contain acknowledgement evidence');
    }
    if (this.terminalOutcome != null) {
      this.invalidate('terminalOutcome', 'PENDING must not have terminalOutcome');
    }
  }
  if (this.status === 'DISPATCHED' && (!this.ackDeadline || this.nextAttemptAt != null)) {
    this.invalidate('status', 'DISPATCHED requires ackDeadline and null nextAttemptAt');
  }
  if (this.status === 'DISPATCHED' &&
      (hasLease || this.acknowledgedAt != null || this.acknowledgedActualState != null ||
       this.terminalOutcome != null)) {
    this.invalidate('status', 'DISPATCHED cannot have a lease or acknowledgement evidence');
  }
  if (this.status === 'PROCESSING' &&
      (this.nextAttemptAt != null || this.ackDeadline != null)) {
    this.invalidate('status', 'PROCESSING requires null retry and ACK deadlines');
  }
  if (this.status === 'ACKNOWLEDGED' && (!this.acknowledgedAt || !this.acknowledgedActualState ||
      this.nextAttemptAt != null || this.ackDeadline != null)) {
    this.invalidate('status', 'ACKNOWLEDGED requires acknowledgement evidence and no deadlines');
  }
  if (this.status === 'ACKNOWLEDGED' && this.terminalOutcome !== 'ACK') {
    this.invalidate('terminalOutcome', 'ACKNOWLEDGED requires terminalOutcome ACK');
  }
  if (this.status === 'FAILED' && (!this.terminalOutcome || hasLease)) {
    this.invalidate('status', 'FAILED requires terminalOutcome and no active lease');
  }
  if (this.status === 'FAILED' &&
      (this.nextAttemptAt != null || this.ackDeadline != null)) {
    this.invalidate('status', 'FAILED must not have retry or ACK deadlines');
  }
  if (this.status === 'FAILED' &&
      !['NACK', 'OFFLINE', 'TIMEOUT', 'STALE'].includes(this.terminalOutcome)) {
    this.invalidate('terminalOutcome', 'FAILED has an unsupported terminalOutcome');
  }
  if (this.createdAt && this.nextAttemptAt && this.nextAttemptAt < this.createdAt) {
    this.invalidate('nextAttemptAt', 'nextAttemptAt cannot precede createdAt');
  }
});

outboxSchema.index({ junctionId: 1, status: 1, order: 1 });
outboxSchema.index({ status: 1, nextAttemptAt: 1 });
outboxSchema.index({ status: 1, leaseExpiresAt: 1 });
outboxSchema.index({ junctionId: 1, createdAt: 1 });
outboxSchema.index({ junctionId: 1, order: 1 }, { unique: true });

outboxSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], async function validateOutboxUpdate() {
  const query = this;
  const existing = await query.model.findOne(query.getFilter()).lean();
  if (!existing) return;

  const update = query.getUpdate() ?? {};
  const set = update.$set ?? {};
  const replacement = { ...existing, ...set };
  if (update.$inc) {
    for (const [key, increment] of Object.entries(update.$inc)) {
      replacement[key] = (replacement[key] ?? 0) + increment;
    }
  }

  await new this.model(replacement).validate();
});

export const OutboxCommand =
  mongoose.models.OutboxCommand ?? mongoose.model('OutboxCommand', outboxSchema);
export default OutboxCommand;
