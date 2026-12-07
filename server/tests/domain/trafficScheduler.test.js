import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_VEHICLE_TYPE_PRIORITIES,
  InvalidDomainDataError,
  calculateSchedulerScore,
  evaluateTrafficSchedule,
} from '../../src/domain/index.js';

const directions = [
  { key: 'NORTH', axis: 'NORTH_SOUTH' },
  { key: 'SOUTH', axis: 'NORTH_SOUTH' },
  { key: 'EAST', axis: 'EAST_WEST' },
];

function junction(overrides = {}) {
  return {
    name: 'Scheduler Junction',
    code: 'SCHED-1',
    enabled: true,
    directions,
    mode: 'AUTOMATIC',
    queues: {
      NORTH: { count: 0, activeVehicleIds: [] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
    desiredState: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED' },
    actualState: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED' },
    controllerStatus: 'ONLINE',
    schedulerConfig: {
      queueWeight: 3,
      priorityWeight: 2,
      waitingWeight: 1,
      starvationThresholdSeconds: 300,
      starvationBonus: 200,
    },
    activeTransition: null,
    pendingControllerCommand: null,
    ...overrides,
  };
}

const now = new Date('2026-12-08T00:10:00.000Z');

test('scheduler score implements the documented formula and weights', () => {
  const result = calculateSchedulerScore({
    queueSize: 2,
    highestVehiclePriority: 70,
    waitingSeconds: 30,
    starvationBonus: 200,
  }, junction().schedulerConfig);
  assert.equal(result.score, 376);
  assert.deepEqual(result.breakdown, {
    queueSize: 2,
    queueContribution: 6,
    highestVehiclePriority: 70,
    priorityContribution: 140,
    waitingSeconds: 30,
    waitingContribution: 30,
    starvationBonus: 200,
  });

  const custom = calculateSchedulerScore({
    queueSize: 1,
    highestVehiclePriority: 10,
    waitingSeconds: 5,
  }, {
    queueWeight: 10,
    priorityWeight: 4,
    waitingWeight: 3,
    starvationThresholdSeconds: 100,
    starvationBonus: 50,
  });
  assert.equal(custom.score, 65);
});

test('default priorities and custom priorities are resolved dynamically', () => {
  assert.equal(DEFAULT_VEHICLE_TYPE_PRIORITIES.EMERGENCY, 100);
  assert.equal(DEFAULT_VEHICLE_TYPE_PRIORITIES.TRUCK, 70);
  assert.equal(DEFAULT_VEHICLE_TYPE_PRIORITIES.FORKLIFT, 50);
  assert.equal(DEFAULT_VEHICLE_TYPE_PRIORITIES.EMPLOYEE_VEHICLE, 20);

  const state = junction({
    queues: {
      NORTH: { count: 2, activeVehicleIds: ['V1', 'V2'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, {
    now,
    vehicles: [
      { externalVehicleId: 'V1', prioritySnapshot: 55, active: true },
      { externalVehicleId: 'V2', prioritySnapshot: 91, active: true },
    ],
  });
  assert.equal(result.selectedDirection, 'NORTH');
  assert.equal(result.candidateScores[0].highestVehiclePriority, 91);

  const customResult = evaluateTrafficSchedule(state, {
    now,
    vehicleTypes: { CRANE: 140, FORKLIFT: 55 },
    vehicles: [
      { externalVehicleId: 'V1', vehicleTypeKey: 'CRANE', active: true },
      { externalVehicleId: 'V2', vehicleTypeKey: 'FORKLIFT', active: true },
    ],
  });
  assert.equal(customResult.candidateScores[0].highestVehiclePriority, 140);
});

test('mixed queues use only the highest valid vehicle priority', () => {
  const state = junction({
    queues: {
      NORTH: { count: 3, activeVehicleIds: ['A', 'B', 'C'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, {
    now,
    vehicles: [
      { externalVehicleId: 'A', prioritySnapshot: 20, active: true },
      { externalVehicleId: 'B', prioritySnapshot: 70, active: true },
      { externalVehicleId: 'C', prioritySnapshot: -1, vehicleTypeKey: 'UNKNOWN', active: true },
    ],
  });
  assert.equal(result.candidateScores[0].highestVehiclePriority, 70);
});

test('empty queues are excluded and missing priority data contributes zero', () => {
  const state = junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['A'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, {
    now,
    vehicles: [{ externalVehicleId: 'A', prioritySnapshot: null, active: true }],
  });
  assert.equal(result.selectedDirection, 'NORTH');
  assert.equal(result.candidateScores[0].highestVehiclePriority, 0);
  assert.ok(result.data.ineligible.some((item) =>
    item.direction === 'SOUTH' && item.reason === 'Direction has no waiting vehicles.'));
});

test('waiting time uses queue wait start, explicit now, and elapsed whole seconds', () => {
  const state = junction({
    queues: {
      NORTH: {
        count: 1,
        activeVehicleIds: ['A'],
        waitStartedAt: '2026-12-08T00:08:31.900Z',
      },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, { now });
  assert.equal(result.candidateScores[0].waitingSeconds, 88);

  const future = evaluateTrafficSchedule(junction({
    queues: {
      NORTH: {
        count: 1,
        activeVehicleIds: ['A'],
        waitStartedAt: '2026-12-08T00:11:00.000Z',
      },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  }), { now });
  assert.equal(future.candidateScores[0].waitingSeconds, 0);
});

test('waiting start falls back to oldest vehicle arrival and missing timestamp gives zero', () => {
  const state = junction({
    queues: {
      NORTH: { count: 2, activeVehicleIds: ['A', 'B'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, {
    now,
    vehicles: [
      { externalVehicleId: 'A', arrivedAt: '2026-12-08T00:07:00.000Z' },
      { externalVehicleId: 'B', arrivedAt: '2026-12-08T00:09:00.000Z' },
    ],
  });
  assert.equal(result.candidateScores[0].waitingSeconds, 180);

  const missing = evaluateTrafficSchedule(junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['A'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  }), { now });
  assert.equal(missing.candidateScores[0].waitingSeconds, 0);
});

test('starvation bonus applies at threshold and can be configured', () => {
  const state = junction({
    queues: {
      NORTH: {
        count: 1,
        activeVehicleIds: ['A'],
        waitStartedAt: '2026-12-08T00:05:00.000Z',
      },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, { now });
  assert.equal(result.candidateScores[0].starvationBonusApplied, true);
  assert.equal(result.candidateScores[0].breakdown.starvationBonus, 200);

  const changed = junction({
    schedulerConfig: {
      queueWeight: 3,
      priorityWeight: 2,
      waitingWeight: 1,
      starvationThresholdSeconds: 400,
      starvationBonus: 25,
    },
  });
  changed.queues.NORTH = {
    count: 1,
    activeVehicleIds: ['A'],
    waitStartedAt: '2026-12-08T00:05:00.000Z',
  };
  const changedResult = evaluateTrafficSchedule(changed, { now });
  assert.equal(changedResult.candidateScores[0].starvationBonusApplied, false);
  assert.equal(changedResult.candidateScores[0].breakdown.starvationBonus, 0);
});

test('ineligible directions and no candidate are reported safely', () => {
  const disabled = evaluateTrafficSchedule(junction({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH', enabled: false },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
    ],
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['A'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
    },
    desiredState: { NORTH: 'RED', SOUTH: 'RED' },
    actualState: { NORTH: 'RED', SOUTH: 'RED' },
  }), { now });
  assert.equal(disabled.accepted, false);
  assert.match(disabled.data.ineligible[0].reason, /disabled/i);

  const none = evaluateTrafficSchedule(junction(), { now });
  assert.equal(none.accepted, false);
  assert.equal(none.selectedDirection, null);
});

test('conflicting, unknown, degraded, transition, and command states block scheduling', () => {
  const baseQueue = {
    NORTH: { count: 1, activeVehicleIds: ['A'] },
    SOUTH: { count: 0, activeVehicleIds: [] },
    EAST: { count: 1, activeVehicleIds: ['B'] },
  };

  const conflicting = evaluateTrafficSchedule(junction({
    queues: baseQueue,
    actualState: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED' },
  }), { now });
  assert.equal(conflicting.candidateScores.some((c) => c.direction === 'EAST'), false);

  for (const overrides of [
    { controllerStatus: 'UNKNOWN' },
    { controllerStatus: 'OFFLINE' },
    { mode: 'DEGRADED' },
    { mode: 'MANUAL' },
    { activeTransition: { stage: 'YELLOW' } },
    { pendingControllerCommand: { commandId: 'CMD-1' } },
    { actualState: { NORTH: 'YELLOW', SOUTH: 'RED', EAST: 'RED' } },
  ]) {
    const result = evaluateTrafficSchedule(junction({
      queues: baseQueue,
      ...overrides,
    }), { now });
    assert.equal(result.accepted, false);
  }
});

test('equal scores use waiting, queue, direction order, and name deterministically', () => {
  const state = junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['A'] },
      SOUTH: { count: 1, activeVehicleIds: ['B'] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const options = {
    now,
    vehicles: [
      { externalVehicleId: 'A', prioritySnapshot: 20, arrivedAt: '2026-12-08T00:09:00Z' },
      { externalVehicleId: 'B', prioritySnapshot: 20, arrivedAt: '2026-12-08T00:09:00Z' },
    ],
  };
  const first = evaluateTrafficSchedule(state, options);
  const second = evaluateTrafficSchedule(state, {
    ...options,
    vehicles: [...options.vehicles].reverse(),
  });
  assert.equal(first.selectedDirection, 'NORTH');
  assert.equal(second.selectedDirection, 'NORTH');
});

test('scheduler rejects invalid configuration and missing or malformed explicit now', () => {
  assert.throws(() => evaluateTrafficSchedule(junction({
    schedulerConfig: {
      queueWeight: -1,
      priorityWeight: 2,
      waitingWeight: 1,
      starvationThresholdSeconds: 300,
      starvationBonus: 200,
    },
  }), { now }), InvalidDomainDataError);
  assert.throws(() => evaluateTrafficSchedule(junction(), {}),
    InvalidDomainDataError);
  assert.throws(() => evaluateTrafficSchedule(junction(), { now: 'not-a-time' }),
    InvalidDomainDataError);
});
