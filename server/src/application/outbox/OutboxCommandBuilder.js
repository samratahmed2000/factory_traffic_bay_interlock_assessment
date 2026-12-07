import { validateControllerCommand } from '../../controller/ControllerAdapter.js';

export class OutboxCommandValidationError extends Error {
  constructor(message, code = 'INVALID_OUTBOX_COMMAND') {
    super(message);
    this.name = 'OutboxCommandValidationError';
    this.code = code;
  }
}

function plainState(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OutboxCommandValidationError('desiredState must be an object.');
  }
  return { ...value };
}

function deepFreezeState(value) {
  for (const key of Object.keys(value)) {
    if (value[key] && typeof value[key] === 'object') Object.freeze(value[key]);
  }
  return Object.freeze(value);
}

function identifier(value, name) {
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    return /^[a-f\d]{24}$/i.test(text) ? text.toLowerCase() : text;
  }
  if (value != null && typeof value.toHexString === 'function') {
    return value.toHexString().toLowerCase();
  }
  if (value != null && typeof value.toString === 'function') {
    const text = value.toString().trim();
    if (text) return text;
  }
  throw new OutboxCommandValidationError(`${name} is required.`);
}

export function generateStableCommandId({
  junctionId,
  transitionId,
  stage,
}) {
  const junctionPart = identifier(junctionId, 'junctionId');
  const transition = identifier(transitionId, 'transitionId');
  const stageName = String(stage).trim();
  if (!['YELLOW', 'ALL_RED', 'TARGET_GREEN'].includes(stageName)) {
    throw new OutboxCommandValidationError('stage must be YELLOW, ALL_RED, or TARGET_GREEN.');
  }
  return `${junctionPart}:${transition}:${stageName}`;
}

export function buildOutboxCommand({
  junctionId,
  junctionCode,
  transitionId,
  stage,
  targetAxis,
  desiredState,
  order,
  correlationId,
  issuedAt = new Date(),
  commandId,
} = {}) {
  const normalizedJunctionId = identifier(junctionId, 'junctionId');
  const normalizedTransitionId = identifier(transitionId, 'transitionId');
  const normalizedCorrelationId = identifier(correlationId, 'correlationId');
  if (order != null && (!Number.isInteger(order) || order < 1)) {
    throw new OutboxCommandValidationError('order must be a positive integer.');
  }
  if (typeof targetAxis !== 'string' || !targetAxis.trim()) {
    throw new OutboxCommandValidationError('targetAxis is required.');
  }
  const stableCommandId = commandId
    ? identifier(commandId, 'commandId')
    : generateStableCommandId({
        junctionId: normalizedJunctionId,
        transitionId: normalizedTransitionId,
        stage,
      });
  if (!(issuedAt instanceof Date) || Number.isNaN(issuedAt.getTime())) {
    throw new OutboxCommandValidationError('issuedAt must be a valid Date.');
  }
  const controllerCommand = validateControllerCommand({
    commandId: stableCommandId,
    junctionId: normalizedJunctionId,
    transitionId: normalizedTransitionId,
    stage,
    targetAxis,
    desiredState: plainState(desiredState),
    issuedAt,
    correlationId: normalizedCorrelationId,
  });
  const payload = Object.freeze({
    commandId: stableCommandId,
    junctionId: normalizedJunctionId,
    transitionId: normalizedTransitionId,
    stage,
    targetAxis,
    desiredState: deepFreezeState({ ...controllerCommand.desiredState }),
    issuedAt: issuedAt.toISOString(),
    correlationId: normalizedCorrelationId,
  });
  return {
    commandId: stableCommandId,
    junctionId,
    dispatchIdempotencyKey: stableCommandId,
    desiredState: controllerCommand.desiredState,
    transitionId: normalizedTransitionId,
    stage,
    targetAxis,
    ...(order != null ? { order } : {}),
    correlationId: normalizedCorrelationId,
    status: 'PENDING',
    deliveryAttempts: 0,
    nextAttemptAt: null,
    ackDeadline: null,
    dispatchedAt: null,
    lastError: null,
    workerId: null,
    claimedAt: null,
    leaseExpiresAt: null,
    acknowledgedAt: null,
    acknowledgedActualState: null,
    terminalOutcome: null,
    payload,
    createdAt: issuedAt,
  };
}

