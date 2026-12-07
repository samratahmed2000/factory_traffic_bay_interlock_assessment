import {
  CONTROLLER_OUTCOMES,
  TRANSITION_STAGES,
  SIGNAL_VALUES,
} from '../domain/index.js';

export class ControllerAdapterContractError extends Error {
  constructor(message, code = 'INVALID_CONTROLLER_ADAPTER_RESPONSE') {
    super(message);
    this.name = 'ControllerAdapterContractError';
    this.code = code;
  }
}

function requireObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ControllerAdapterContractError(`${name} must be an object.`);
  }
}

function requireTrimmedString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ControllerAdapterContractError(`${name} is required.`);
  }
  return value.trim();
}

function requireIdentifier(value, name) {
  if (typeof value === 'string') return requireTrimmedString(value, name);
  if (value != null && typeof value.toHexString === 'function') return value.toHexString();
  if (value != null && typeof value.toString === 'function') {
    const text = value.toString().trim();
    if (text.length > 0) return text;
  }
  throw new ControllerAdapterContractError(`${name} is required.`);
}

function plainSignalState(value, name) {
  if (value instanceof Map) return Object.fromEntries(value);
  requireObject(value, name);
  return { ...value };
}

function validTimestamp(value, name) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ControllerAdapterContractError(`${name} must be a valid timestamp.`);
  }
  return date;
}

export function validateControllerCommand(command) {
  requireObject(command, 'Controller command');
  const normalized = {
    commandId: requireTrimmedString(command.commandId, 'commandId'),
    junctionId: requireIdentifier(command.junctionId, 'junctionId'),
    transitionId: requireTrimmedString(command.transitionId, 'transitionId'),
    stage: requireTrimmedString(command.stage, 'stage'),
    targetAxis: requireTrimmedString(command.targetAxis, 'targetAxis'),
    desiredState: plainSignalState(command.desiredState, 'desiredState'),
    issuedAt: validTimestamp(command.issuedAt, 'issuedAt'),
    correlationId: requireTrimmedString(command.correlationId, 'correlationId'),
  };
  if (!Object.values(TRANSITION_STAGES).includes(normalized.stage) ||
      normalized.stage === TRANSITION_STAGES.GREEN) {
    throw new ControllerAdapterContractError('stage must be YELLOW, ALL_RED, or TARGET_GREEN.');
  }
  requireObject(normalized.desiredState, 'desiredState');
  if (Object.keys(normalized.desiredState).length === 0) {
    throw new ControllerAdapterContractError('desiredState must contain configured directions.');
  }
  for (const [direction, state] of Object.entries(normalized.desiredState)) {
    if (!direction.trim()) {
      throw new ControllerAdapterContractError('desiredState direction keys must be non-empty.');
    }
    if (!Object.values(SIGNAL_VALUES).includes(state)) {
      throw new ControllerAdapterContractError(`Invalid signal state for ${direction}.`);
    }
  }
  return Object.freeze(normalized);
}

export function createDispatchAcceptedOutcome(command, {
  acceptedAt = new Date(),
  dispatchReference = null,
  diagnostic = null,
} = {}) {
  const validCommand = validateControllerCommand(command);
  acceptedAt = validTimestamp(acceptedAt, 'acceptedAt');
  return Object.freeze({
    outcome: 'DISPATCH_ACCEPTED',
    executionConfirmed: false,
    commandId: validCommand.commandId,
    dispatchIdempotencyKey: validCommand.commandId,
    acceptedAt,
    dispatchReference,
    diagnostic,
  });
}

export function createDispatchFailureOutcome(command, {
  outcome,
  occurredAt = new Date(),
  retryable = false,
  confirmedNotDispatched = false,
  diagnostic = null,
} = {}) {
  const validCommand = validateControllerCommand(command);
  const failureOutcomes = [
    CONTROLLER_OUTCOMES.NACK,
    CONTROLLER_OUTCOMES.OFFLINE,
    CONTROLLER_OUTCOMES.TIMEOUT,
    CONTROLLER_OUTCOMES.STALE,
  ];
  if (!confirmedNotDispatched && !failureOutcomes.includes(outcome)) {
    throw new ControllerAdapterContractError('Unsupported structured dispatch failure outcome.');
  }
  if (confirmedNotDispatched && outcome != null && !failureOutcomes.includes(outcome)) {
    throw new ControllerAdapterContractError('Unsupported controller outcome.');
  }
  if (retryable && !confirmedNotDispatched) {
    throw new ControllerAdapterContractError(
      'An execution-uncertain or controller-reported failure cannot be marked retryable.',
      'UNCERTAIN_EXECUTION',
    );
  }
  occurredAt = validTimestamp(occurredAt, 'occurredAt');
  return Object.freeze({
    outcome: confirmedNotDispatched ? null : outcome,
    reportedOutcome: outcome ?? null,
    dispatchResult: confirmedNotDispatched
      ? 'NOT_DISPATCHED'
      : outcome === CONTROLLER_OUTCOMES.STALE ? 'UNCERTAIN' : 'CONTROLLER_OUTCOME',
    executionConfirmed: false,
    commandId: validCommand.commandId,
    retryable,
    confirmedNotDispatched,
    occurredAt,
    diagnostic,
  });
}

export function validateControllerAck(ack) {
  requireObject(ack, 'Controller ACK');
  const normalized = {
    commandId: requireTrimmedString(ack.commandId, 'commandId'),
    junctionId: requireIdentifier(ack.junctionId, 'junctionId'),
    transitionId: requireTrimmedString(ack.transitionId, 'transitionId'),
    stage: requireTrimmedString(ack.stage, 'stage'),
    outcome: requireTrimmedString(ack.outcome ?? ack.status, 'outcome'),
    actualState: ack.actualState == null ? null : plainSignalState(ack.actualState, 'actualState'),
    timestamp: validTimestamp(ack.timestamp ?? ack.acknowledgedAt, 'Controller timestamp'),
    controllerReference: ack.controllerReference ?? ack.dispatchReference ?? null,
    diagnostic: ack.diagnostic ?? null,
  };
  if (!Object.values(CONTROLLER_OUTCOMES).includes(normalized.outcome)) {
    throw new ControllerAdapterContractError('Unexpected controller outcome.');
  }
  if (!['YELLOW', 'ALL_RED', 'TARGET_GREEN'].includes(normalized.stage)) {
    throw new ControllerAdapterContractError('stage must be YELLOW, ALL_RED, or TARGET_GREEN.');
  }
  if (normalized.outcome === CONTROLLER_OUTCOMES.ACK) {
    requireObject(normalized.actualState, 'actualState');
    if (Object.keys(normalized.actualState).length === 0) {
      throw new ControllerAdapterContractError('actualState must contain configured directions.');
    }
    for (const [direction, state] of Object.entries(normalized.actualState)) {
      if (!direction.trim()) {
        throw new ControllerAdapterContractError('actualState direction keys must be non-empty.');
      }
      if (!Object.values(SIGNAL_VALUES).includes(state)) {
        throw new ControllerAdapterContractError(`Invalid actual signal state for ${direction}.`);
      }
    }
  }
  return Object.freeze(normalized);
}

export class ControllerAdapter {
  async dispatch() {
    throw new Error('ControllerAdapter.dispatch must be implemented by an adapter.');
  }
}

export const ControllerAdapterInterface = ControllerAdapter;
export default ControllerAdapter;
