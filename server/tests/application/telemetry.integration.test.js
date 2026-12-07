import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import TelemetryService, { mapTelemetryEventType } from '../../src/application/TelemetryService.js';
import { VEHICLE_EVENT_TYPES } from '../../src/domain/constants/domainConstants.js';
import { applyTelemetryQueueOperation } from '../../src/domain/traffic/telemetryOperations.js';
import Junction from '../../src/persistence/models/Junction.model.js';
import VehicleType from '../../src/persistence/models/VehicleType.model.js';
import Vehicle from '../../src/persistence/models/Vehicle.model.js';
import TrafficEvent from '../../src/persistence/models/TrafficEvent.model.js';
import OutboxCommand from '../../src/persistence/models/OutboxCommand.model.js';
import AuditLog from '../../src/persistence/models/AuditLog.model.js';
import JunctionRepository from '../../src/persistence/repositories/JunctionRepository.js';

let replSet;
let skipReason;

before(async () => {
  try {
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    await mongoose.connect(replSet.getUri(), { serverSelectionTimeoutMS: 10000 });
  } catch (error) {
    skipReason = `Replica-set MongoDB unavailable: ${error.message}`;
  }
});

after(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

function requireReplicaSet(t) {
  if (skipReason) {
    t.skip(skipReason);
    return false;
  }
  return true;
}

async function setup({
  directions = [
    { key: 'NORTH', axis: 'NORTH_SOUTH' },
    { key: 'EAST', axis: 'EAST_WEST' },
  ],
  disabledDirections = [],
  vehicleTypePriority = 50,
  secondJunction = false,
} = {}) {
  await mongoose.connection.dropDatabase();
  await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).syncIndexes()));
  await VehicleType.create({
    key: 'FORKLIFT',
    displayName: 'Forklift',
    priority: vehicleTypePriority,
    preemptionLevel: 1,
    enabled: true,
  });
  const queues = new Map(directions.map(({ key }) => [
    key,
    { count: 0, activeVehicleIds: [], waitStartedAt: null },
  ]));
  const desiredState = new Map(directions.map(({ key }, index) => [
    key,
    index === 0 ? 'GREEN' : 'RED',
  ]));
  const junctionDefaults = {
    name: 'Bay A',
    enabled: true,
    directions: directions.map((item) => ({
      ...item,
      enabled: !disabledDirections.includes(item.key),
    })),
    mode: 'AUTOMATIC',
    queues,
    desiredState,
    actualState: desiredState,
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
  };
  await Junction.create({ ...junctionDefaults, code: 'JUNCTION-A' });
  if (secondJunction) {
    await Junction.create({
      ...junctionDefaults,
      name: 'Bay B',
      code: 'JUNCTION-B',
      queues: new Map(directions.map(({ key }) => [
        key,
        { count: 0, activeVehicleIds: [], waitStartedAt: null },
      ])),
    });
  }
}

function telemetry({
  eventId = 'EVT-10001',
  vehicleId = 'VEH-1001',
  vehicleType = 'FORKLIFT',
  sequenceNo = 12,
  timestamp = '2026-12-08T10:30:00.000Z',
  junctionId = 'JUNCTION-A',
  direction = 'EAST',
  eventType = 'VEHICLE_ARRIVED',
} = {}) {
  return {
    event_id: eventId,
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: sequenceNo,
    timestamp,
    junctionId,
    direction,
    eventType,
  };
}

function queueFor(junction, direction) {
  return junction.queues[direction] ?? junction.queues.get?.(direction);
}

