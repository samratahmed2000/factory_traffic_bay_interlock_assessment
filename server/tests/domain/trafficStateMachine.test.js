import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  InvalidTransitionOperationError,
  SafetyInvariantViolationError,
  bindStageCommandId,
  evaluateTransition,
  processControllerAck,
  reconcileControllerRecovery,
  reconcileDesiredActualState,
  reconcileJunctionState,
  recordCommandDispatched,
  parseValidTimestamp,
  startTransition,
  validateSignalState,
} from '../../src/domain/index.js';

const directions = [
  { key: 'NORTH', axis: 'NORTH_SOUTH' },
  { key: 'SOUTH', axis: 'NORTH_SOUTH' },
  { key: 'EAST', axis: 'EAST_WEST' },
  { key: 'WEST', axis: 'EAST_WEST' },
];

const initialGreen = {
  NORTH: 'GREEN',
  SOUTH: 'GREEN',
  EAST: 'RED',
  WEST: 'RED',
};

function junction(overrides = {}) {
  return {
    name: 'Dynamic Junction',
    code: 'DYNAMIC-1',
    enabled: true,
    directions,
    mode: 'AUTOMATIC',
    queues: {
      NORTH: { count: 0, activeVehicleIds: [] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
      WEST: { count: 0, activeVehicleIds: [] },
    },
    desiredState: { ...initialGreen },
    actualState: { ...initialGreen },
    controllerStatus: 'ONLINE',
    schedulerConfig: {
      queueWeight: 3,
      priorityWeight: 2,
      waitingWeight: 1,
      starvationThresholdSeconds: 300,
      starvationBonus: 200,
    },
    manualOverrideDurationMs: 300000,
    controllerAckTimeoutMs: 5000,
    version: 0,
    activeTransition: null,
    pendingControllerCommand: null,
    ...overrides,
  };
}

function bind(result, stage, commandId) {
  assert.equal(result.outcome, 'ACCEPTED');
  return bindStageCommandId(result.state, {
    transitionId: 'T-1',
    stage,
    commandId,
  });
}

function ackFor(state, timestamp, overrides = {}) {
  const command = state.pendingControllerCommand;
  return {
    outcome: 'ACK',
    transitionId: command.transitionId,
    stage: command.stage,
    commandId: command.commandId,
    desiredState: command.desiredState,
    actualState: command.desiredState,
    acknowledgedAt: timestamp,
    now: timestamp,
    ...overrides,
  };
}

function startAndBind(state = junction(), targetAxis = 'EAST_WEST') {
  const started = startTransition(state, { transitionId: 'T-1', targetAxis });
  return bind(started, 'YELLOW', 'CMD-YELLOW');
}

function dispatch(state, dispatchedAt = '2026-12-08T00:00:00.000Z') {
  return recordCommandDispatched(state, {
    transitionId: state.activeTransition.transitionId,
    stage: state.activeTransition.stage,
    commandId: state.activeTransition.stageCommandId,
    dispatchedAt,
  });
}

test('normal transition follows GREEN, YELLOW, ALL_RED, TARGET_GREEN with ACK-based holds', () => {
  const started = startTransition(junction(), {
    transitionId: 'T-1',
    targetAxis: 'EAST_WEST',
  });
  assert.equal(started.status, 'TRANSITION_STARTED');
  assert.equal(started.commandRequest.stage, 'YELLOW');
  assert.equal(started.commandRequest.commandId, null);
  assert.deepEqual(started.state.actualState, initialGreen);
  assert.deepEqual(started.state.desiredState, {
    NORTH: 'YELLOW',
    SOUTH: 'YELLOW',
    EAST: 'RED',
    WEST: 'RED',
  });

  const yellowBound = bind(started, 'YELLOW', 'CMD-YELLOW');
  const dispatched = recordCommandDispatched(yellowBound.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    commandId: 'CMD-YELLOW',
    dispatchedAt: '2026-12-08T00:00:02.000Z',
  });
  const yellowAck = processControllerAck(dispatched.state, ackFor(
    dispatched.state,
    '2026-12-08T00:00:10.000Z',
  ));
  assert.equal(yellowAck.status, 'STAGE_ACKNOWLEDGED');
  assert.equal(yellowAck.state.activeTransition.stageDeadline.toISOString(),
    '2026-12-08T00:00:15.000Z');
  assert.deepEqual(yellowAck.state.actualState, yellowAck.state.desiredState);

  const earlyYellow = evaluateTransition(yellowAck.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:14.999Z',
  });
  assert.equal(earlyYellow.status, 'HOLD_PENDING');
  assert.equal(earlyYellow.commandRequest, null);
  const allRed = evaluateTransition(yellowAck.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:15.000Z',
  });
  assert.equal(allRed.status, 'STAGE_ADVANCED');
  assert.equal(allRed.commandRequest.stage, 'ALL_RED');
  assert.deepEqual(allRed.state.desiredState, {
    NORTH: 'RED',
    SOUTH: 'RED',
    EAST: 'RED',
    WEST: 'RED',
  });
  assert.deepEqual(allRed.state.actualState, yellowAck.state.actualState);

  const allRedBound = bind(allRed, 'ALL_RED', 'CMD-ALL-RED');
  const allRedDispatched = dispatch(allRedBound.state, '2026-12-08T00:00:18.000Z');
  const allRedAck = processControllerAck(allRedDispatched.state, ackFor(
    allRedDispatched.state,
    '2026-12-08T00:00:20.000Z',
  ));
  assert.equal(allRedAck.state.activeTransition.stageDeadline.toISOString(),
    '2026-12-08T00:00:22.000Z');
  const target = evaluateTransition(allRedAck.state, {
    transitionId: 'T-1',
    stage: 'ALL_RED',
    now: '2026-12-08T00:00:22.000Z',
  });
  assert.equal(target.commandRequest.stage, 'TARGET_GREEN');
  assert.deepEqual(target.state.desiredState, {
    NORTH: 'RED',
    SOUTH: 'RED',
    EAST: 'GREEN',
    WEST: 'GREEN',
  });
  const targetBound = bind(target, 'TARGET_GREEN', 'CMD-TARGET');
  const targetDispatched = dispatch(targetBound.state, '2026-12-08T00:00:22.500Z');
  const completed = processControllerAck(targetDispatched.state, ackFor(
    targetDispatched.state,
    '2026-12-08T00:00:23.000Z',
  ));
  assert.equal(completed.status, 'TRANSITION_COMPLETED');
  assert.equal(completed.state.activeTransition, null);
  assert.equal(completed.state.pendingControllerCommand, null);
  assert.deepEqual(completed.state.actualState, targetBound.state.desiredState);
});

