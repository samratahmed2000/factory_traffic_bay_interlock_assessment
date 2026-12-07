import mongoose from 'mongoose';

const { Schema } = mongoose;

const signalValues = ['RED', 'YELLOW', 'GREEN'];
const queueSchema = new Schema({
  count: { type: Number, required: true, min: 0, validate: Number.isInteger },
  activeVehicleIds: [{
    type: Schema.Types.ObjectId,
    ref: 'Vehicle',
  }],
  waitStartedAt: { type: Date, default: null },
}, { _id: false });

const transitionSchema = new Schema({
  transitionId: { type: String, required: true, trim: true },
  stage: { type: String, required: true, enum: ['YELLOW', 'ALL_RED', 'TARGET_GREEN'] },
  targetAxis: { type: String, required: true, trim: true },
  stageCommandId: { type: String, required: true, trim: true, minlength: 1 },
  stageAcknowledgedAt: { type: Date, default: null },
  stageAcknowledgedActualState: { type: Map, of: { type: String, enum: signalValues }, default: null },
  minimumHoldDurationMs: { type: Number, default: null, min: 0, validate: Number.isInteger },
  stageDeadline: { type: Date, default: null },
}, { _id: false });

const pendingCommandSchema = new Schema({
  commandId: { type: String, required: true, trim: true },
  outboxId: { type: Schema.Types.ObjectId, required: true, ref: 'OutboxCommand' },
  status: { type: String, required: true, enum: ['PENDING', 'PROCESSING', 'DISPATCHED', 'ACKNOWLEDGED', 'FAILED'] },
  desiredState: { type: Map, of: { type: String, enum: signalValues }, required: true },
  transitionId: { type: String, default: null, trim: true },
  stage: { type: String, default: null, enum: [null, 'YELLOW', 'ALL_RED', 'TARGET_GREEN'] },
  order: { type: Number, required: true, min: 1, validate: Number.isInteger },
  ackDeadline: { type: Date, default: null },
}, { _id: false });