test('external event types map to canonical domain events and both domain branches mutate queues correctly', () => {
  assert.equal(mapTelemetryEventType('VEHICLE_ARRIVED'), VEHICLE_EVENT_TYPES.ARRIVED);
  assert.equal(mapTelemetryEventType('VEHICLE_CLEARED'), VEHICLE_EVENT_TYPES.CLEARED);
  assert.throws(() => mapTelemetryEventType('UNSUPPORTED'));
  for (const prototypeEventType of ['constructor', 'toString', '__proto__']) {
    assert.throws(
      () => mapTelemetryEventType(prototypeEventType),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  }

  const junction = {
    directions: [{ key: 'BAY', axis: 'BAY_AXIS', enabled: true }],
    queues: { BAY: { count: 0, activeVehicleIds: [], waitStartedAt: null } },
  };
  const occurredAt = new Date('2026-12-08T10:29:00.000Z');
  const arrival = applyTelemetryQueueOperation(junction, {
    eventId: 'EVT-1',
    externalVehicleId: 'VEH-1',
    vehicleType: 'FORKLIFT',
    eventType: mapTelemetryEventType('VEHICLE_ARRIVED'),
    direction: 'BAY',
    sequenceNo: 1,
    eventTimestamp: occurredAt,
    junctionId: 'BAY-1',
  }, {
    vehicleId: 'vehicle-1',
    now: new Date('2026-12-08T10:30:00.000Z'),
    eventTimestamp: occurredAt,
  });
  assert.equal(arrival.outcome, 'ACCEPTED');
  assert.equal(arrival.data.junction.queues.BAY.count, 1);
  assert.equal(arrival.data.junction.queues.BAY.waitStartedAt.getTime(), occurredAt.getTime());

  const clearance = applyTelemetryQueueOperation(arrival.data.junction, {
    eventId: 'EVT-2',
    externalVehicleId: 'VEH-1',
    vehicleType: 'FORKLIFT',
    eventType: mapTelemetryEventType('VEHICLE_CLEARED'),
    direction: 'BAY',
    sequenceNo: 2,
    eventTimestamp: new Date('2026-12-08T10:29:30.000Z'),
    junctionId: 'BAY-1',
  }, {
    vehicleId: 'vehicle-1',
    now: new Date('2026-12-08T10:30:00.000Z'),
  });
  assert.equal(clearance.outcome, 'ACCEPTED');
  assert.equal(clearance.data.junction.queues.BAY.count, 0);
});

test('delayed clearance stores event occurrence time while updatedAt uses processing time', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup();
  const service = new TelemetryService();
  const arrivalOccurredAt = new Date('2026-12-08T10:28:00.000Z');
  const clearanceOccurredAt = new Date('2026-12-08T10:29:30.000Z');
  const processedAt = new Date('2026-12-08T10:30:01.000Z');

  await service.processEvent(telemetry({ timestamp: arrivalOccurredAt.toISOString() }), {
    now: processedAt,
  });
  await service.processEvent(telemetry({
    eventId: 'EVT-CLEAR-10002',
    sequenceNo: 13,
    timestamp: clearanceOccurredAt.toISOString(),
    eventType: 'VEHICLE_CLEARED',
  }), { now: processedAt });

  const vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  assert.equal(vehicle.arrivedAt.getTime(), arrivalOccurredAt.getTime());
  assert.equal(vehicle.clearedAt.getTime(), clearanceOccurredAt.getTime());
  assert.equal(vehicle.updatedAt.getTime(), processedAt.getTime());
});