test('command IDs are supplied by the Outbox boundary and dispatch does not acknowledge', () => {
  const started = startTransition(junction(), {
    transitionId: 'T-1',
    targetAxis: 'EAST_WEST',
  });
  assert.equal(started.commandRequest.commandId, null);
  const bound = bind(started, 'YELLOW', 'OUTBOX-ID-1');
  const dispatched = recordCommandDispatched(bound.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    commandId: 'OUTBOX-ID-1',
    dispatchedAt: '2026-12-08T00:00:02.000Z',
  });
  assert.equal(dispatched.state.pendingControllerCommand.status, 'DISPATCHED');
  assert.equal(dispatched.state.activeTransition.stageAcknowledgedAt, null);
  assert.equal(dispatched.state.activeTransition.stageDeadline, null);
  assert.deepEqual(dispatched.state.actualState, initialGreen);
  assert.equal(evaluateTransition(dispatched.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:01:00.000Z',
  }).status, 'AWAITING_ACK');
});

test('controller ACK and failure responses are rejected until dispatch is recorded', () => {
  const bound = startAndBind();
  for (const response of [
    ackFor(bound.state, '2026-12-08T00:00:01.000Z'),
    {
      transitionId: 'T-1',
      stage: 'YELLOW',
      commandId: 'CMD-YELLOW',
      outcome: 'NACK',
    },
  ]) {
    const result = processControllerAck(bound.state, response);
    assert.equal(result.outcome, 'REJECTED');
    assert.equal(result.state.pendingControllerCommand.status, 'PENDING');
    assert.equal(result.state.mode, 'AUTOMATIC');
    assert.deepEqual(result.state.actualState, initialGreen);
    assert.equal(result.state.controllerFailureEvidence, undefined);
  }

  const invalidDispatch = {
    ...bound.state,
    pendingControllerCommand: {
      ...bound.state.pendingControllerCommand,
      status: 'DISPATCHED',
      dispatchedAt: 'not-a-timestamp',
    },
  };
  assert.equal(processControllerAck(invalidDispatch, ackFor(invalidDispatch,
    '2026-12-08T00:00:01.000Z')).outcome, 'REJECTED');

  const retryPending = {
    ...bound.state,
    pendingControllerCommand: {
      ...bound.state.pendingControllerCommand,
      dispatchedAt: new Date('2026-12-08T00:00:00.000Z'),
    },
  };
  assert.equal(processControllerAck(retryPending, ackFor(retryPending,
    '2026-12-08T00:00:01.000Z')).outcome, 'REJECTED');
});

