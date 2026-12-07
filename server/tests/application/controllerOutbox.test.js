import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildOutboxCommand,
  buildOutboxRetry,
  validateMatchingControllerAck,
  validateControllerCommand,
  validateControllerAck,
  createDispatchAcceptedOutcome,
  createDispatchFailureOutcome,
} from '../../src/application/index.js';

const baseCommand = {
  junctionId: '507f1f77bcf86cd799439011',
  junctionCode: 'J-1',
  directions: [
    { key: 'NORTH', axis: 'NORTH_SOUTH' },
    { key: 'SOUTH', axis: 'NORTH_SOUTH' },
    { key: 'EAST', axis: 'EAST_WEST' },
    { key: 'WEST', axis: 'EAST_WEST' },
  ],
  transitionId: 'transition-1',
  stage: 'YELLOW',
  targetAxis: 'EAST_WEST',
  desiredState: { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' },
  order: 1,
  correlationId: 'corr-1',
  issuedAt: new Date('2026-12-08T00:00:00.000Z'),
};

test('Phase 6 controller command and outbox construction are stable and structured', () => {
  const command = buildOutboxCommand(baseCommand);
  assert.equal(command.commandId, `${baseCommand.junctionId}:transition-1:YELLOW`);
  assert.notEqual(command.commandId, `${baseCommand.junctionCode}:transition-1:YELLOW`);
  assert.equal(command.dispatchIdempotencyKey, command.commandId);
  assert.equal(command.status, 'PENDING');
  assert.equal(command.order, 1);
  assert.equal(command.payload.transitionId, 'transition-1');
  assert.equal(command.payload.stage, 'YELLOW');
  assert.deepEqual(command.payload.desiredState, baseCommand.desiredState);
  assert.equal(validateControllerCommand({
    ...command.payload,
    junctionId: command.junctionId,
  }).commandId, command.commandId);
  assert.throws(() => validateControllerCommand({
    ...command.payload,
    desiredState: {},
  }), /configured directions/);
  assert.equal(buildOutboxRetry(command).commandId, command.commandId);

  const dispatch = createDispatchAcceptedOutcome({
    commandId: command.commandId,
    junctionId: command.junctionId,
    transitionId: command.transitionId,
    stage: command.stage,
    targetAxis: command.targetAxis,
    desiredState: command.desiredState,
    issuedAt: command.createdAt,
    correlationId: command.correlationId,
  });
  assert.equal(dispatch.outcome, 'DISPATCH_ACCEPTED');
  assert.equal(dispatch.executionConfirmed, false);
  assert.equal(createDispatchFailureOutcome({
    commandId: command.commandId,
    junctionId: command.junctionId,
    transitionId: command.transitionId,
    stage: command.stage,
    targetAxis: command.targetAxis,
    desiredState: command.desiredState,
    issuedAt: command.createdAt,
    correlationId: command.correlationId,
  }, { confirmedNotDispatched: true, retryable: true }).dispatchResult, 'NOT_DISPATCHED');
  assert.throws(() => createDispatchFailureOutcome({
    commandId: command.commandId,
    junctionId: command.junctionId,
    transitionId: command.transitionId,
    stage: command.stage,
    targetAxis: command.targetAxis,
    desiredState: command.desiredState,
    issuedAt: command.createdAt,
    correlationId: command.correlationId,
  }, { outcome: 'TIMEOUT', retryable: true }), /cannot be marked retryable/);
  const uncertain = createDispatchFailureOutcome({
    commandId: command.commandId,
    junctionId: command.junctionId,
    transitionId: command.transitionId,
    stage: command.stage,
    targetAxis: command.targetAxis,
    desiredState: command.desiredState,
    issuedAt: command.createdAt,
    correlationId: command.correlationId,
  }, { outcome: 'STALE', retryable: false });
  assert.equal(uncertain.dispatchResult, 'UNCERTAIN');
  assert.equal(uncertain.outcome, 'STALE');
});

test('Phase 6 validates matching ACK and rejects mismatches', () => {
  const command = buildOutboxCommand(baseCommand);
  const ack = {
    commandId: command.commandId,
    junctionId: command.junctionId,
    transitionId: command.transitionId,
    stage: command.stage,
    outcome: 'ACK',
    actualState: command.desiredState,
    timestamp: new Date('2026-12-08T00:00:01.000Z'),
  };
  command.directions = baseCommand.directions;
  const ackNow = new Date('2026-12-08T00:00:02.000Z');
  assert.equal(validateMatchingControllerAck(command, ack, ackNow).outcome, 'ACK');
  assert.equal(validateControllerAck(ack).commandId, command.commandId);
  assert.throws(() => validateControllerAck({ ...ack, actualState: {} }), /configured directions/);

  assert.throws(() => validateMatchingControllerAck(command, { ...ack, junctionId: 'other' }, ackNow), /junction/);
  assert.throws(() => validateMatchingControllerAck(command, { ...ack, transitionId: 'other' }, ackNow), /transition/);
  assert.throws(() => validateMatchingControllerAck(command, { ...ack, stage: 'ALL_RED' }, ackNow), /stage/);
  assert.throws(() => validateMatchingControllerAck(command, { ...ack, actualState: { ...command.desiredState, NORTH: 'GREEN' } }, ackNow), /actual state/);
  assert.throws(() => validateMatchingControllerAck(null, ack, ackNow), /Unknown command/);
  assert.throws(() => validateMatchingControllerAck(command, { ...ack, outcome: 'BOGUS' }, ackNow), /outcome/);
  assert.throws(() => validateMatchingControllerAck({ ...command, directions: undefined }, ack, ackNow),
    /directions are required/);
});

test('NACK and OFFLINE ACK inputs remain structured failure evidence', () => {
  const command = buildOutboxCommand(baseCommand);
  for (const outcome of ['NACK', 'OFFLINE', 'TIMEOUT']) {
    const evidence = validateMatchingControllerAck(command, {
      commandId: command.commandId,
      junctionId: command.junctionId,
      transitionId: command.transitionId,
      stage: command.stage,
      outcome,
      timestamp: new Date('2026-12-08T00:00:01.000Z'),
      diagnostic: `${outcome} evidence`,
    }, new Date('2026-12-08T00:00:02.000Z'));
    assert.equal(evidence.outcome, outcome);
  }
});

test('terminal commands cannot be retried and retries preserve identity', () => {
  const command = buildOutboxCommand(baseCommand);
  assert.throws(() => buildOutboxRetry({ ...command, status: 'FAILED', terminalOutcome: 'TIMEOUT' }),
    /FAILED commands cannot be reopened/);
  assert.throws(() => buildOutboxRetry({ ...command, status: 'ACKNOWLEDGED', terminalOutcome: 'ACK' }),
    /ACKNOWLEDGED commands cannot be retried/);
  assert.throws(() => buildOutboxRetry({
    ...command,
    status: 'PROCESSING',
    workerId: 'worker',
    failureEvidence: { classification: 'UNCERTAIN' },
  }, { confirmedNotDispatched: true }), /require reconciliation/);
  assert.throws(() => buildOutboxRetry({
    ...command,
    status: 'PROCESSING',
    workerId: 'worker',
  }), /confirmed non-dispatch/);
  const processNow = new Date('2026-12-08T00:00:10.000Z');
  const processingRetry = buildOutboxRetry({
    ...command,
    status: 'PROCESSING',
    workerId: 'worker',
    claimedAt: new Date('2026-12-08T00:00:00.000Z'),
    leaseExpiresAt: new Date('2026-12-08T00:00:30.000Z'),
  }, { confirmedNotDispatched: true, now: processNow });
  assert.equal(processingRetry.status, 'PENDING');
  assert.throws(() => buildOutboxRetry({
    ...command,
    status: 'PROCESSING',
    workerId: 'worker',
    claimedAt: new Date('2026-12-08T00:00:00.000Z'),
    leaseExpiresAt: new Date('2026-12-08T00:00:05.000Z'),
  }, { confirmedNotDispatched: true, now: processNow }), /active owned lease/);

  const retry = buildOutboxRetry({
    ...command,
    _id: 'outbox-record-1',
    order: 12,
    deliveryAttempts: 2,
    nextAttemptAt: new Date('2026-12-08T00:00:02.000Z'),
  });
  assert.equal(buildOutboxCommand({ ...baseCommand, junctionCode: 'J-OTHER' }).commandId,
    command.commandId);
  assert.equal(retry.commandId, command.commandId);
  assert.equal(retry.dispatchIdempotencyKey, command.dispatchIdempotencyKey);
  assert.equal(retry._id, 'outbox-record-1');
  assert.equal(retry.order, 12);
  assert.equal(retry.deliveryAttempts, 2);
  assert.equal(retry.status, 'PENDING');
});

test('ACK requires exact direction keys and rejects stale timing', () => {
  const command = buildOutboxCommand({
    ...baseCommand,
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST' },
      { key: 'WEST', axis: 'EAST_WEST' },
    ],
  });
  command.directions = [
    { key: 'NORTH', axis: 'NORTH_SOUTH' },
    { key: 'SOUTH', axis: 'NORTH_SOUTH' },
    { key: 'EAST', axis: 'EAST_WEST' },
    { key: 'WEST', axis: 'EAST_WEST' },
  ];
  command.dispatchedAt = new Date('2026-12-08T00:00:01.000Z');
  command.ackDeadline = new Date('2026-12-08T00:00:05.000Z');

  const valid = {
    commandId: command.commandId,
    junctionId: command.junctionId,
    transitionId: command.transitionId,
    stage: command.stage,
    outcome: 'ACK',
    actualState: command.desiredState,
    timestamp: new Date('2026-12-08T00:00:02.000Z'),
  };
  const ackNow = new Date('2026-12-08T00:00:03.000Z');
  assert.equal(validateMatchingControllerAck(command, valid, ackNow).outcome, 'ACK');
  assert.throws(() => validateMatchingControllerAck(command, {
    ...valid,
    actualState: { NORTH: 'YELLOW', EAST: 'RED' },
  }, ackNow), /direction-key|direction keys/i);
  assert.throws(() => validateMatchingControllerAck(command, {
    ...valid,
    timestamp: new Date('2026-12-08T00:00:00.500Z'),
  }, ackNow), /precedes|before dispatch/i);
  assert.throws(() => validateMatchingControllerAck(command, {
    ...valid,
    timestamp: new Date('2026-12-08T00:00:06.000Z'),
  }, new Date('2026-12-08T00:00:07.000Z')), /after|deadline/i);
  assert.throws(() => validateMatchingControllerAck(command, {
    ...valid,
    actualState: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'RED' },
  }, ackNow), /conflicting|does not match|direction/i);
  const conflictingState = {
    NORTH: 'GREEN',
    SOUTH: 'RED',
    EAST: 'GREEN',
    WEST: 'RED',
  };
  assert.throws(() => validateMatchingControllerAck({
    ...command,
    desiredState: conflictingState,
  }, { ...valid, actualState: conflictingState }, ackNow), /conflicting green axes/i);
});