test('telemetry arrival starts EAST/WEST YELLOW transition and commits the Outbox atomically', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST' },
      { key: 'WEST', axis: 'EAST_WEST' },
    ],
  });
  const junction = await Junction.findOne({ code: 'JUNCTION-A' });
  junction.desiredState.set('NORTH', 'GREEN');
  junction.desiredState.set('SOUTH', 'RED');
  junction.desiredState.set('EAST', 'RED');
  junction.desiredState.set('WEST', 'RED');
  junction.actualState.set('NORTH', 'GREEN');
  junction.actualState.set('SOUTH', 'RED');
  junction.actualState.set('EAST', 'RED');
  junction.actualState.set('WEST', 'RED');
  await junction.save();

  const payload = telemetry({
    timestamp: '2026-12-08T10:29:00.000Z',
    direction: 'EAST',
  });
  const processedAt = new Date('2026-12-08T10:30:01.000Z');
  const service = new TelemetryService();
  const accepted = await service.processEvent(payload, { now: processedAt });

  assert.equal(
    accepted.outcome,
    'ACCEPTED',
    accepted.rejectionReason ?? JSON.stringify(accepted),
  );
  assert.equal(accepted.status, 'PROCESSED');
  assert.equal(accepted.schedulerDecision.outcome, 'ACCEPTED');
  assert.equal(accepted.schedulerDecision.selectedAxis, 'EAST_WEST');
  assert.equal(accepted.schedulerDecision.selectedDirection, 'EAST');
  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 1);

  const event = await TrafficEvent.findOne({ eventId: payload.event_id }).lean();
  assert.equal(event.status, 'PROCESSED');
  assert.equal(event.eventTimestamp.getTime(), new Date(payload.timestamp).getTime());
  assert.equal(event.processedAt.getTime(), processedAt.getTime());
  assert.deepEqual(event.processingResult, accepted);

  const vehicle = await Vehicle.findOne({ externalVehicleId: payload.vehicle_id }).lean();
  assert.equal(vehicle.lastProcessedSequenceNo, payload.sequence_no);
  assert.equal(vehicle.active, true);
  assert.equal(vehicle.arrivedAt.getTime(), new Date(payload.timestamp).getTime());

  const persistedJunction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(persistedJunction, 'EAST').count, 1);
  assert.equal(queueFor(persistedJunction, 'EAST').waitStartedAt.getTime(),
    new Date(payload.timestamp).getTime());
  assert.equal(queueFor(persistedJunction, 'WEST').count, 0);
  assert.equal(persistedJunction.activeTransition.stage, 'YELLOW');
  assert.equal(persistedJunction.activeTransition.targetAxis, 'EAST_WEST');
  assert.equal(persistedJunction.pendingControllerCommand.status, 'PENDING');
  assert.equal(persistedJunction.pendingControllerCommand.stage, 'YELLOW');

  const command = await OutboxCommand.findOne({ correlationId: payload.event_id }).lean();
  assert.ok(command);
  assert.equal(command.stage, 'YELLOW');
  assert.equal(command.targetAxis, 'EAST_WEST');
  assert.equal(command.junctionId.toString(), persistedJunction._id.toString());
  assert.equal(command.order, 1);
  assert.equal(command.status, 'PENDING');
  assert.equal(command.commandId, accepted.outboxCommandId);
  assert.equal(persistedJunction.pendingControllerCommand.commandId, command.commandId);
  assert.equal(persistedJunction.pendingControllerCommand.outboxId.toString(),
    command._id.toString());
  assert.equal(persistedJunction.pendingControllerCommand.order, command.order);

  const greenDirections = Object.entries(persistedJunction.actualState)
    .filter(([, signal]) => signal === 'GREEN')
    .map(([key]) => key);
  assert.deepEqual(greenDirections, ['NORTH']);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 1);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 1);

  const duplicate = await service.processEvent(payload, { now: processedAt });
  assert.deepEqual(duplicate, accepted);
  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 1);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 1);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 1);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 1);
  const afterDuplicateJunction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  const afterDuplicateVehicle = await Vehicle.findOne({ externalVehicleId: payload.vehicle_id }).lean();
  assert.equal(queueFor(afterDuplicateJunction, 'EAST').count, 1);
  assert.equal(afterDuplicateJunction.version, persistedJunction.version);
  assert.equal(afterDuplicateVehicle.lastProcessedSequenceNo, payload.sequence_no);
  assert.equal(afterDuplicateVehicle.active, true);
});

test('Outbox creation failure rolls back the complete telemetry transaction', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST' },
      { key: 'WEST', axis: 'EAST_WEST' },
    ],
  });
  const junction = await Junction.findOne({ code: 'JUNCTION-A' });
  junction.desiredState.set('NORTH', 'GREEN');
  junction.desiredState.set('SOUTH', 'RED');
  for (const key of ['EAST', 'WEST']) junction.desiredState.set(key, 'RED');
  junction.actualState.set('NORTH', 'GREEN');
  junction.actualState.set('SOUTH', 'RED');
  for (const key of ['EAST', 'WEST']) junction.actualState.set(key, 'RED');
  await junction.save();

  const failingOutboxRepository = {
    async createWithNextOrder() {
      throw new Error('forced Outbox persistence failure');
    },
  };
  const payload = telemetry({
    eventId: 'EVT-OUTBOX-ROLLBACK',
    timestamp: '2026-12-08T10:29:00.000Z',
  });
  await assert.rejects(
    () => new TelemetryService({ outboxRepository: failingOutboxRepository }).processEvent(payload, {
      now: new Date('2026-12-08T10:30:01.000Z'),
    }),
    /forced Outbox persistence failure/,
  );

  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 0);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 0);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 0);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 0);
  const unchanged = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(unchanged, 'EAST').count, 0);
  assert.equal(queueFor(unchanged, 'EAST').activeVehicleIds.length, 0);
  assert.equal(unchanged.activeTransition, null);
  assert.equal(unchanged.pendingControllerCommand, null);
  assert.equal(unchanged.outboxSequence, 0);
  assert.equal(unchanged.version, 0);
});