test('a late ACK measures its hold from ACK time rather than dispatch time', () => {
  const dispatched = recordCommandDispatched(startAndBind().state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    commandId: 'CMD-YELLOW',
    dispatchedAt: '2026-12-08T00:00:01.000Z',
  });
  const acknowledged = processControllerAck(dispatched.state, ackFor(
    dispatched.state,
    '2026-12-08T00:01:00.000Z',
  ));
  assert.equal(acknowledged.state.activeTransition.stageDeadline.toISOString(),
    '2026-12-08T00:01:05.000Z');
  assert.equal(evaluateTransition(acknowledged.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:01:04.999Z',
  }).status, 'HOLD_PENDING');
});

test('ACK is rejected when missing, stale, mismatched, duplicated, or timestamp-invalid', () => {
  const bound = startAndBind();
  const dispatched = dispatch(bound.state);
  const staleTransition = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z', { transitionId: 'OLD' }));
  assert.equal(staleTransition.outcome, 'REJECTED');

  const wrongStage = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z', { stage: 'ALL_RED' }));
  assert.equal(wrongStage.outcome, 'REJECTED');

  const wrongCommand = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z', { commandId: 'OLD-COMMAND' }));
  assert.equal(wrongCommand.outcome, 'REJECTED');

  const invalidTimestamp = processControllerAck(dispatched.state, ackFor(dispatched.state,
    'not-a-timestamp'));
  assert.equal(invalidTimestamp.outcome, 'REJECTED');

  const missing = processControllerAck(dispatched.state, null);
  assert.equal(missing.outcome, 'REJECTED');
  const advancedWithoutAck = evaluateTransition(bound.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:01:00.000Z',
  });
  assert.equal(advancedWithoutAck.status, 'AWAITING_ACK');
  assert.equal(advancedWithoutAck.commandRequest, null);

  const valid = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z'));
  assert.equal(processControllerAck(valid.state, ackFor(dispatched.state,
    '2026-12-08T00:00:02.000Z')).outcome, 'REJECTED');
  const next = evaluateTransition(valid.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:06.000Z',
  });
  const nextBound = bind(next, 'ALL_RED', 'CMD-ALL-RED');
  const nextDispatched = dispatch(nextBound.state, '2026-12-08T00:00:07.000Z');
  assert.equal(processControllerAck(nextDispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:07.000Z')).outcome, 'REJECTED');
});

