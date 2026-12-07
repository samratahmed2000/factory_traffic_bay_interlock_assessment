import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import Junction from '../../src/persistence/models/Junction.model.js';
import Vehicle from '../../src/persistence/models/Vehicle.model.js';
import VehicleType from '../../src/persistence/models/VehicleType.model.js';
import TrafficEvent from '../../src/persistence/models/TrafficEvent.model.js';
import OutboxCommand from '../../src/persistence/models/OutboxCommand.model.js';
import AuditLog from '../../src/persistence/models/AuditLog.model.js';

function junctionData(overrides = {}) {
  return {
    name: 'Dynamic Junction',
    code: 'DYNAMIC-1',
    enabled: true,
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST' },
    ],
    mode: 'AUTOMATIC',
    queues: new Map([
      ['NORTH', { count: 0, activeVehicleIds: [], waitStartedAt: null }],
      ['EAST', { count: 0, activeVehicleIds: [], waitStartedAt: null }],
    ]),
    desiredState: new Map([
      ['NORTH', 'GREEN'],
      ['EAST', 'RED'],
    ]),
    actualState: new Map([
      ['NORTH', 'GREEN'],
      ['EAST', 'RED'],
    ]),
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

test('junction validates dynamic directions and queue counts', async () => {
  const valid = new Junction(junctionData());
  await valid.validate();

  const invalidQueue = new Junction(junctionData({
    queues: new Map([
      ['NORTH', { count: 1, activeVehicleIds: [], waitStartedAt: null }],
      ['EAST', { count: 0, activeVehicleIds: [], waitStartedAt: null }],
    ]),
  }));
  await assert.rejects(() => invalidQueue.validate());

  const duplicateDirection = new Junction(junctionData({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
    ],
  }));
  await assert.rejects(() => duplicateDirection.validate());
});

test('junction validates active transition target and command snapshot consistency', async () => {
  const commandId = 'CMD-STAGE-1';
  const transitionId = 'TRANSITION-1';
  const activeTransition = {
    transitionId,
    stage: 'YELLOW',
    targetAxis: 'EAST_WEST',
    stageCommandId: commandId,
    stageAcknowledgedAt: null,
    stageAcknowledgedActualState: null,
    minimumHoldDurationMs: 5000,
    stageDeadline: null,
  };
  const pendingControllerCommand = {
    commandId,
    outboxId: new mongoose.Types.ObjectId(),
    status: 'PENDING',
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    transitionId,
    stage: 'YELLOW',
    order: 1,
  };
  const valid = new Junction(junctionData({
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    activeTransition,
    pendingControllerCommand,
  }));
  await valid.validate();

  const wrongAxis = new Junction(junctionData({
    activeTransition: { ...activeTransition, targetAxis: 'UNCONFIGURED' },
    pendingControllerCommand,
  }));
  await assert.rejects(() => wrongAxis.validate());

  const mismatchedCommand = new Junction(junctionData({
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    activeTransition,
    pendingControllerCommand: { ...pendingControllerCommand, commandId: 'OTHER' },
  }));
  await assert.rejects(() => mismatchedCommand.validate());
});

test('junction, vehicle, event, outbox, and audit expose required unique indexes', () => {
  assert.ok(Junction.schema.indexes().some(([fields]) => fields.code === 1));
  assert.ok(Vehicle.schema.indexes().some(([fields]) => fields.externalVehicleId === 1));
  assert.ok(VehicleType.schema.indexes().some(([fields]) => fields.key === 1));
  assert.ok(TrafficEvent.schema.indexes().some(([fields]) => fields.eventId === 1));
  assert.ok(OutboxCommand.schema.indexes().some(([fields]) => fields.commandId === 1));
  assert.ok(OutboxCommand.schema.indexes().some(([fields]) => fields.junctionId === 1 && fields.order === 1));
  assert.ok(AuditLog.schema.indexes().some(([fields]) => fields.idempotencyKey === 1));
});

test('vehicle type validates dynamic configuration and ranges', async () => {
  const valid = new VehicleType({
    key: 'CRANE',
    displayName: 'Crane',
    priority: 80,
    preemptionLevel: 2,
    enabled: true,
  });
  await valid.validate();

  await assert.rejects(() => new VehicleType({
    key: '',
    displayName: '',
    priority: -1,
    preemptionLevel: 4,
  }).validate());
});