test('Junction update failure rolls back vehicle, queue, transition, Outbox, event, and audit writes', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST' },
      { key: 'WEST', axis: 'EAST_WEST' },
    ],
  });
  const junction = await Junction.findOne({ code: 'JUNCTION-A' });
  junction.desiredState.set('NORTH', 'GREEN');
  junction.desiredState.set('SOUTH', 'RED');
  for (const key of ['EAST', 'WEST']) junction.desiredState.set(key, 'RED');
  junction.actualState.set('NORTH', 'GREEN');
  junction.actualState.set('SOUTH', 'RED');
  for (const key of ['EAST', 'WEST']) junction.actualState.set(key, 'RED');
  await junction.save();

  const failingJunctionRepository = new JunctionRepository();
  failingJunctionRepository.updateInTransaction = async () => {
    throw new Error('forced Junction persistence failure');
  };
  const payload = telemetry({
    eventId: 'EVT-JUNCTION-ROLLBACK',
    timestamp: '2026-12-08T10:29:00.000Z',
  });
  await assert.rejects(
    () => new TelemetryService({ junctionRepository: failingJunctionRepository }).processEvent(payload, {
      now: new Date('2026-12-08T10:30:01.000Z'),
    }),
    /forced Junction persistence failure/,
  );

  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 0);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 0);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 0);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 0);
  const unchanged = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(unchanged, 'EAST').count, 0);
  assert.equal(queueFor(unchanged, 'EAST').activeVehicleIds.length, 0);
  assert.equal(unchanged.activeTransition, null);
  assert.equal(unchanged.pendingControllerCommand, null);
  assert.equal(unchanged.outboxSequence, 0);
  assert.equal(unchanged.version, 0);
});

test('Audit persistence failure rolls back all previously written telemetry state', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'NORTH_SOUTH' },
      { key: 'SOUTH', axis: 'NORTH_SOUTH' },
      { key: 'EAST', axis: 'EAST_WEST' },
      { key: 'WEST', axis: 'EAST_WEST' },
    ],
  });
  const junction = await Junction.findOne({ code: 'JUNCTION-A' });
  junction.desiredState.set('NORTH', 'GREEN');
  junction.desiredState.set('SOUTH', 'RED');
  for (const key of ['EAST', 'WEST']) junction.desiredState.set(key, 'RED');
  junction.actualState.set('NORTH', 'GREEN');
  junction.actualState.set('SOUTH', 'RED');
  for (const key of ['EAST', 'WEST']) junction.actualState.set(key, 'RED');
  await junction.save();

  const failingAuditRepository = {
    async append() {
      throw new Error('forced Audit persistence failure');
    },
  };
  const payload = telemetry({
    eventId: 'EVT-AUDIT-ROLLBACK',
    timestamp: '2026-12-08T10:29:00.000Z',
  });
  await assert.rejects(
    () => new TelemetryService({ auditRepository: failingAuditRepository }).processEvent(payload, {
      now: new Date('2026-12-08T10:30:01.000Z'),
    }),
    /forced Audit persistence failure/,
  );

  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 0);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 0);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 0);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 0);
  const unchanged = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(unchanged, 'EAST').count, 0);
  assert.equal(queueFor(unchanged, 'EAST').activeVehicleIds.length, 0);
  assert.equal(unchanged.activeTransition, null);
  assert.equal(unchanged.pendingControllerCommand, null);
  assert.equal(unchanged.outboxSequence, 0);
  assert.equal(unchanged.version, 0);
});