test('ACK is rejected if its timestamp precedes dispatch or is in the future', () => {
  const dispatched = recordCommandDispatched(startAndBind().state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    commandId: 'CMD-YELLOW',
    dispatchedAt: '2026-12-08T00:00:02.000Z',
  });
  assert.equal(processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z')).outcome, 'REJECTED');
  assert.equal(processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:03.000Z', { now: '2026-12-08T00:00:02.000Z' })).outcome, 'REJECTED');
});

test('controller feedback cannot restore OFFLINE, DEGRADED, or UNKNOWN status', () => {
  const dispatched = dispatch(startAndBind().state);
  for (const controllerStatus of ['OFFLINE', 'DEGRADED', 'UNKNOWN']) {
    const state = {
      ...dispatched.state,
      controllerStatus,
      mode: controllerStatus === 'DEGRADED' ? 'DEGRADED' : 'AUTOMATIC',
    };
    const response = processControllerAck(state, ackFor(state,
      '2026-12-08T00:00:01.000Z'));
    assert.equal(response.outcome, 'REJECTED');
    assert.equal(response.state.controllerStatus, controllerStatus);
    assert.equal(response.state.mode, state.mode);
    assert.deepEqual(response.state.actualState, initialGreen);
  }

  const valid = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z'));
  assert.equal(valid.outcome, 'ACCEPTED');
  assert.equal(valid.state.controllerStatus, 'ONLINE');
});

test('only explicit safe controller reconciliation can restore a retryable transition', () => {
  const dispatched = dispatch(startAndBind().state);
  const offline = processControllerAck(dispatched.state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    commandId: 'CMD-YELLOW',
    outcome: 'OFFLINE',
  });
  assert.equal(offline.state.controllerStatus, 'OFFLINE');
  assert.equal(offline.state.mode, 'DEGRADED');
  assert.equal(offline.state.pendingControllerCommand.status, 'DISPATCHED');

  const unsolicitedAck = processControllerAck(offline.state, ackFor(offline.state,
    '2026-12-08T00:00:02.000Z'));
  assert.equal(unsolicitedAck.outcome, 'REJECTED');
  assert.equal(unsolicitedAck.state.controllerStatus, 'OFFLINE');

  const recovered = reconcileControllerRecovery(offline.state, {
    actualState: initialGreen,
    controllerStatus: 'ONLINE',
    reconciledAt: '2026-12-08T00:01:00.000Z',
  });
  assert.equal(recovered.status, 'CONTROLLER_RECONCILED');
  assert.equal(recovered.state.mode, 'AUTOMATIC');
  assert.equal(recovered.state.controllerStatus, 'ONLINE');
  assert.equal(recovered.state.pendingControllerCommand.commandId, 'CMD-YELLOW');
  assert.equal(recovered.state.controllerFailureEvidence.length, 1);
  const validRetryAck = processControllerAck(recovered.state, ackFor(recovered.state,
    '2026-12-08T00:02:00.000Z'));
  assert.equal(validRetryAck.status, 'STAGE_ACKNOWLEDGED');
  assert.equal(validRetryAck.state.controllerStatus, 'ONLINE');
});

test('a matching ACK may omit desiredState when its actual state confirms the persisted request', () => {
  const dispatched = dispatch(startAndBind().state);
  const acknowledgement = ackFor(dispatched.state, '2026-12-08T00:00:01.000Z', {
    desiredState: undefined,
  });
  const result = processControllerAck(dispatched.state, acknowledgement);
  assert.equal(result.outcome, 'ACCEPTED');
  assert.deepEqual(result.state.actualState, result.state.desiredState);
});