test('vehicle validates sequence and unique external identity fields', async () => {
  const vehicle = new Vehicle({
    externalVehicleId: 'VEH-1',
    vehicleTypeKey: 'TRUCK',
    prioritySnapshot: 70,
    prioritySnapshotAt: new Date(),
    lastProcessedSequenceNo: 12,
    active: true,
  });
  await vehicle.validate();

  await assert.rejects(() => new Vehicle({
    externalVehicleId: 'VEH-2',
    vehicleTypeKey: 'TRUCK',
    prioritySnapshot: -1,
    prioritySnapshotAt: new Date(),
  }).validate());
});

test('traffic event accepts the required enums and rejects invalid status', async () => {
  const base = {
    eventId: 'event-1',
    requestPayload: {
      event_id: 'event-1',
      vehicle_id: 'VEH-1',
      vehicle_type: 'TRUCK',
      sequence_no: 10,
      timestamp: new Date().toISOString(),
      junctionId: 'J-1',
      direction: 'NORTH',
      eventType: 'VEHICLE_ARRIVED',
    },
    junctionId: new mongoose.Types.ObjectId(),
    vehicleId: new mongoose.Types.ObjectId(),
    externalVehicleId: 'VEH-1',
    vehicleType: 'TRUCK',
    eventType: 'VEHICLE_ARRIVED',
    direction: 'NORTH',
    sequenceNo: 10,
    eventTimestamp: new Date(),
  };
  await new TrafficEvent(base).validate();
  await assert.rejects(() => new TrafficEvent({ ...base, status: 'UNKNOWN' }).validate());
});

test('outbox validates status-specific lease and acknowledgement fields', async () => {
  const base = {
    commandId: 'cmd-1',
    junctionId: new mongoose.Types.ObjectId(),
    desiredState: new Map([['NORTH', 'RED'], ['EAST', 'GREEN']]),
    order: 1,
    correlationId: 'corr-1',
    dispatchIdempotencyKey: 'cmd-1',
  };

  await new OutboxCommand({ ...base, status: 'PENDING' }).validate();
  await assert.rejects(() => new OutboxCommand({
    ...base,
    status: 'ACKNOWLEDGED',
  }).validate());
  await assert.rejects(() => new OutboxCommand({
    ...base,
    status: 'FAILED',
  }).validate());

  await new OutboxCommand({
    ...base,
    status: 'PROCESSING',
    workerId: 'worker-1',
    claimedAt: new Date('2026-12-08T00:00:00.000Z'),
    leaseExpiresAt: new Date('2026-12-08T00:00:30.000Z'),
  }).validate();
  await assert.rejects(() => new OutboxCommand({
    ...base,
    status: 'PROCESSING',
    workerId: 'worker-1',
  }).validate());

  const acked = new OutboxCommand({
    ...base,
    status: 'ACKNOWLEDGED',
    dispatchedAt: new Date('2026-12-08T00:00:00.000Z'),
    acknowledgedAt: new Date('2026-12-08T00:00:01.000Z'),
    acknowledgedActualState: new Map([['NORTH', 'RED'], ['EAST', 'GREEN']]),
    terminalOutcome: 'ACK',
  });
  await acked.validate();
  assert.equal(acked.status, 'ACKNOWLEDGED');
  await assert.rejects(() => new OutboxCommand({
    ...base,
    status: 'ACKNOWLEDGED',
    acknowledgedAt: new Date('2026-12-08T00:00:01.000Z'),
    acknowledgedActualState: new Map([['NORTH', 'GREEN']]),
    terminalOutcome: 'ACK',
  }).validate());
});

test('audit validates append-only audit fields and idempotency key', async () => {
  await new AuditLog({
    junctionId: new mongoose.Types.ObjectId(),
    eventType: 'VEHICLE_EVENT',
    mode: 'AUTOMATIC',
    actorType: 'TELEMETRY',
    correlationId: 'corr-1',
    idempotencyKey: 'junction:VEHICLE_EVENT:corr-1:1',
    outcome: 'ACCEPTED',
  }).validate();

  await assert.rejects(() => new AuditLog({
    eventType: 'VEHICLE_EVENT',
    mode: 'AUTOMATIC',
    actorType: 'TELEMETRY',
    correlationId: 'corr-1',
    idempotencyKey: '',
    outcome: 'UNKNOWN',
  }).validate());
});
