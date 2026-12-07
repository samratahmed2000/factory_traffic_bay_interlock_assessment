import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_VEHICLE_TYPE_PRIORITIES,
  DOMAIN_OPERATION_OUTCOMES,
  DomainError,
  InvalidDomainDataError,
  InvalidJunctionConfigurationError,
  InvalidSignalStateError,
  InvalidTransitionOperationError,
  InvalidVehicleEventError,
  SafetyInvariantViolationError,
  cloneSignalState,
  createDomainResult,
  createJunctionState,
  createQueueData,
  createSignalState,
  createVehicleData,
  createVehicleEventData,
  getDirectionAxisLookup,
  normalizeDomainData,
  signalStatesEqual,
  validateDirectionsAndAxes,
  validateJunctionConfiguration,
  validateQueueData,
  validateSchedulerConfiguration,
  validateSignalState,
  validateSignalValue,
  validateTransitionData,
  validateVehicleData,
  validateVehicleEventData,
} from '../../src/domain/index.js';

const directions = [
  { key: 'NORTH', axis: 'NORTH_SOUTH' },
  { key: 'SOUTH', axis: 'NORTH_SOUTH' },
  { key: 'LOADING', axis: 'LOADING_BAY' },
];

function junction(overrides = {}) {
  return {
    name: 'Dynamic Bay',
    code: 'BAY-9',
    enabled: true,
    directions,
    mode: 'AUTOMATIC',
    queues: {
      NORTH: { count: 0, activeVehicleIds: [] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      LOADING: { count: 0, activeVehicleIds: [] },
    },
    desiredState: { NORTH: 'GREEN', SOUTH: 'GREEN', LOADING: 'RED' },
    actualState: { NORTH: 'GREEN', SOUTH: 'GREEN', LOADING: 'RED' },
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
    ...overrides,
  };
}

test('signal values accept only RED, YELLOW, and GREEN', () => {
  for (const value of ['RED', 'YELLOW', 'GREEN']) {
    assert.equal(validateSignalValue(value), true);
  }
  assert.throws(() => validateSignalValue('BLUE'), InvalidSignalStateError);
  assert.throws(() => validateSignalValue(''), InvalidSignalStateError);
});

test('signal-state structure matches dynamic directions', () => {
  assert.equal(validateSignalState(
    { NORTH: 'GREEN', SOUTH: 'GREEN', LOADING: 'RED' },
    directions,
  ), true);
  assert.throws(() => validateSignalState(
    { NORTH: 'GREEN', SOUTH: 'RED' },
    directions,
  ), InvalidSignalStateError);
  assert.throws(() => validateSignalState(
    { NORTH: 'GREEN', SOUTH: 'RED', LOADING: 'GREEN' },
    directions,
  ), SafetyInvariantViolationError);
  assert.throws(() => validateSignalState(
    { NORTH: 'BLUE', SOUTH: 'RED', LOADING: 'RED' },
    directions,
  ), InvalidSignalStateError);
});

test('dynamic junction configuration accepts arbitrary directions', () => {
  assert.equal(validateJunctionConfiguration(junction()), true);
  assert.equal(validateJunctionConfiguration(junction({
    code: 'CRANE-1',
    directions: [{ key: 'BAY_A', axis: 'AXIS_A' }, { key: 'BAY_B', axis: 'AXIS_A' }],
    queues: {
      BAY_A: { count: 0, activeVehicleIds: [] },
      BAY_B: { count: 0, activeVehicleIds: [] },
    },
    desiredState: { BAY_A: 'GREEN', BAY_B: 'GREEN' },
    actualState: { BAY_A: 'GREEN', BAY_B: 'GREEN' },
  })), true);
});

test('junction configuration rejects missing, duplicate, and conflicting data', () => {
  assert.throws(() => validateJunctionConfiguration(junction({
    directions: [{ key: '', axis: 'A' }],
  })), InvalidJunctionConfigurationError);
  assert.throws(() => validateJunctionConfiguration(junction({
    directions: [
      { key: 'A', axis: 'X' },
      { key: 'A', axis: 'X' },
    ],
  })), InvalidJunctionConfigurationError);
  assert.throws(() => validateJunctionConfiguration(junction({
    controllerAckTimeoutMs: 0,
  })), InvalidJunctionConfigurationError);
  assert.throws(() => validateJunctionConfiguration(junction({
    queues: {
      NORTH: { count: -1, activeVehicleIds: [] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      LOADING: { count: 0, activeVehicleIds: [] },
    },
  })), InvalidDomainDataError);
});

test('directions and axes do not assume four directions or fixed names', () => {
  assert.equal(validateDirectionsAndAxes([
    { key: 'ONE', axis: 'AXIS_Z' },
    { key: 'TWO', axis: 'AXIS_Z' },
  ]), true);
  assert.throws(() => validateDirectionsAndAxes([
    { key: 'ONE', axis: 'AXIS_Z' },
    { key: 'ONE', axis: 'AXIS_Z' },
  ]), InvalidJunctionConfigurationError);
});

test('queue validation rejects negative, mismatched, and duplicate counts', () => {
  assert.equal(validateQueueData({ count: 2, activeVehicleIds: ['V1', 'V2'] }), true);
  assert.throws(() => validateQueueData({ count: -1, activeVehicleIds: [] }), InvalidDomainDataError);
  assert.throws(() => validateQueueData({ count: 2, activeVehicleIds: [] }), InvalidDomainDataError);
  assert.throws(() => validateQueueData({ count: 2, activeVehicleIds: ['V1', 'V1'] }),
    InvalidDomainDataError);
  assert.throws(() => validateQueueData({ count: 1.5, activeVehicleIds: [] }), InvalidDomainDataError);
});

test('vehicle data requires valid identity, type, priority, sequence, and activity', () => {
  assert.equal(validateVehicleData({
    externalVehicleId: 'VEH-1',
    vehicleTypeKey: 'CRANE',
    prioritySnapshot: 80,
    lastProcessedSequenceNo: 12,
    active: true,
  }), true);
  assert.throws(() => validateVehicleData({
    externalVehicleId: '',
    vehicleTypeKey: 'CRANE',
    prioritySnapshot: 80,
    active: true,
  }), InvalidDomainDataError);
  assert.throws(() => validateVehicleData({
    externalVehicleId: 'VEH-1',
    vehicleTypeKey: 'CRANE',
    prioritySnapshot: -1,
    active: true,
  }), InvalidDomainDataError);
  assert.throws(() => validateVehicleData({
    externalVehicleId: 'VEH-1',
    vehicleTypeKey: 'CRANE',
    prioritySnapshot: 80,
    lastProcessedSequenceNo: -1,
    active: true,
  }), InvalidDomainDataError);
});

test('vehicle event data validates enum, integer sequence, timestamp, and direction', () => {
  const event = {
    eventId: 'EVT-1',
    junctionId: 'bay-9',
    externalVehicleId: 'VEH-1',
    vehicleType: 'CRANE',
    direction: 'ONE',
    eventType: 'VEHICLE_ARRIVED',
    sequenceNo: 4,
    eventTimestamp: '2026-12-08T00:00:00.000Z',
  };
  assert.equal(validateVehicleEventData(event, [{ key: 'ONE', axis: 'A' }]), true);
  assert.throws(() => validateVehicleEventData({ ...event, eventType: 'UNKNOWN' }),
    InvalidVehicleEventError);
  assert.throws(() => validateVehicleEventData({ ...event, sequenceNo: -1 }),
    InvalidVehicleEventError);
  assert.throws(() => validateVehicleEventData({ ...event, eventTimestamp: null }),
    InvalidVehicleEventError);
  assert.throws(() => validateVehicleEventData(event, [{ key: 'OTHER', axis: 'A' }]),
    InvalidVehicleEventError);
});

test('scheduler configuration requires non-negative weights', () => {
  assert.equal(validateSchedulerConfiguration(junction().schedulerConfig), true);
  assert.throws(() => validateSchedulerConfiguration({
    queueWeight: -1,
    priorityWeight: 2,
    waitingWeight: 1,
    starvationThresholdSeconds: 300,
    starvationBonus: 200,
  }), InvalidDomainDataError);
  assert.throws(() => validateSchedulerConfiguration({
    queueWeight: 3,
    priorityWeight: -2.5,
    waitingWeight: 1,
    starvationThresholdSeconds: 300,
    starvationBonus: 200,
  }), InvalidDomainDataError);
});

test('transition data validates ACK and hold invariants', () => {
  const yellow = {
    transitionId: 'T-1',
    stage: 'YELLOW',
    targetAxis: 'NORTH_SOUTH',
    stageCommandId: 'CMD-1',
    minimumHoldDurationMs: 5000,
  };
  assert.equal(validateTransitionData(yellow, directions), true);
  assert.throws(() => validateTransitionData({
    ...yellow,
    stage: 'ALL_RED',
    minimumHoldDurationMs: 500,
  }, directions), InvalidTransitionOperationError);
  assert.throws(() => validateTransitionData({
    ...yellow,
    stageAcknowledgedAt: new Date(),
  }, directions), InvalidTransitionOperationError);
  assert.equal(validateTransitionData({
    transitionId: 'T-1',
    stage: 'TARGET_GREEN',
    targetAxis: 'NORTH_SOUTH',
    stageCommandId: 'CMD-2',
    stageDeadline: null,
    minimumHoldDurationMs: null,
  }, directions), true);
});

test('signal-state comparison and cloning are pure and deterministic', () => {
  const original = { NORTH: 'GREEN', EAST: 'RED' };
  const clone = cloneSignalState(original);
  assert.deepEqual(clone, original);
  assert.notEqual(clone, original);
  assert.equal(signalStatesEqual(original, { EAST: 'RED', NORTH: 'GREEN' }), true);
  assert.equal(signalStatesEqual(original, { NORTH: 'RED', EAST: 'RED' }), false);

  const created = createSignalState([
    { key: 'BAY_A', axis: 'A' },
    { key: 'BAY_B', axis: 'A' },
  ], 'RED');
  assert.deepEqual(created, { BAY_A: 'RED', BAY_B: 'RED' });
});

test('domain entities normalize plain data and expose operation outcomes', () => {
  const junctionState = createJunctionState(junction({
    code: 'CUSTOM',
    desiredState: new Map([['NORTH', 'GREEN'], ['SOUTH', 'GREEN'], ['LOADING', 'RED']]),
  }));
  assert.equal(junctionState.code, 'CUSTOM');
  assert.deepEqual(junctionState.desiredState, {
    NORTH: 'GREEN',
    SOUTH: 'GREEN',
    LOADING: 'RED',
  });
  assert.equal(DOMAIN_OPERATION_OUTCOMES.ACCEPTED, 'ACCEPTED');
});

test('base and reusable domain errors expose stable codes', () => {
  const error = new DomainError('Test domain failure', 'TEST_CODE');
  assert.equal(error.code, 'TEST_CODE');
  assert.equal(error.name, 'DomainError');

  const invalid = new InvalidDomainDataError();
  assert.equal(invalid.code, 'INVALID_DOMAIN_DATA');
  assert.match(invalid.message, /Invalid domain data/);

  assert.equal(DEFAULT_VEHICLE_TYPE_PRIORITIES.EMERGENCY, 100);
  assert.equal(Object.isFrozen(DEFAULT_VEHICLE_TYPE_PRIORITIES), true);
});

test('signal-state factory rejects invalid defaults and duplicate directions', () => {
  assert.throws(() => createSignalState(directions, 'BLUE'), InvalidSignalStateError);
  assert.throws(() => createSignalState([
    { key: 'ONE', axis: 'AXIS_1' },
    { key: 'ONE', axis: 'AXIS_1' },
  ]), InvalidJunctionConfigurationError);
});

test('transition validation rejects invalid ACK and deadline timestamps', () => {
  const acknowledged = {
    transitionId: 'T-ACK',
    stage: 'YELLOW',
    targetAxis: 'NORTH_SOUTH',
    stageCommandId: 'CMD-YELLOW',
    stageAcknowledgedAt: 'not-a-date',
    stageAcknowledgedActualState: {
      NORTH: 'YELLOW',
      SOUTH: 'YELLOW',
      LOADING: 'RED',
    },
    minimumHoldDurationMs: 5000,
    stageDeadline: '2026-12-08T00:00:05Z',
  };
  assert.throws(() => validateTransitionData(acknowledged, directions),
    InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    ...acknowledged,
    stageAcknowledgedAt: new Date('invalid'),
  }, directions), InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    ...acknowledged,
    stageAcknowledgedAt: '2026-12-08T00:00:00Z',
    stageDeadline: 'not-a-date',
  }, directions), InvalidTransitionOperationError);
});

