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
  targetAxis: { type: String, default: null, trim: true },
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
  dispatchedAt: { type: Date, default: null },
  lastError: { type: String, default: null, trim: true },
  failureEvidence: { type: Schema.Types.Mixed, default: null },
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
    if (this.dispatchedAt != null || this.failureEvidence?.classification === 'UNCERTAIN') {
      this.invalidate('status', 'PENDING cannot contain uncertain dispatch evidence');
    }
    if (this.failureEvidence != null &&
        this.failureEvidence.classification !== 'NOT_DISPATCHED') {
      this.invalidate('failureEvidence', 'PENDING may retain only confirmed non-dispatch evidence');
    }
  }
  if (this.status === 'PROCESSING') {
    if (this.acknowledgedAt != null || this.acknowledgedActualState != null) {
      this.invalidate('status', 'PROCESSING cannot contain ACK evidence');
    }
    if (this.terminalOutcome != null) {
      this.invalidate('terminalOutcome', 'PROCESSING cannot contain terminalOutcome');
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
  if (this.status === 'DISPATCHED' && !this.dispatchedAt) {
    this.invalidate('dispatchedAt', 'DISPATCHED requires the dispatch timestamp');
  }
  if (this.status === 'PROCESSING' &&
      (this.nextAttemptAt != null || this.ackDeadline != null)) {
    this.invalidate('status', 'PROCESSING requires null retry and ACK deadlines');
  }
  if (this.status === 'ACKNOWLEDGED' && (!this.acknowledgedAt || !this.acknowledgedActualState ||
      this.nextAttemptAt != null || this.ackDeadline != null || hasLease)) {
    this.invalidate('status', 'ACKNOWLEDGED requires acknowledgement evidence and no deadlines');
  }
  if (this.status === 'ACKNOWLEDGED' && this.terminalOutcome !== 'ACK') {
    this.invalidate('terminalOutcome', 'ACKNOWLEDGED requires terminalOutcome ACK');
  }
  if (this.status === 'ACKNOWLEDGED' && this.acknowledgedAt && this.dispatchedAt &&
      this.acknowledgedAt < this.dispatchedAt) {
    this.invalidate('acknowledgedAt', 'ACK timestamp cannot precede dispatch');
  }
  if (this.status === 'ACKNOWLEDGED' && this.acknowledgedActualState) {
    const desired = this.desiredState instanceof Map
      ? Object.fromEntries(this.desiredState)
      : { ...this.desiredState };
    const actual = this.acknowledgedActualState instanceof Map
      ? Object.fromEntries(this.acknowledgedActualState)
      : { ...this.acknowledgedActualState };
    const desiredKeys = Object.keys(desired).sort();
    const actualKeys = Object.keys(actual).sort();
    if (desiredKeys.length !== actualKeys.length ||
        desiredKeys.some((key, index) => key !== actualKeys[index])) {
      this.invalidate('acknowledgedActualState', 'ACK actual-state keys must exactly match desired-state keys');
    }
    if (desiredKeys.every((key, index) => key === actualKeys[index]) &&
        desiredKeys.some((key) => desired[key] !== actual[key])) {
      this.invalidate('acknowledgedActualState', 'ACK actual state must exactly match desired state');
    }
  }
  if (this.status === 'FAILED' && (!this.terminalOutcome || hasLease)) {
    this.invalidate('status', 'FAILED requires terminalOutcome and no active lease');
  }
  if (this.status === 'FAILED' &&
      (this.nextAttemptAt != null || this.ackDeadline != null)) {
    this.invalidate('status', 'FAILED must not have retry or ACK deadlines');
  }
  if (this.status === 'FAILED' &&
      (this.acknowledgedAt != null || this.acknowledgedActualState != null)) {
    this.invalidate('status', 'FAILED cannot contain ACK evidence');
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

outboxSchema.pre(['findOneAndUpdate', 'updateOne'], async function validateOutboxUpdate() {
  const query = this;
  const update = query.getUpdate() ?? {};
  if (Object.keys(update).some((operator) => !['$set', '$inc'].includes(operator))) {
    throw new Error('Outbox updates support only top-level $set and $inc fields');
  }
  for (const operator of ['$set', '$inc']) {
    if (Object.keys(update[operator] ?? {}).some((path) => path.includes('.'))) {
      throw new Error(`Dotted ${operator} updates are unsupported for Outbox status invariants`);
    }
  }
  let lookup = query.model.findOne(query.getFilter());
  if (query.getOptions().session) lookup = lookup.session(query.getOptions().session);
  const existing = await lookup.lean();
  if (!existing) return;
  const immutableFields = [
    'commandId',
    'junctionId',
    'dispatchIdempotencyKey',
    'order',
    'transitionId',
    'stage',
    'targetAxis',
    'correlationId',
    'desiredState',
    'payload',
    'createdAt',
  ];
  const changedImmutableFields = immutableFields.filter((field) =>
    Object.prototype.hasOwnProperty.call(update.$set ?? {}, field) ||
    Object.prototype.hasOwnProperty.call(update.$inc ?? {}, field));
  if (changedImmutableFields.length > 0) {
    throw new Error(`Outbox command identity and payload are immutable: ${changedImmutableFields.join(', ')}`);
  }
  if (['ACKNOWLEDGED', 'FAILED'].includes(existing.status)) {
    const changedFields = [
      ...Object.keys(update.$set ?? {}).filter((field) => field !== 'updatedAt'),
      ...Object.keys(update.$inc ?? {}),
    ];
    if (changedFields.length > 0) {
      throw new Error(`${existing.status} Outbox commands are terminal and immutable`);
    }
  }
  const replacement = { ...existing, ...(update.$set ?? {}) };
  for (const [path, increment] of Object.entries(update.$inc ?? {})) {
    replacement[path] = (replacement[path] ?? 0) + increment;
  }
  if (replacement.status !== existing.status) {
    const allowed = {
      PENDING: ['PROCESSING', 'FAILED'],
      PROCESSING: ['PENDING', 'DISPATCHED', 'FAILED'],
      DISPATCHED: ['ACKNOWLEDGED', 'FAILED'],
      ACKNOWLEDGED: [],
      FAILED: [],
    };
    if (!allowed[existing.status]?.includes(replacement.status)) {
      throw new Error(`Invalid Outbox status transition ${existing.status} -> ${replacement.status}`);
    }
    if (existing.status === 'PROCESSING' && replacement.status === 'PENDING' &&
        (replacement.failureEvidence?.classification !== 'NOT_DISPATCHED' ||
         replacement.dispatchedAt != null)) {
      throw new Error('PROCESSING may return to PENDING only with confirmed non-dispatch evidence');
    }
  }
  await new query.model(replacement).validate();
});

outboxSchema.pre('updateMany', async function rejectUnsafeOutboxUpdateMany() {
  throw new Error('updateMany is not allowed for Outbox commands with cross-field invariants');
});

export const OutboxCommand =
  mongoose.models.OutboxCommand ?? mongoose.model('OutboxCommand', outboxSchema);
export default OutboxCommand;