test('ACK after the persisted command deadline degrades and cannot advance', () => {
  const dispatched = recordCommandDispatched(startAndBind().state, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    commandId: 'CMD-YELLOW',
    dispatchedAt: '2026-12-08T00:00:01.000Z',
    ackDeadline: '2026-12-08T00:00:05.000Z',
  });
  const late = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:05.001Z'));
  assert.equal(late.outcome, 'DEGRADED');
  assert.equal(late.state.pendingControllerCommand.status, 'DISPATCHED');
  assert.equal(late.state.pendingControllerCommand.terminalOutcome, undefined);
  assert.deepEqual(late.state.actualState, initialGreen);
});

test('unsafe or unexpected controller actual-state feedback degrades without changing actual state', () => {
  const dispatched = dispatch(startAndBind().state);
  const unsafe = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z', {
      actualState: {
        NORTH: 'GREEN',
        SOUTH: 'RED',
        EAST: 'GREEN',
        WEST: 'RED',
      },
    }));
  assert.equal(unsafe.outcome, 'DEGRADED');
  assert.equal(unsafe.state.mode, 'DEGRADED');
  assert.deepEqual(unsafe.state.actualState, initialGreen);
  assert.equal(unsafe.state.lastControllerOutcome.outcome, 'UNSAFE_ACK');

  const unexpected = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z', {
      actualState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
    }));
  assert.equal(unexpected.outcome, 'DEGRADED');
  assert.deepEqual(unexpected.state.actualState, initialGreen);
});

test('NACK, OFFLINE, and TIMEOUT preserve actual state and block progression', () => {
  for (const outcome of ['NACK', 'OFFLINE', 'TIMEOUT']) {
    const dispatched = dispatch(startAndBind().state);
    const failed = processControllerAck(dispatched.state, {
      transitionId: 'T-1',
      stage: 'YELLOW',
      commandId: 'CMD-YELLOW',
      outcome,
    });
    assert.equal(failed.outcome, 'DEGRADED');
    assert.equal(failed.state.mode, 'DEGRADED');
    assert.deepEqual(failed.state.actualState, initialGreen);
    assert.equal(failed.state.pendingControllerCommand.status, 'DISPATCHED');
    assert.equal(failed.state.pendingControllerCommand.terminalOutcome, undefined);
    assert.equal(failed.state.pendingControllerCommand.commandId, 'CMD-YELLOW');
    assert.equal(failed.state.controllerFailureEvidence.length, 1);
    assert.equal(failed.state.controllerFailureEvidence[0].outcome, outcome);
    const retryReady = {
      ...failed.state,
      pendingControllerCommand: {
        ...failed.state.pendingControllerCommand,
        status: 'PENDING',
        dispatchedAt: null,
        ackDeadline: null,
      },
    };
    const retried = recordCommandDispatched(retryReady, {
      transitionId: 'T-1',
      stage: 'YELLOW',
      commandId: 'CMD-YELLOW',
      dispatchedAt: '2026-12-08T00:02:00.000Z',
    });
    assert.equal(retried.outcome, 'ACCEPTED');
    assert.equal(retried.state.pendingControllerCommand.commandId, 'CMD-YELLOW');
    assert.equal(retried.state.pendingControllerCommand.status, 'DISPATCHED');
    assert.equal(retried.state.controllerFailureEvidence.length, 1);
    assert.equal(processControllerAck(retried.state, ackFor(retried.state,
      '2026-12-08T00:02:01.000Z')).outcome, 'REJECTED');
    const evaluation = evaluateTransition(failed.state, {
      transitionId: 'T-1',
      stage: 'YELLOW',
      now: '2026-12-08T00:01:00.000Z',
    });
    assert.equal(evaluation.outcome, 'DEGRADED');
    assert.equal(evaluation.commandRequest, null);
  }
});