test('transition validation checks acknowledged state and hold deadline', () => {
  const ackTime = '2026-12-08T00:00:00Z';
  const base = {
    transitionId: 'T-ACK',
    stage: 'YELLOW',
    targetAxis: 'NORTH_SOUTH',
    stageCommandId: 'CMD-YELLOW',
    stageAcknowledgedAt: ackTime,
    stageAcknowledgedActualState: {
      NORTH: 'YELLOW',
      SOUTH: 'YELLOW',
      LOADING: 'RED',
    },
    minimumHoldDurationMs: 5000,
    stageDeadline: '2026-12-08T00:00:05Z',
  };
  assert.equal(validateTransitionData(base, directions), true);

  assert.throws(() => validateTransitionData({
    ...base,
    stageAcknowledgedActualState: { NORTH: 'YELLOW', SOUTH: 'YELLOW' },
  }, directions), InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    ...base,
    stageDeadline: '2026-12-08T00:00:04Z',
  }, directions), InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    ...base,
    stageDeadline: '2026-12-08T00:00:06Z',
  }, directions), InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    ...base,
    expectedDesiredState: {
      NORTH: 'RED',
      SOUTH: 'RED',
      LOADING: 'GREEN',
    },
  }, directions), InvalidTransitionOperationError);
});

test('transition validation rejects unknown target axes and invalid ACK evidence', () => {
  assert.throws(() => validateTransitionData({
    transitionId: 'T-UNKNOWN',
    stage: 'YELLOW',
    targetAxis: 'UNKNOWN_AXIS',
    stageCommandId: 'CMD-UNKNOWN',
    minimumHoldDurationMs: 5000,
  }, directions), InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    transitionId: 'T-PARTIAL',
    stage: 'YELLOW',
    targetAxis: 'NORTH_SOUTH',
    stageCommandId: 'CMD-PARTIAL',
    stageAcknowledgedAt: '2026-12-08T00:00:00Z',
    minimumHoldDurationMs: 5000,
  }, directions), InvalidTransitionOperationError);

  assert.throws(() => validateTransitionData({
    transitionId: 'T-DEADLINE',
    stage: 'ALL_RED',
    targetAxis: 'LOADING_BAY',
    stageCommandId: 'CMD-DEADLINE',
    minimumHoldDurationMs: 2000,
    stageDeadline: '2026-12-08T00:00:02Z',
  }, directions), InvalidTransitionOperationError);
});