test('arrival result is durably replayed, payload reuse conflicts, and clearance reevaluates scheduling', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
  });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  const payload = telemetry({ timestamp: '2026-12-08T10:29:00.000Z' });

  const accepted = await service.processEvent(payload, { now });
  assert.equal(accepted.outcome, 'ACCEPTED');
  assert.equal(accepted.status, 'PROCESSED');
  const event = await TrafficEvent.findOne({ eventId: payload.event_id }).lean();
  assert.deepEqual(event.processingResult, accepted);
  await assert.rejects(() => TrafficEvent.findOneAndUpdate(
    { _id: event._id },
    { $set: { processingResult: { ...accepted, rejectionReason: 'rewritten' } } },
    { returnDocument: 'after', runValidators: true },
  ));

  const junction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(junction, 'EAST').count, 1);
  assert.equal(queueFor(junction, 'EAST').waitStartedAt.getTime(),
    new Date(payload.timestamp).getTime());
  const vehicle = await Vehicle.findOne({ externalVehicleId: payload.vehicle_id }).lean();
  assert.equal(vehicle.lastProcessedSequenceNo, 12);
  assert.equal(vehicle.active, true);
  assert.equal(vehicle.arrivedAt.getTime(), new Date(payload.timestamp).getTime());
  assert.equal(event.processedAt.getTime(), now.getTime());
  const acceptedAudit = await AuditLog.findOne({ correlationId: payload.event_id }).lean();
  assert.equal(acceptedAudit.createdAt.getTime(), now.getTime());

  const duplicate = await service.processEvent(payload, { now });
  assert.deepEqual(duplicate, accepted);
  const changedPayload = { ...payload, direction: 'NORTH' };
  await assert.rejects(
    () => service.processEvent(changedPayload, { now }),
    (error) => error.code === 'EVENT_ID_PAYLOAD_CONFLICT',
  );
  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 1);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 1);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 1);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 0);

  await service.processEvent(telemetry({
    eventId: 'EVT-10003',
    vehicleId: 'VEH-1002',
    sequenceNo: 1,
    timestamp: '2026-12-08T10:29:15.000Z',
  }), { now });
  const cleared = await service.processEvent(telemetry({
    eventId: 'EVT-10002',
    sequenceNo: 13,
    timestamp: '2026-12-08T10:29:30.000Z',
    eventType: 'VEHICLE_CLEARED',
  }), { now });
  assert.equal(cleared.outcome, 'ACCEPTED');
  assert.equal(cleared.schedulerDecision.outcome, 'ACCEPTED');
  assert.equal(cleared.schedulerDecision.selectedDirection, 'EAST');
  assert.equal(cleared.schedulerDecision.candidates.length, 1);
  const finalJunction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(finalJunction, 'EAST').count, 1);
});

test('disabled and unknown directions are durably rejected without creating vehicles', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({ disabledDirections: ['EAST'] });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  const disabled = await service.processEvent(telemetry(), { now });
  assert.equal(disabled.outcome, 'REJECTED');
  assert.match(disabled.rejectionReason, /disabled/i);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: 'VEH-1001' }), 0);
  assert.equal(await AuditLog.countDocuments({ correlationId: 'EVT-10001' }), 1);

  const unknown = await service.processEvent(telemetry({
    eventId: 'EVT-10002',
    sequenceNo: 13,
    direction: 'UNCONFIGURED',
  }), { now });
  assert.equal(unknown.outcome, 'REJECTED');
  assert.match(unknown.rejectionReason, /unknown direction/i);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: 'VEH-1001' }), 0);
});

test('future timestamps are rejected; event occurrence and processing times remain distinct', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup();
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:00.000Z');
  await assert.rejects(
    () => service.processEvent(telemetry({
      timestamp: '2026-12-08T10:30:00.001Z',
    }), { now }),
    (error) => error.code === 'FUTURE_EVENT_TIMESTAMP',
  );
  assert.equal(await TrafficEvent.countDocuments(), 0);
});