test('unknown state and desired/actual divergence fail closed before any green command', () => {
  const unknown = startTransition(junction({
    actualState: null,
    controllerStatus: 'UNKNOWN',
  }), { transitionId: 'T-1', targetAxis: 'EAST_WEST' });
  assert.equal(unknown.outcome, 'DEGRADED');
  assert.equal(unknown.commandRequest, null);
  assert.equal(unknown.state.mode, 'DEGRADED');

  const divergence = startTransition(junction({
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
  }), { transitionId: 'T-1', targetAxis: 'EAST_WEST' });
  assert.equal(divergence.outcome, 'DEGRADED');
  assert.equal(divergence.commandRequest, null);
  assert.deepEqual(divergence.state.actualState, initialGreen);

  assert.throws(() => startTransition(junction({
    actualState: {
      NORTH: 'GREEN',
      SOUTH: 'RED',
      EAST: 'GREEN',
      WEST: 'RED',
    },
  }), { transitionId: 'T-1', targetAxis: 'EAST_WEST' }), SafetyInvariantViolationError);
});

test('unknown or degraded state cannot advance an ACKed clearance stage', () => {
  const dispatched = dispatch(startAndBind().state);
  const yellowAck = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z'));
  const unknown = evaluateTransition({
    ...yellowAck.state,
    actualState: null,
    controllerStatus: 'UNKNOWN',
  }, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:06.000Z',
  });
  assert.equal(unknown.outcome, 'DEGRADED');
  assert.equal(unknown.commandRequest, null);

  const degraded = evaluateTransition({
    ...yellowAck.state,
    mode: 'DEGRADED',
  }, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:06.000Z',
  });
  assert.equal(degraded.outcome, 'DEGRADED');
  assert.equal(degraded.commandRequest, null);
});

test('reconciliation distinguishes match, divergence, unknown, offline, and unresolved commands', () => {
  assert.equal(reconcileDesiredActualState(junction()).outcome, 'MATCH');
  assert.equal(reconcileDesiredActualState(junction({
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
  })).outcome, 'DIVERGED');
  assert.equal(reconcileDesiredActualState(junction({
    actualState: null,
    controllerStatus: 'UNKNOWN',
  })).outcome, 'ACTUAL_UNKNOWN');
  assert.equal(reconcileDesiredActualState(junction({
    controllerStatus: 'OFFLINE',
  })).outcome, 'CONTROLLER_OFFLINE');
  assert.equal(reconcileDesiredActualState(junction({
    pendingControllerCommand: { commandId: 'C-1', status: 'DISPATCHED' },
  })).outcome, 'COMMAND_UNRESOLVED');
  assert.equal(reconcileDesiredActualState(junction({
    pendingControllerCommand: { commandId: 'C-1', status: 'FAILED' },
  })).outcome, 'COMMAND_UNRESOLVED');

  const degraded = reconcileJunctionState(junction({
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
  }));
  assert.equal(degraded.outcome, 'DEGRADED');
  assert.equal(degraded.state.mode, 'DEGRADED');
  assert.deepEqual(degraded.state.actualState, initialGreen);
});

