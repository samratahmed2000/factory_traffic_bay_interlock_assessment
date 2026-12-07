import mongoose from 'mongoose';

const { Schema } = mongoose;

const auditLogSchema = new Schema({
  junctionId: { type: Schema.Types.ObjectId, ref: 'Junction', default: null },
  entityType: { type: String, default: null, trim: true },
  entityId: { type: Schema.Types.Mixed, default: null },
  eventType: { type: String, required: true, trim: true, minlength: 1, immutable: true },
  direction: { type: String, default: null, trim: true, immutable: true },
  axis: { type: String, default: null, trim: true, immutable: true },
  mode: { type: String, required: true, trim: true, minlength: 1, immutable: true },
  actorType: { type: String, required: true, enum: ['OPERATOR', 'SYSTEM', 'CONTROLLER', 'TELEMETRY'] },
  actorId: { type: Schema.Types.Mixed, default: null },
  correlationId: { type: String, required: true, trim: true, minlength: 1 },
  idempotencyKey: { type: String, required: true, unique: true, trim: true, minlength: 1 },
  previousState: { type: Schema.Types.Mixed, default: null },
  newState: { type: Schema.Types.Mixed, default: null },
  operationDetails: { type: Schema.Types.Mixed, default: null },
  controllerResponse: { type: String, default: null, trim: true },
  outcome: { type: String, required: true, enum: ['ACCEPTED', 'REJECTED', 'DEGRADED', 'FAIL_SAFE'] },
  reason: { type: String, default: null, trim: true },
  createdAt: { type: Date, required: true, default: Date.now, immutable: true },
}, { timestamps: false });

auditLogSchema.index({ junctionId: 1, createdAt: 1 });
auditLogSchema.index({ junctionId: 1, eventType: 1, createdAt: 1 });
auditLogSchema.index({ junctionId: 1, direction: 1, createdAt: 1 });
auditLogSchema.index({ junctionId: 1, mode: 1, createdAt: 1 });
auditLogSchema.index({ junctionId: 1, correlationId: 1, eventType: 1 });

auditLogSchema.pre('save', function enforceAppendOnly() {
  if (!this.isNew) throw new mongoose.Error.DocumentNotFoundError('AuditLog records are append-only');
});

const appendOnlyOperations = [
  'findOneAndUpdate',
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'findOneAndDelete',
  'deleteMany',
];

for (const operation of appendOnlyOperations) {
  auditLogSchema.pre(operation, function rejectAuditMutation() {
    throw new mongoose.Error.DocumentNotFoundError('AuditLog records are append-only');
  });
}

export const AuditLog =
  mongoose.models.AuditLog ?? mongoose.model('AuditLog', auditLogSchema);
export default AuditLog;
