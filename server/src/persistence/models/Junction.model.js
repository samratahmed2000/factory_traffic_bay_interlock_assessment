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
    enabled: { type: Boolean, required: true, default: true },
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
  outboxSequence: { type: Number, required: true, default: 0, min: 0, validate: Number.isInteger },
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
    if (!directions.some((direction) => direction.axis === transition.targetAxis)) {
      document.invalidate('activeTransition.targetAxis', 'active transition targetAxis must exist in configured directions');
    }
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
    if (acknowledged && transition.stageAcknowledgedActualState) {
      const ackKeys = [...transition.stageAcknowledgedActualState.keys()].sort();
      const configuredKeys = [...uniqueDirectionKeys].sort();
      if (ackKeys.length !== configuredKeys.length ||
          ackKeys.some((key, index) => key !== configuredKeys[index])) {
        document.invalidate('activeTransition.stageAcknowledgedActualState',
          'ACK actual-state keys must exactly match configured direction keys');
      }
      const ackGreenAxes = new Set();
      for (const [key, signal] of transition.stageAcknowledgedActualState) {
        const direction = directions.find((item) => item.key === key);
        if (signal === 'GREEN' && direction) ackGreenAxes.add(direction.axis);
      }
      if (ackGreenAxes.size > 1) {
        document.invalidate('activeTransition.stageAcknowledgedActualState',
          'ACK actual state cannot put multiple axes green');
      }
    }
  }

  const pending = document.pendingControllerCommand;
  if (transition?.stageCommandId && !pending) {
    document.invalidate('pendingControllerCommand',
      'a bound active-transition stage requires its pending command snapshot');
  }
  if (pending) {
    if (!pending.commandId || !pending.outboxId) {
      document.invalidate('pendingControllerCommand', 'pending command requires commandId and outboxId');
    }
    if (pending.status === 'ACKNOWLEDGED' || pending.status === 'FAILED') {
      document.invalidate('pendingControllerCommand.status', 'a pending command snapshot cannot be terminal');
    }
    if (transition) {
      if (pending.transitionId !== transition.transitionId ||
          pending.stage !== transition.stage ||
          pending.commandId !== transition.stageCommandId) {
        document.invalidate('pendingControllerCommand',
          'pending command snapshot must match active transition metadata');
      }
      const pendingState = pending.desiredState;
      const junctionDesired = document.desiredState;
      const pendingKeys = pendingState instanceof Map
        ? [...pendingState.keys()].sort()
        : Object.keys(pendingState?.toObject?.() ?? pendingState ?? {}).sort();
      const desiredKeys = junctionDesired instanceof Map
        ? [...junctionDesired.keys()].sort()
        : Object.keys(junctionDesired?.toObject?.() ?? junctionDesired ?? {}).sort();
      if (pendingKeys.length !== desiredKeys.length ||
          pendingKeys.some((key, index) => key !== desiredKeys[index]) ||
          pendingKeys.some((key) => {
            const pendingValue = pendingState instanceof Map
              ? pendingState.get(key)
              : pendingState?.[key];
            const desiredValue = junctionDesired instanceof Map
              ? junctionDesired.get(key)
              : junctionDesired?.[key];
            return pendingValue !== desiredValue;
          })) {
        document.invalidate('pendingControllerCommand.desiredState',
          'pending command desired state must match the Junction desired state');
      }
    } else {
      document.invalidate('pendingControllerCommand',
        'pending command snapshot requires an active transition');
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
  const update = query.getUpdate();
  if (!update) throw new Error('Junction query update is required');
  if (Object.keys(update).some((operator) => !['$set', '$inc'].includes(operator))) {
    throw new Error('Junction query updates support only $set and $inc');
  }
  if (Object.values(update).some((operation) => operation &&
      Object.keys(operation).some((field) => field.includes('.')))) {
    throw new Error('Only the enabled flag may be updated through Junction query operations');
  }
  if (update.$inc && Object.keys(update.$inc).some((field) =>
    !['version', 'outboxSequence'].includes(field))) {
    throw new Error('Only version and outboxSequence may be incremented through Junction query operations');
  }
  if (update.$inc && Object.keys(update.$inc).some((field) =>
    update.$inc[field] !== 1)) {
    throw new Error('Junction optimistic and Outbox sequence increments must be exactly one');
  }
  if (update.$set) {
    const fields = Object.keys(update.$set);
    const supported = new Set([
      'enabled', 'desiredState', 'actualState', 'controllerStatus',
      'activeTransition', 'pendingControllerCommand', 'mode', 'updatedAt',
      'queues',
    ]);
    if (fields.some((field) => !supported.has(field))) {
      throw new Error(`Unsupported Junction state update field: ${fields.join(', ')}`);
    }
  }
  if (update.$inc && Object.keys(update.$inc).length === 1 &&
      update.$inc.outboxSequence === 1) {
    const increments = Object.entries(update.$inc);
    return;
  }
  if (update.$set && update.$inc && update.$inc.version === 1) return;
  if (update.$set && Object.keys(update.$set).every((field) => field === 'enabled' || field === 'updatedAt')) {
    return;
  }
  throw new Error('Unsupported Junction query update operation');
}

junctionSchema.pre(['findOneAndUpdate', 'updateOne'], validateJunctionUpdate);
junctionSchema.pre('updateMany', async function rejectUnsafeJunctionUpdateMany() {
  throw new Error('updateMany is not allowed for critical Junction state');
});

junctionSchema.index({ enabled: 1 });
junctionSchema.index({ mode: 1 });
junctionSchema.index({ updatedAt: -1 });

export const Junction =
  mongoose.models.Junction ?? mongoose.model('Junction', junctionSchema);
export default Junction;