const junctionSchema = new Schema({
  name: { type: String, required: true, trim: true, minlength: 1 },
  code: { type: String, required: true, trim: true, unique: true, minlength: 1 },
  enabled: { type: Boolean, required: true, default: true },
  directions: [{
    key: { type: String, required: true, trim: true, minlength: 1 },
    axis: { type: String, required: true, trim: true, minlength: 1 },
  }],
  mode: { type: String, required: true, enum: ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'], default: 'AUTOMATIC' },
  queues: { type: Map, of: queueSchema, required: true },
  desiredState: { type: Map, of: { type: String, enum: signalValues }, required: true },
  actualState: { type: Map, of: { type: String, enum: signalValues }, required: true },
  controllerStatus: { type: String, required: true, enum: ['ONLINE', 'OFFLINE', 'UNKNOWN', 'DEGRADED'], default: 'UNKNOWN' },
  activeTransition: { type: transitionSchema, default: null },
  pendingControllerCommand: { type: pendingCommandSchema, default: null },
  manualOverride: {
    type: new Schema({
      owner: { type: String, default: null, trim: true },
      direction: { type: String, default: null, trim: true },
      expiresAt: { type: Date, default: null },
      requestedAt: { type: Date, default: null },
    }, { _id: false }),
    default: null,
  },
  emergencyState: {
    type: new Schema({
      active: { type: Boolean, default: false },
      direction: { type: String, default: null, trim: true },
      vehicleIds: [{ type: Schema.Types.ObjectId, ref: 'Vehicle' }],
      enteredAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
    }, { _id: false }),
    default: null,
  },
  schedulerConfig: {
    type: new Schema({
      queueWeight: { type: Number, required: true, default: 3, min: 0, validate: Number.isInteger },
      priorityWeight: { type: Number, required: true, default: 2, min: 0, validate: Number.isInteger },
      waitingWeight: { type: Number, required: true, default: 1, min: 0, validate: Number.isInteger },
      starvationThresholdSeconds: { type: Number, required: true, default: 300, min: 0, validate: Number.isInteger },
      starvationBonus: { type: Number, required: true, default: 200, min: 0, validate: Number.isInteger },
    }, { _id: false }),
    required: true,
  },
  manualOverrideDurationMs: { type: Number, required: true, default: 300000, min: 1, validate: Number.isInteger },
  controllerAckTimeoutMs: { type: Number, required: true, default: 5000, min: 1, validate: Number.isInteger },
  version: { type: Number, required: true, default: 0, min: 0, validate: Number.isInteger },
}, { timestamps: true });

junctionSchema.path('directions').validate((directions) => {
  if (!Array.isArray(directions) || directions.length === 0) return false;
  const keys = directions.map((direction) => direction.key?.trim()).filter(Boolean);
  if (keys.length !== directions.length) return false;
  if (directions.some((direction) => !direction.axis?.trim())) return false;
  return new Set(keys).size === keys.length;
}, 'directions must contain unique, non-empty keys and axes');

function invalidateCrossField(document) {
  const directions = Array.isArray(document.directions) ? document.directions : [];
  const directionKeys = directions.map((direction) => direction.key);
  const uniqueDirectionKeys = new Set(directionKeys);

  if (directions.length > 0 && uniqueDirectionKeys.size !== directionKeys.length) {
    document.invalidate('directions', 'direction keys must be unique');
  }

  for (const field of ['queues', 'desiredState', 'actualState']) {
    if (!document[field]) continue;
    const keys = document[field] instanceof Map
      ? [...document[field].keys()]
      : Object.keys(document[field].toObject?.() ?? document[field]);
    if (field === 'queues') {
      if (keys.length !== uniqueDirectionKeys.size ||
          keys.some((key) => !uniqueDirectionKeys.has(key))) {
        document.invalidate(field, 'queues must contain exactly one entry for every configured direction');
      }
    } else if (keys.length !== uniqueDirectionKeys.size ||
        keys.some((key) => !uniqueDirectionKeys.has(key))) {
      document.invalidate(field, `${field} must contain exactly one value for every configured direction`);
    }
  }

  if (document.queues) {
    for (const [key, queue] of document.queues) {
      const ids = queue?.activeVehicleIds ?? [];
      if (!Array.isArray(ids) || new Set(ids.map(String)).size !== ids.length) {
        document.invalidate(`queues.${key}.activeVehicleIds`, 'activeVehicleIds must be unique');
      }
      if (!Number.isInteger(queue?.count) || queue.count < 0 || queue.count !== ids.length) {
        document.invalidate(`queues.${key}.count`, 'queue count must equal activeVehicleIds');
      }
    }
  }

  for (const stateField of ['desiredState', 'actualState']) {
    const state = document[stateField];
    if (!state) continue;
    const greenAxes = new Set();
    for (const [key, signal] of state) {
      const direction = directions.find((item) => item.key === key);
      if (signal === 'GREEN' && direction) greenAxes.add(direction.axis);
    }
    if (greenAxes.size > 1) {
      document.invalidate(stateField, 'a signal state cannot put multiple axes green');
    }
  }

  const transition = document.activeTransition;
  if (transition) {
    const acknowledged = transition.stageAcknowledgedAt != null ||
      transition.stageAcknowledgedActualState != null;
    if (acknowledged && transition.stageAcknowledgedAt == null) {
      document.invalidate('activeTransition.stageAcknowledgedAt', 'ACK timestamp and actual state must be set together');
    }
    if (acknowledged && transition.stageAcknowledgedActualState == null) {
      document.invalidate('activeTransition.stageAcknowledgedActualState', 'ACK timestamp and actual state must be set together');
    }
    if (!acknowledged && (transition.stageDeadline != null)) {
      document.invalidate('activeTransition.stageDeadline', 'awaiting-ACK transitions cannot have a stage deadline');
    }
    if (transition.stage === 'YELLOW' && transition.minimumHoldDurationMs !== 5000) {
      document.invalidate('activeTransition.minimumHoldDurationMs', 'YELLOW requires a 5000 ms minimum hold');
    }
    if (transition.stage === 'ALL_RED' && transition.minimumHoldDurationMs !== 2000) {
      document.invalidate('activeTransition.minimumHoldDurationMs', 'ALL_RED requires a 2000 ms minimum hold');
    }
    if (transition.stage === 'TARGET_GREEN' && transition.stageDeadline != null) {
      document.invalidate('activeTransition.stageDeadline', 'TARGET_GREEN does not require a hold deadline');
    }
    if (acknowledged && ['YELLOW', 'ALL_RED'].includes(transition.stage)) {
      const expected = transition.stageAcknowledgedAt.getTime() + transition.minimumHoldDurationMs;
      if (!transition.stageDeadline || transition.stageDeadline.getTime() !== expected) {
        document.invalidate('activeTransition.stageDeadline', 'stageDeadline must equal ACK time plus minimum hold');
      }
    }
  }

  const pending = document.pendingControllerCommand;
  if (pending) {
    if (!pending.commandId || !pending.outboxId) {
      document.invalidate('pendingControllerCommand', 'pending command requires commandId and outboxId');
    }
    if (pending.status === 'ACKNOWLEDGED' || pending.status === 'FAILED') {
      document.invalidate('pendingControllerCommand.status', 'a pending command snapshot cannot be terminal');
    }
  }
}

function junctionCrossFieldValidation(document) {
  invalidateCrossField(document);
}

junctionSchema.pre('validate', function validateCrossFields() {
  junctionCrossFieldValidation(this);
});

async function validateJunctionUpdate(next) {
  const query = this;
  const existing = await query.model.findOne(query.getFilter()).lean();
  if (!existing) return;
  const update = query.getUpdate();
  const set = update?.$set ?? update ?? {};
  const replacement = { ...existing, ...set };
  const candidate = new this.model(replacement);
  await candidate.validate();
}

junctionSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], validateJunctionUpdate);

junctionSchema.index({ enabled: 1 });
junctionSchema.index({ mode: 1 });
junctionSchema.index({ updatedAt: -1 });

export const Junction =
  mongoose.models.Junction ?? mongoose.model('Junction', junctionSchema);
export default Junction;