test('TARGET_GREEN remains valid without a clearance deadline', () => {
  assert.equal(validateTransitionData({
    transitionId: 'T-TARGET',
    stage: 'TARGET_GREEN',
    targetAxis: 'LOADING_BAY',
    stageCommandId: 'CMD-TARGET',
    stageDeadline: null,
    minimumHoldDurationMs: null,
  }, directions), true);

  assert.throws(() => validateTransitionData({
    transitionId: 'T-TARGET',
    stage: 'TARGET_GREEN',
    targetAxis: 'LOADING_BAY',
    stageCommandId: 'CMD-TARGET',
    stageDeadline: '2026-12-08T00:00:02Z',
  }, directions), InvalidTransitionOperationError);
});

test('vehicle event timestamp accepts ISO timestamps and rejects invalid forms', () => {
  const event = {
    eventId: 'EVT-TIME',
    junctionId: 'bay-9',
    externalVehicleId: 'VEH-1',
    vehicleType: 'CRANE',
    direction: 'ONE',
    eventType: 'VEHICLE_ARRIVED',
    sequenceNo: 4,
  };
  assert.equal(validateVehicleEventData({
    ...event,
    eventTimestamp: '2026-12-08T00:00:00.123Z',
  }), true);
  assert.equal(validateVehicleEventData({
    ...event,
    eventTimestamp: new Date('2026-12-08T00:00:00Z'),
  }), true);
  assert.throws(() => validateVehicleEventData({
    ...event,
    eventTimestamp: '2026-12-08',
  }), InvalidVehicleEventError);
  assert.throws(() => validateVehicleEventData({
    ...event,
    eventTimestamp: 'definitely-not-a-date',
  }), InvalidVehicleEventError);
  assert.throws(() => validateVehicleEventData({
    ...event,
    eventTimestamp: new Date('invalid'),
  }), InvalidVehicleEventError);
  assert.throws(() => validateVehicleEventData({
    ...event,
    eventTimestamp: 1765152000000,
  }), InvalidVehicleEventError);
});