test('same-axis directions transition together and configured axes remain dynamic', () => {
  const customDirections = [
    { key: 'BAY_A', axis: 'AXIS_A' },
    { key: 'BAY_B', axis: 'AXIS_A' },
    { key: 'DOCK_C', axis: 'AXIS_C' },
    { key: 'DOCK_D', axis: 'AXIS_D' },
  ];
  const custom = junction({
    directions: customDirections,
    desiredState: { BAY_A: 'GREEN', BAY_B: 'GREEN', DOCK_C: 'RED', DOCK_D: 'RED' },
    actualState: { BAY_A: 'GREEN', BAY_B: 'GREEN', DOCK_C: 'RED', DOCK_D: 'RED' },
    queues: {
      BAY_A: { count: 0, activeVehicleIds: [] },
      BAY_B: { count: 0, activeVehicleIds: [] },
      DOCK_C: { count: 0, activeVehicleIds: [] },
      DOCK_D: { count: 0, activeVehicleIds: [] },
    },
  });
  const started = startTransition(custom, { transitionId: 'T-1', targetAxis: 'AXIS_C' });
  assert.deepEqual(started.state.desiredState, {
    BAY_A: 'YELLOW',
    BAY_B: 'YELLOW',
    DOCK_C: 'RED',
    DOCK_D: 'RED',
  });
  const bound = bind(started, 'YELLOW', 'CMD-YELLOW');
  const dispatched = dispatch(bound.state);
  assert.equal(processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z')).outcome, 'ACCEPTED');
  assert.throws(() => validateSignalState({
    BAY_A: 'GREEN',
    BAY_B: 'GREEN',
    DOCK_C: 'GREEN',
    DOCK_D: 'RED',
  }, customDirections));
});

test('invalid transition requests and caller state are not mutated', () => {
  const original = junction();
  const before = structuredClone(original);
  assert.throws(() => startTransition(original, {
    transitionId: 'T-1',
    targetAxis: 'NOT-CONFIGURED',
  }));
  assert.deepEqual(original, before);
  assert.equal(startTransition(original, {
    transitionId: 'T-1',
    targetAxis: 'NORTH_SOUTH',
  }).outcome, 'REJECTED');
});

test('timestamp parser rejects malformed dates and timezone offsets', () => {
  for (const value of [
    '2026-02-30T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-01-01T00:00:00+25:00',
    '2026-01-01T00:00:00+00:60',
    '2026-01-01 00:00:00Z',
    '2026-01-01T00:00Z',
    new Date('invalid'),
  ]) {
    assert.equal(parseValidTimestamp(value), null, String(value));
  }
  assert.notEqual(parseValidTimestamp('2024-02-29T23:59:59+05:30'), null);
});

test('ACK timestamps and persisted stage deadlines reject invalid calendar values', () => {
  const dispatched = dispatch(startAndBind().state);
  for (const timestamp of [
    '2026-02-30T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-01T00:00:00+25:00',
    'malformed',
    new Date('invalid'),
  ]) {
    assert.equal(processControllerAck(dispatched.state, ackFor(dispatched.state, timestamp))
      .outcome, 'REJECTED');
  }

  const acknowledged = processControllerAck(dispatched.state, ackFor(dispatched.state,
    '2026-12-08T00:00:01.000Z'));
  assert.throws(() => evaluateTransition({
    ...acknowledged.state,
    activeTransition: {
      ...acknowledged.state.activeTransition,
      stageDeadline: '2026-02-30T00:00:06.000Z',
    },
  }, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:10.000Z',
  }), InvalidTransitionOperationError);
  assert.throws(() => evaluateTransition({
    ...acknowledged.state,
    activeTransition: {
      ...acknowledged.state.activeTransition,
      stageDeadline: new Date('invalid'),
    },
  }, {
    transitionId: 'T-1',
    stage: 'YELLOW',
    now: '2026-12-08T00:00:10.000Z',
  }));
});

test('stage command binding cannot bypass YELLOW and ALL_RED clearance', () => {
  const forged = junction({
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN', WEST: 'GREEN' },
    actualState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
    activeTransition: {
      transitionId: 'T-1',
      stage: 'TARGET_GREEN',
      targetAxis: 'EAST_WEST',
      fromAxis: 'NORTH_SOUTH',
      departingDirections: ['NORTH', 'SOUTH'],
      startingActualState: initialGreen,
      stageCommandId: null,
      stageAcknowledgedAt: null,
      stageAcknowledgedActualState: null,
      minimumHoldDurationMs: null,
      stageDeadline: null,
      expectedDesiredState: {
        NORTH: 'RED',
        SOUTH: 'RED',
        EAST: 'GREEN',
        WEST: 'GREEN',
      },
      completedStages: [],
    },
  });
  assert.throws(() => bindStageCommandId(forged, {
    transitionId: 'T-1',
    stage: 'TARGET_GREEN',
    commandId: 'UNSAFE-TARGET-COMMAND',
  }));
});