export function buildOutboxRetry(existingCommand, {
  confirmedNotDispatched = false,
  now = new Date(),
  maxDeliveryAttempts = 3,
} = {}) {
  if (!existingCommand || typeof existingCommand !== 'object') {
    throw new OutboxCommandValidationError('Existing command is required for retry.');
  }
  if (!existingCommand.commandId || !existingCommand.dispatchIdempotencyKey) {
    throw new OutboxCommandValidationError('Existing command has no stable command identity.');
  }
  if (existingCommand.commandId !== existingCommand.dispatchIdempotencyKey) {
    throw new OutboxCommandValidationError('Outbox command identity and idempotency key must match.');
  }
  if (existingCommand.status === 'FAILED') {
    throw new OutboxCommandValidationError('FAILED commands cannot be reopened by ordinary retry.', 'TERMINAL_RETRY');
  }
  if (existingCommand.status === 'ACKNOWLEDGED') {
    throw new OutboxCommandValidationError('ACKNOWLEDGED commands cannot be retried.', 'TERMINAL_RETRY');
  }
  if (!['PENDING', 'PROCESSING'].includes(existingCommand.status)) {
    throw new OutboxCommandValidationError(`Retry is unsupported from status ${existingCommand.status}.`, 'INVALID_RETRY_STATUS');
  }
  if (existingCommand.acknowledgedAt || existingCommand.acknowledgedActualState ||
      existingCommand.terminalOutcome) {
    throw new OutboxCommandValidationError('ACK or terminal evidence cannot be cleared for retry.');
  }
  if (existingCommand.failureEvidence?.classification === 'UNCERTAIN') {
    throw new OutboxCommandValidationError('Execution-uncertain commands require reconciliation, not retry.');
  }
  if (existingCommand.dispatchedAt != null) {
    throw new OutboxCommandValidationError('Previously dispatched commands require reconciliation, not retry.');
  }
  if (!Number.isInteger(maxDeliveryAttempts) || maxDeliveryAttempts < 1) {
    throw new OutboxCommandValidationError('maxDeliveryAttempts must be a positive integer.');
  }
  if ((existingCommand.deliveryAttempts ?? 0) >= maxDeliveryAttempts) {
    throw new OutboxCommandValidationError(
      'Retry limit exhausted; command is terminal FAILED and requires reconciliation.',
      'OUTBOX_RETRY_LIMIT_REACHED',
    );
  }
  const status = existingCommand.status;
  if (status === 'PROCESSING') {
    if (!confirmedNotDispatched) {
      throw new OutboxCommandValidationError(
        'PROCESSING commands require confirmed non-dispatch before retry.',
        'UNCERTAIN_EXECUTION',
      );
    }
    if (!(now instanceof Date) || Number.isNaN(now.getTime()) ||
        !(existingCommand.claimedAt instanceof Date) ||
        !(existingCommand.leaseExpiresAt instanceof Date) ||
        existingCommand.claimedAt > now || existingCommand.leaseExpiresAt <= now ||
        !existingCommand.workerId) {
      throw new OutboxCommandValidationError(
        'PROCESSING retry requires an active owned lease and valid current time.',
        'INVALID_LEASE',
      );
    }
  }
  return {
    ...existingCommand,
    _id: existingCommand._id,
    commandId: existingCommand.commandId,
    dispatchIdempotencyKey: existingCommand.dispatchIdempotencyKey,
    order: existingCommand.order,
    deliveryAttempts: existingCommand.deliveryAttempts,
    dispatchedAt: existingCommand.dispatchedAt ?? null,
    status: 'PENDING',
    nextAttemptAt: status === 'PENDING' ? (existingCommand.nextAttemptAt ?? null) : null,
    ackDeadline: null,
    workerId: null,
    claimedAt: null,
    leaseExpiresAt: null,
  };
}

export const createOutboxCommand = buildOutboxCommand;
export const constructOutboxCommand = buildOutboxCommand;