test('domain factories reject invalid data and normalize supported data', () => {
  assert.throws(() => createQueueData(-1, []), InvalidDomainDataError);
  assert.throws(() => createQueueData(1, []), InvalidDomainDataError);
  assert.throws(() => createQueueData(1, 'VEHICLE'), InvalidDomainDataError);
  assert.throws(() => createVehicleData({
    externalVehicleId: '',
    vehicleTypeKey: 'CRANE',
    prioritySnapshot: 80,
    active: true,
  }), InvalidDomainDataError);
  assert.throws(() => createVehicleEventData({
    eventId: '',
  }), InvalidVehicleEventError);
  assert.throws(() => createJunctionState({ code: 'PARTIAL' }), InvalidJunctionConfigurationError);
  assert.throws(() => createDomainResult('UNKNOWN'), InvalidDomainDataError);

  const data = { nested: { value: 1 } };
  data.circular = data;
  assert.throws(() => normalizeDomainData(data), InvalidDomainDataError);
});

test('junction validation rejects invalid active transition and incomplete state', () => {
  assert.throws(() => validateJunctionConfiguration(junction({
    activeTransition: {
      transitionId: 'T-INVALID',
      stage: 'YELLOW',
      targetAxis: 'UNKNOWN_AXIS',
      stageCommandId: 'CMD-INVALID',
      minimumHoldDurationMs: 5000,
    },
  })), InvalidTransitionOperationError);

  assert.throws(() => validateJunctionConfiguration(junction({
    desiredState: { NORTH: 'GREEN', SOUTH: 'GREEN' },
  })), InvalidSignalStateError);

  assert.throws(() => validateJunctionConfiguration(junction({
    actualState: { NORTH: 'GREEN', SOUTH: 'GREEN', LOADING: 'GREEN' },
  })), SafetyInvariantViolationError);

  assert.throws(() => validateJunctionConfiguration(junction({
    queues: undefined,
  })), InvalidJunctionConfigurationError);
});