test('reactivation snapshots the current configured priority for scheduler scoring', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
    vehicleTypePriority: 20,
  });
  const type = await VehicleType.findOne({ key: 'FORKLIFT' });
  type.priority = 90;
  await type.save();
  const truckType = await VehicleType.create({
    key: 'TRUCK',
    displayName: 'Truck',
    priority: 30,
    preemptionLevel: 0,
    enabled: true,
  });
  const junction = await Junction.findOne({ code: 'JUNCTION-A' });
  const activeVehicleId = new mongoose.Types.ObjectId();
  await Vehicle.create({
    _id: activeVehicleId,
    externalVehicleId: 'VEH-ACTIVE',
    vehicleTypeKey: 'TRUCK',
    vehicleTypeRef: truckType._id,
    prioritySnapshot: 30,
    prioritySnapshotAt: new Date('2026-12-08T10:00:00.000Z'),
    lastProcessedSequenceNo: 4,
    priority: 30,
    active: true,
    currentJunctionId: junction._id,
    currentDirection: 'NORTH',
    arrivedAt: new Date('2026-12-08T10:00:00.000Z'),
  });
  junction.queues.set('NORTH', {
    count: 1,
    activeVehicleIds: [activeVehicleId],
    waitStartedAt: new Date('2026-12-08T10:00:00.000Z'),
  });
  await junction.save();
  await Vehicle.create({
    externalVehicleId: 'VEH-1001',
    vehicleTypeKey: 'FORKLIFT',
    vehicleTypeRef: type._id,
    prioritySnapshot: 20,
    prioritySnapshotAt: new Date('2026-12-08T10:00:00.000Z'),
    lastProcessedSequenceNo: 11,
    priority: 20,
    active: false,
    currentJunctionId: null,
    currentDirection: null,
  });

  const now = new Date('2026-12-08T10:30:00.000Z');
  const accepted = await new TelemetryService().processEvent(telemetry({
    sequenceNo: 12,
    timestamp: now.toISOString(),
  }), { now });
  assert.equal(accepted.prioritySnapshot, 90);
  const candidate = accepted.schedulerDecision.candidates.find((item) => item.direction === 'EAST');
  assert.ok(candidate, JSON.stringify(accepted.schedulerDecision));
  assert.equal(candidate.highestVehiclePriority, 90);
  assert.equal(candidate.score, 183);
  const existingCandidate = accepted.schedulerDecision.candidates.find((item) =>
    item.direction === 'NORTH');
  assert.equal(existingCandidate.highestVehiclePriority, 30);

  const vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  assert.equal(vehicle.prioritySnapshot, 90);
  assert.equal(vehicle.prioritySnapshotAt.getTime(), now.getTime());
  const event = await TrafficEvent.findOne({ eventId: 'EVT-10001' }).lean();
  assert.equal(event.prioritySnapshot, 90);
});

test('same-event concurrent submissions commit one event and return its stored result', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
  });
  const service = new TelemetryService();
  const payload = telemetry();
  const now = new Date('2026-12-08T10:30:01.000Z');
  const results = await Promise.all(
    Array.from({ length: 4 }, () => service.processEvent(payload, { now })),
  );
  results.forEach((result) => assert.deepEqual(result, results[0]));
  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id }), 1);
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 1);
  assert.equal(queueFor(await Junction.findOne({ code: 'JUNCTION-A' }).lean(), 'EAST').count, 1);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 1);
  assert.equal(await OutboxCommand.countDocuments({ correlationId: payload.event_id }), 0);
  assert.equal((await Vehicle.findOne({ externalVehicleId: payload.vehicle_id }).lean())
    .lastProcessedSequenceNo, 12);
});

test('competing sequences and same-junction arrivals preserve queue and cursor state', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
  });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  await service.processEvent(telemetry(), { now });

  await Promise.all([
    service.processEvent(telemetry({ eventId: 'EVT-LOW', sequenceNo: 13 }), { now }),
    service.processEvent(telemetry({ eventId: 'EVT-HIGH', sequenceNo: 14 }), { now }),
  ]);
  let vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  assert.equal(vehicle.lastProcessedSequenceNo, 14);
  assert.equal(queueFor(await Junction.findOne({ code: 'JUNCTION-A' }).lean(), 'EAST').count, 1);
  const equalSequence = await service.processEvent(
    telemetry({ eventId: 'EVT-EQUAL', sequenceNo: 14 }),
    { now },
  );
  assert.equal(equalSequence.outcome, 'REJECTED');
  vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  assert.equal(vehicle.lastProcessedSequenceNo, 14);

  const concurrentArrivals = Array.from({ length: 4 }, (_, index) =>
    service.processEvent(telemetry({
      eventId: `EVT-CONCURRENT-${index}`,
      vehicleId: `VEH-CONCURRENT-${index}`,
      sequenceNo: 1,
    }), { now }));
  const results = await Promise.all(concurrentArrivals);
  assert.ok(results.every((result) => result.outcome === 'ACCEPTED'));
  const junction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(queueFor(junction, 'EAST').count, 5);
  assert.equal(await Vehicle.countDocuments({ active: true }), 5);
});

test('competing first sequences create one vehicle and preserve the highest cursor', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
  });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  const results = await Promise.all([
    service.processEvent(telemetry({ eventId: 'EVT-FIRST-1', sequenceNo: 1 }), { now }),
    service.processEvent(telemetry({ eventId: 'EVT-FIRST-2', sequenceNo: 2 }), { now }),
  ]);
  assert.ok(results.every((result) => ['ACCEPTED', 'REJECTED'].includes(result.outcome)));
  const vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  const junction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: 'VEH-1001' }), 1);
  assert.equal(vehicle.lastProcessedSequenceNo, 2);
  assert.equal(queueFor(junction, 'EAST').count, 1);
});

