import mongoose from 'mongoose';

const { Schema } = mongoose;

const transitionSchema = new Schema({
  transitionId: { type: String, required: true, trim: true },
  stage: { type: String, required: true, enum: ['YELLOW', 'ALL_RED', 'TARGET_GREEN'] },
  targetAxis: { type: String, default: null, trim: true },
  stageCommandId: { type: String, default: null, trim: true },
  stageAcknowledgedAt: { type: Date, default: null },
  stageAcknowledgedActualState: {
    type: Map,
    of: { type: String, enum: ['RED', 'YELLOW', 'GREEN'] },
    default: null,
  },
  minimumHoldDurationMs: { type: Number, default: null, min: 0, validate: Number.isInteger },
  stageDeadline: { type: Date, default: null },
}, { _id: false });

const queueSchema = new Schema({
  count: { type: Number, required: true, min: 0, validate: Number.isInteger },
  activeVehicleIds: [{ type: Schema.Types.ObjectId, ref: 'Vehicle' }],
  waitStartedAt: { type: Date, default: null },
}, { _id: false });

const pendingCommandSchema = new Schema({
  commandId: { type: String, required: true, trim: true, minlength: 1 },
  outboxId: { type: Schema.Types.ObjectId, default: null, ref: 'OutboxCommand' },
  status: { type: String, required: true, enum: ['PENDING', 'PROCESSING', 'DISPATCHED', 'ACKNOWLEDGED', 'FAILED'] },
  desiredState: { type: Map, of: { type: String, enum: ['RED', 'YELLOW', 'GREEN'] }, default: null },
  transitionId: { type: String, default: null, trim: true },
  stage: { type: String, default: null, enum: [null, 'YELLOW', 'ALL_RED', 'TARGET_GREEN'] },
  order: { type: Number, default: null, min: 1, validate: (value) => value == null || Number.isInteger(value) },
  ackDeadline: { type: Date, default: null },
}, { _id: false });

const trafficStateSchema = new Schema({
  junctionId: { type: Schema.Types.ObjectId, ref: 'Junction', required: true },
  mode: { type: String, required: true, enum: ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'] },
  desiredState: { type: Map, of: { type: String, enum: ['RED', 'YELLOW', 'GREEN'] }, required: true },
  actualState: { type: Map, of: { type: String, enum: ['RED', 'YELLOW', 'GREEN'] }, required: true },
  controllerStatus: { type: String, required: true, enum: ['ONLINE', 'OFFLINE', 'UNKNOWN', 'DEGRADED'] },
  activeTransition: { type: transitionSchema, default: null },
  pendingControllerCommand: { type: pendingCommandSchema, default: null },
  queues: { type: Map, of: queueSchema, required: true },
  reason: { type: String, required: true, trim: true, minlength: 1 },
  version: { type: Number, required: true, min: 0, validate: Number.isInteger },
  createdAt: { type: Date, required: true, default: Date.now, immutable: true },
}, { timestamps: false });

trafficStateSchema.pre('validate', function validateSnapshot() {
  for (const [key, queue] of this.queues ?? new Map()) {
    const ids = queue?.activeVehicleIds ?? [];
    if (!Array.isArray(ids) || new Set(ids.map(String)).size !== ids.length) {
      this.invalidate(`queues.${key}.activeVehicleIds`, 'activeVehicleIds must be unique');
    }
    if (!Number.isInteger(queue?.count) || queue.count < 0 || queue.count !== ids.length) {
      this.invalidate(`queues.${key}.count`, 'queue count must equal activeVehicleIds');
    }
  }

  const transition = this.activeTransition;
  if (transition) {
    const acknowledged = transition.stageAcknowledgedAt != null ||
      transition.stageAcknowledgedActualState != null;
    if (acknowledged &&
        (transition.stageAcknowledgedAt == null ||
         transition.stageAcknowledgedActualState == null)) {
      this.invalidate('activeTransition', 'ACK timestamp and actual state must be set together');
    }
    if (!acknowledged && transition.stageDeadline != null) {
      this.invalidate('activeTransition.stageDeadline', 'awaiting-ACK transitions cannot have a stage deadline');
    }
    if (transition.stage === 'YELLOW' && transition.minimumHoldDurationMs !== 5000) {
      this.invalidate('activeTransition.minimumHoldDurationMs', 'YELLOW requires a 5000 ms minimum hold');
    }
    if (transition.stage === 'ALL_RED' && transition.minimumHoldDurationMs !== 2000) {
      this.invalidate('activeTransition.minimumHoldDurationMs', 'ALL_RED requires a 2000 ms minimum hold');
    }
    if (acknowledged && ['YELLOW', 'ALL_RED'].includes(transition.stage)) {
      const expected = transition.stageAcknowledgedAt.getTime() + transition.minimumHoldDurationMs;
      if (!transition.stageDeadline || transition.stageDeadline.getTime() !== expected) {
        this.invalidate('activeTransition.stageDeadline', 'stageDeadline must equal ACK time plus minimum hold');
      }
    }
  }

  const pending = this.pendingControllerCommand;
  if (pending && (!pending.commandId || pending.status === 'ACKNOWLEDGED' || pending.status === 'FAILED')) {
    this.invalidate('pendingControllerCommand', 'pending snapshot must identify a live command');
  }
});

trafficStateSchema.index({ junctionId: 1, createdAt: 1 });
trafficStateSchema.index({ junctionId: 1, version: 1 });
trafficStateSchema.index({ mode: 1 });

export const TrafficState =
  mongoose.models.TrafficState ?? mongoose.model('TrafficState', trafficStateSchema);
export default TrafficState;