test('direction lookup and signal-state utilities reject invalid input', () => {
  assert.deepEqual(getDirectionAxisLookup(directions), {
    NORTH: 'NORTH_SOUTH',
    SOUTH: 'NORTH_SOUTH',
    LOADING: 'LOADING_BAY',
  });
  assert.throws(() => getDirectionAxisLookup([
    { key: 'ONE', axis: 'A' },
    { key: 'ONE', axis: 'A' },
  ]), InvalidJunctionConfigurationError);
  assert.throws(() => cloneSignalState({ NORTH: 'BLUE' }), InvalidSignalStateError);
  assert.throws(() => signalStatesEqual({ NORTH: 'GREEN' }, null), InvalidSignalStateError);
});

test('scheduler weights accept decimals while threshold and bonus remain integer', () => {
  assert.equal(validateSchedulerConfiguration({
    queueWeight: 1.5,
    priorityWeight: 2.25,
    waitingWeight: 0.75,
    starvationThresholdSeconds: 300,
    starvationBonus: 200,
  }), true);
  assert.throws(() => validateSchedulerConfiguration({
    queueWeight: 1,
    priorityWeight: 2,
    waitingWeight: 1,
    starvationThresholdSeconds: 300.5,
    starvationBonus: 200,
  }), InvalidDomainDataError);
});