test('concurrent arrival and clearance leave the highest sequence and queue consistent', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
  });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  await service.processEvent(telemetry(), { now });

  const [arrivalResult, clearanceResult] = await Promise.all([
    service.processEvent(telemetry({
      eventId: 'EVT-ARRIVE-13',
      sequenceNo: 13,
    }), { now }),
    service.processEvent(telemetry({
      eventId: 'EVT-CLEAR-14',
      sequenceNo: 14,
      eventType: 'VEHICLE_CLEARED',
    }), { now }),
  ]);
  assert.ok(['ACCEPTED', 'REJECTED'].includes(arrivalResult.outcome));
  assert.ok(['ACCEPTED', 'REJECTED'].includes(clearanceResult.outcome));
  const vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  const junction = await Junction.findOne({ code: 'JUNCTION-A' }).lean();
  assert.equal(vehicle.lastProcessedSequenceNo, 14);
  assert.equal(vehicle.active, false);
  assert.equal(queueFor(junction, 'EAST').count, 0);
  assert.equal(queueFor(junction, 'EAST').activeVehicleIds.length, 0);
});

test('vehicle sequence cursor remains global across junctions', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup({
    directions: [
      { key: 'NORTH', axis: 'AXIS_A' },
      { key: 'EAST', axis: 'AXIS_A' },
    ],
    secondJunction: true,
  });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  await service.processEvent(telemetry(), { now });
  await service.processEvent(telemetry({
    eventId: 'EVT-CLEAR-A',
    sequenceNo: 13,
    eventType: 'VEHICLE_CLEARED',
  }), { now });
  const moved = await service.processEvent(telemetry({
    eventId: 'EVT-ARRIVE-B',
    sequenceNo: 14,
    junctionId: 'JUNCTION-B',
  }), { now });
  assert.equal(moved.outcome, 'ACCEPTED');
  const stale = await service.processEvent(telemetry({
    eventId: 'EVT-STALE-B',
    sequenceNo: 13,
    junctionId: 'JUNCTION-B',
  }), { now });
  assert.equal(stale.outcome, 'REJECTED');
  const vehicle = await Vehicle.findOne({ externalVehicleId: 'VEH-1001' }).lean();
  assert.equal(vehicle.lastProcessedSequenceNo, 14);
  assert.equal(String(vehicle.currentJunctionId),
    String((await Junction.findOne({ code: 'JUNCTION-B' }).lean())._id));
});

test('first-time rejected clearance creates an event and audit but no vehicle', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup();
  const payload = telemetry({
    eventType: 'VEHICLE_CLEARED',
    sequenceNo: 1,
  });
  const service = new TelemetryService();
  const now = new Date('2026-12-08T10:30:01.000Z');
  const result = await service.processEvent(payload, { now });
  assert.equal(result.outcome, 'REJECTED');
  assert.equal(await Vehicle.countDocuments({ externalVehicleId: payload.vehicle_id }), 0);
  assert.equal(await TrafficEvent.countDocuments({ eventId: payload.event_id, status: 'REJECTED' }), 1);
  assert.equal(await AuditLog.countDocuments({ correlationId: payload.event_id }), 1);
  assert.deepEqual(await service.processEvent(payload, { now }), result);
});

test('incomplete event records remain unresolved instead of replaying as success', async (t) => {
  if (!requireReplicaSet(t)) return;
  await setup();
  const junction = await Junction.findOne({ code: 'JUNCTION-A' });
  const payload = telemetry();
  const requestPayload = {
    event_id: payload.event_id,
    vehicle_id: payload.vehicle_id,
    vehicle_type: payload.vehicle_type,
    sequence_no: payload.sequence_no,
    timestamp: new Date(payload.timestamp).toISOString(),
    junctionId: payload.junctionId,
    direction: payload.direction,
    eventType: payload.eventType,
  };
  await TrafficEvent.create({
    eventId: payload.event_id,
    requestPayload,
    junctionId: junction._id,
    externalVehicleId: payload.vehicle_id,
    vehicleType: payload.vehicle_type,
    eventType: payload.eventType,
    direction: payload.direction,
    sequenceNo: payload.sequence_no,
    eventTimestamp: new Date(payload.timestamp),
    status: 'PENDING',
  });
  await assert.rejects(
    () => new TelemetryService().processEvent(payload),
    (error) => error.code === 'EVENT_PROCESSING_UNRESOLVED',
  );
});
