import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  InvalidDomainDataError,
  evaluateTrafficSchedule,
} from '../../../src/domain/index.js';

const directions = [
  { key: 'NORTH', axis: 'NORTH_SOUTH' },
  { key: 'SOUTH', axis: 'NORTH_SOUTH' },
  { key: 'EAST', axis: 'EAST_WEST', enabled: false },
];

const now = '2026-12-08T00:10:00.000Z';

function junction(overrides = {}) {
  return {
    name: 'Review Junction',
    code: 'REVIEW-1',
    enabled: true,
    directions,
    mode: 'AUTOMATIC',
    queues: {
      NORTH: { count: 0, activeVehicleIds: [] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 1, activeVehicleIds: ['V-E'] },
    },
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED' },
    actualState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED' },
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

test('disabled direction with confirmed GREEN blocks conflicting candidates', () => {
  const state = junction({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST', enabled: false },
    ],
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['V-N'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN' },
    actualState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN' },
  });
  const result = evaluateTrafficSchedule(state, { now });
  assert.equal(result.accepted, false);
  assert.equal(result.data.candidates.length, 0);
  assert.equal(result.data.ineligible.find((item) => item.direction === 'NORTH').reason,
    'Direction conflicts with the currently confirmed GREEN axis.');
});

test('a disabled direction green in the candidate same axis does not conflict', () => {
  const state = junction({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH', enabled: false },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
    ],
    queues: {
      NORTH: { count: 0, activeVehicleIds: [] },
      SOUTH: { count: 1, activeVehicleIds: ['V-S'] },
    },
    desiredState: { NORTH: 'GREEN', SOUTH: 'GREEN' },
    actualState: { NORTH: 'GREEN', SOUTH: 'GREEN' },
  });
  const result = evaluateTrafficSchedule(state, { now });
  assert.equal(result.accepted, true);
  assert.equal(result.selectedDirection, 'SOUTH');
});

test('missing actual or desired direction key blocks scheduling', () => {
  for (const overrides of [
    { actualState: { NORTH: 'RED', SOUTH: 'RED' } },
    { desiredState: { NORTH: 'RED', SOUTH: 'RED' } },
  ]) {
    const result = evaluateTrafficSchedule(junction(overrides), { now });
    assert.equal(result.accepted, false);
    assert.match(result.rejectionReason, /Malformed signal state|missing/i);
  }
});

test('extra signal-state keys and malformed values block scheduling', () => {
  const extra = evaluateTrafficSchedule(junction({
    actualState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', EXTRA: 'RED' },
    desiredState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', EXTRA: 'RED' },
  }), { now });
  assert.equal(extra.accepted, false);
  assert.match(extra.rejectionReason, /Malformed signal state/);

  const malformed = evaluateTrafficSchedule(junction({
    actualState: { NORTH: 'BLUE', SOUTH: 'RED', EAST: 'RED' },
    desiredState: { NORTH: 'BLUE', SOUTH: 'RED', EAST: 'RED' },
  }), { now });
  assert.equal(malformed.accepted, false);
  assert.match(malformed.rejectionReason, /Malformed signal state/);
});

test('actual and desired state divergence blocks scheduling', () => {
  const result = evaluateTrafficSchedule(junction({
    actualState: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED' },
    desiredState: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED' },
  }), { now });
  assert.equal(result.accepted, false);
  assert.match(result.rejectionReason, /diverge/i);
});

test('zero starvation threshold is rejected instead of qualifying missing timestamps', () => {
  const state = junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['V-N'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
    schedulerConfig: {
      queueWeight: 3,
      priorityWeight: 2,
      waitingWeight: 1,
      starvationThresholdSeconds: 0,
      starvationBonus: 200,
    },
  });
  assert.throws(() => evaluateTrafficSchedule(state, { now }), InvalidDomainDataError);
});

test('missing and future timestamps do not receive starvation bonus', () => {
  const missing = evaluateTrafficSchedule(junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['V-N'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  }), { now });
  assert.equal(missing.candidateScores[0].waitingSeconds, 0);
  assert.equal(missing.candidateScores[0].starvationBonusApplied, false);

  const future = evaluateTrafficSchedule(junction({
    queues: {
      NORTH: {
        count: 1,
        activeVehicleIds: ['V-N'],
        waitStartedAt: '2026-12-08T00:11:00.000Z',
      },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  }), { now });
  assert.equal(future.candidateScores[0].waitingSeconds, 0);
  assert.equal(future.candidateScores[0].starvationBonusApplied, false);
});

test('starvation threshold boundary applies only at or above the threshold', () => {
  const atThreshold = evaluateTrafficSchedule(junction({
    queues: {
      NORTH: {
        count: 1,
        activeVehicleIds: ['V-N'],
        waitStartedAt: '2026-12-08T00:05:00.000Z',
      },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  }), { now });
  assert.equal(atThreshold.candidateScores[0].starvationBonusApplied, true);

  const below = evaluateTrafficSchedule(junction({
    queues: {
      NORTH: {
        count: 1,
        activeVehicleIds: ['V-N'],
        waitStartedAt: '2026-12-08T00:05:01.000Z',
      },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  }), { now });
  assert.equal(below.candidateScores[0].waitingSeconds, 299);
  assert.equal(below.candidateScores[0].starvationBonusApplied, false);
  assert.equal(below.candidateScores[0].starvationStatus, 'APPROACHING');
});

test('invalid first vehicle timestamp falls through to a valid fallback field', () => {
  const state = junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['V-N'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, {
    now,
    vehicles: [{
      externalVehicleId: 'V-N',
      arrivedAt: 'invalid',
      arrivalTimestamp: '2026-12-08T00:07:00.000Z',
    }],
  });
  assert.equal(result.candidateScores[0].waitingSeconds, 180);
});

test('primary API rejects null, malformed, and missing now options', () => {
  const state = junction();
  for (const options of [null, undefined, [], 'now', { vehicles: [] }]) {
    assert.throws(
      () => evaluateTrafficSchedule(state, options),
      InvalidDomainDataError,
    );
  }
  assert.throws(
    () => evaluateTrafficSchedule(state, { now: 'invalid' }),
    InvalidDomainDataError,
  );
  assert.throws(
    () => evaluateTrafficSchedule(state, { now, vehicles: 42 }),
    InvalidDomainDataError,
  );
  assert.throws(
    () => evaluateTrafficSchedule(state, { now, vehicleTypes: 42 }),
    InvalidDomainDataError,
  );
});

test('vehicle type array mapping uses domain key and priority fields', () => {
  const state = junction({
    queues: {
      NORTH: { count: 1, activeVehicleIds: ['V-N'] },
      SOUTH: { count: 0, activeVehicleIds: [] },
      EAST: { count: 0, activeVehicleIds: [] },
    },
  });
  const result = evaluateTrafficSchedule(state, {
    now,
    vehicleTypes: [{
      key: 'CRANE',
      displayName: 'Crane',
      priority: 125,
      enabled: true,
    }],
    vehicles: [{ externalVehicleId: 'V-N', vehicleTypeKey: 'CRANE' }],
  });
  assert.equal(result.candidateScores[0].highestVehiclePriority, 125);
});
