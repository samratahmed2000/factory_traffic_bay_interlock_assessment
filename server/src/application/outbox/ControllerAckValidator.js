import { validateControllerAck } from '../../controller/ControllerAdapter.js';
import { SIGNAL_VALUES } from '../../domain/index.js';

export class ControllerAckValidationError extends Error {
  constructor(message, code = 'INVALID_CONTROLLER_ACK') {
    super(message);
    this.name = 'ControllerAckValidationError';
    this.code = code;
  }
}

function id(value) {
  if (typeof value === 'string') return value;
  if (value != null && typeof value.toHexString === 'function') return value.toHexString();
  if (value != null) return value.toString();
  return null;
}

function plainState(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  return value && typeof value === 'object' ? { ...value } : null;
}

function exactKeys(left, right) {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index]);
}

function validateGreenSafety(state, directions) {
  if (!Array.isArray(directions) || directions.length === 0) {
    throw new ControllerAckValidationError(
      'Configured junction directions are required to validate ACK safety.',
      'MISSING_DIRECTION_CONFIGURATION',
    );
  }
  const configuredKeys = directions.map((direction) => direction?.key);
  if (configuredKeys.some((key) => typeof key !== 'string' || key.trim() === '') ||
      new Set(configuredKeys).size !== configuredKeys.length ||
      directions.some((direction) => typeof direction?.axis !== 'string' ||
        direction.axis.trim() === '') ||
      !exactKeys(Object.fromEntries(configuredKeys.map((key) => [key, true])), state)) {
    throw new ControllerAckValidationError(
      'ACK actual-state direction keys must exactly match configured directions.',
      'DIRECTION_KEY_MISMATCH',
    );
  }
  const greenAxes = new Set();
  for (const [key, signal] of Object.entries(state)) {
    if (!Object.values(SIGNAL_VALUES).includes(signal)) {
      throw new ControllerAckValidationError(`ACK has invalid signal state for ${key}.`, 'INVALID_SIGNAL_STATE');
    }
    if (signal !== 'GREEN') continue;
    const direction = directions.find((item) => item?.key === key);
    if (!direction) throw new ControllerAckValidationError(
      'ACK contains a direction not defined by the junction.',
      'DIRECTION_MISMATCH',
    );
    greenAxes.add(direction.axis);
  }
  if (greenAxes.size > 1) {
    throw new ControllerAckValidationError(
      'ACK actual state contains conflicting green axes.',
      'CONFLICTING_GREEN',
    );
  }
}

export function validateMatchingControllerAck(persistedCommand, ack, now = new Date()) {
  if (!persistedCommand) {
    throw new ControllerAckValidationError('Unknown command ID.', 'UNKNOWN_COMMAND');
  }
  const normalized = validateControllerAck(ack);
  if (id(persistedCommand.junctionId) !== normalized.junctionId) {
    throw new ControllerAckValidationError('ACK junction does not match the persisted command.', 'JUNCTION_MISMATCH');
  }
  if (persistedCommand.transitionId !== normalized.transitionId) {
    throw new ControllerAckValidationError('ACK transition does not match the persisted command.', 'TRANSITION_MISMATCH');
  }
  if (persistedCommand.stage !== normalized.stage) {
    throw new ControllerAckValidationError('ACK stage does not match the persisted command.', 'STAGE_MISMATCH');
  }
  if (persistedCommand.commandId !== normalized.commandId) {
    throw new ControllerAckValidationError('ACK command ID does not match the persisted command.', 'COMMAND_MISMATCH');
  }
  const desiredState = plainState(persistedCommand.desiredState);
  if (!desiredState) {
    throw new ControllerAckValidationError('Persisted command has no desired state.', 'INVALID_PERSISTED_COMMAND');
  }
  if (normalized.outcome === 'ACK') {
    const actualState = normalized.actualState;
    for (const [direction, signal] of Object.entries(desiredState)) {
      if (!Object.values(SIGNAL_VALUES).includes(signal)) {
        throw new ControllerAckValidationError(
          `Persisted command has invalid desired signal state for ${direction}.`,
          'INVALID_PERSISTED_COMMAND',
        );
      }
    }
    if (!exactKeys(desiredState, actualState)) {
      throw new ControllerAckValidationError(
        'ACK actual-state direction keys must exactly match the desired state.',
        'DIRECTION_KEY_MISMATCH',
      );
    }
    for (const [direction, desired] of Object.entries(desiredState)) {
      if (actualState[direction] !== desired) {
        throw new ControllerAckValidationError(
          'ACK actual state does not match the persisted desired state.',
          'ACTUAL_STATE_MISMATCH',
        );
      }
    }
    const directions = persistedCommand.directions ??
      persistedCommand.junction?.directions ??
      persistedCommand.payload?.directions ?? null;
    validateGreenSafety(actualState, directions);
  }
  const dispatchTimestamp = persistedCommand.dispatchedAt ??
    persistedCommand.payload?.dispatchedAt ?? null;
  const ackDeadline = persistedCommand.ackDeadline ?? null;
  if (dispatchTimestamp) {
    const dispatchedAt = dispatchTimestamp instanceof Date
      ? dispatchTimestamp
      : new Date(dispatchTimestamp);
    if (Number.isNaN(dispatchedAt.getTime())) {
      throw new ControllerAckValidationError('Persisted dispatch timestamp is malformed.', 'INVALID_DISPATCH_TIMESTAMP');
    }
    if (normalized.timestamp < dispatchedAt) {
      throw new ControllerAckValidationError('ACK timestamp precedes command dispatch.', 'ACK_BEFORE_DISPATCH');
    }
  }
  if (ackDeadline) {
    const deadline = ackDeadline instanceof Date ? ackDeadline : new Date(ackDeadline);
    if (Number.isNaN(deadline.getTime())) {
      throw new ControllerAckValidationError('Persisted ACK deadline is malformed.', 'INVALID_ACK_DEADLINE');
    }
    const currentTime = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(currentTime.getTime())) {
      throw new ControllerAckValidationError('Current time is malformed.', 'INVALID_CURRENT_TIME');
    }
    if (normalized.timestamp > currentTime) {
      throw new ControllerAckValidationError('ACK timestamp is in the future.', 'FUTURE_ACK');
    }
    if (normalized.timestamp > deadline) {
      throw new ControllerAckValidationError('ACK arrived after the persisted ACK deadline.', 'STALE_ACK');
    }
  }
  return normalized;
}

export const validateAck = validateMatchingControllerAck;
