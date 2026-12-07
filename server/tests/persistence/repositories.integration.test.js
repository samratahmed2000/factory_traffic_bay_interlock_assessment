import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import JunctionRepository from '../../src/persistence/repositories/JunctionRepository.js';
import VehicleRepository from '../../src/persistence/repositories/VehicleRepository.js';
import VehicleTypeRepository from '../../src/persistence/repositories/VehicleTypeRepository.js';
import TrafficEventRepository from '../../src/persistence/repositories/TrafficEventRepository.js';
import OutboxRepository from '../../src/persistence/repositories/OutboxRepository.js';
import AuditRepository from '../../src/persistence/repositories/AuditRepository.js';
import { runTransaction } from '../../src/persistence/transaction.js';
import Junction from '../../src/persistence/models/Junction.model.js';
import Vehicle from '../../src/persistence/models/Vehicle.model.js';
import VehicleType from '../../src/persistence/models/VehicleType.model.js';
import OutboxCommand from '../../src/persistence/models/OutboxCommand.model.js';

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

function requireReplicaSet() {
  if (skipReason) return false;
  return true;
}

function junctionData(code = 'J-1') {
  return {
    name: code,
    code,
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
    desiredState: new Map([['NORTH', 'GREEN'], ['EAST', 'RED']]),
    actualState: new Map([['NORTH', 'GREEN'], ['EAST', 'RED']]),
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
}

test('repository CRUD and MongoDB unique constraints work', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  await Promise.all(
    mongoose.modelNames().map((name) => mongoose.model(name).syncIndexes()),
  );

  const junctionRepo = new JunctionRepository();
  const vehicleRepo = new VehicleRepository();
  const typeRepo = new VehicleTypeRepository();
  const outboxRepo = new OutboxRepository();
  const auditRepo = new AuditRepository();

  const junction = await junctionRepo.create(junctionData());
  await assert.rejects(() => junctionRepo.create(junctionData()));

  const type = await typeRepo.create({
    key: 'TRUCK',
    displayName: 'Truck',
    priority: 70,
    preemptionLevel: 2,
  });
  await assert.rejects(() => typeRepo.create({
    key: 'TRUCK',
    displayName: 'Duplicate',
    priority: 70,
  }));

  const vehicle = await vehicleRepo.create({
    externalVehicleId: 'VEH-1',
    vehicleTypeKey: type.key,
    vehicleTypeRef: type._id,
    prioritySnapshot: 70,
    prioritySnapshotAt: new Date(),
    active: true,
    currentJunctionId: junction._id,
    currentDirection: 'NORTH',
  });
  await assert.rejects(() => vehicleRepo.create({
    externalVehicleId: 'VEH-1',
    vehicleTypeKey: 'TRUCK',
    prioritySnapshot: 70,
    prioritySnapshotAt: new Date(),
  }));

  const command = await outboxRepo.create({
    commandId: 'cmd-1',
    dispatchIdempotencyKey: 'cmd-1',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    transitionId: 'transition-1',
    stage: 'YELLOW',
    order: 1,
    correlationId: 'corr-1',
  });
  assert.equal(command.commandId, 'cmd-1');

  await assert.rejects(() => outboxRepo.create({
    commandId: 'cmd-1',
    dispatchIdempotencyKey: 'other-key',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: 2,
    correlationId: 'corr-2',
  }));

  await auditRepo.append({
    junctionId: junction._id,
    eventType: 'TEST',
    mode: 'AUTOMATIC',
    actorType: 'SYSTEM',
    correlationId: 'corr-1',
    idempotencyKey: 'audit-key',
    outcome: 'ACCEPTED',
  });
  await assert.rejects(() => auditRepo.append({
    junctionId: junction._id,
    eventType: 'TEST',
    mode: 'AUTOMATIC',
    actorType: 'SYSTEM',
    correlationId: 'corr-1',
    idempotencyKey: 'audit-key',
    outcome: 'ACCEPTED',
  }));

  assert.ok(await junctionRepo.findByCode(codeFromJunction(junction)));
  assert.ok(await vehicleRepo.findByExternalId('VEH-1'));
});

test('outbox claim is atomic and follows per-junction ordering', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-ORDER'));
  const outboxRepo = new OutboxRepository();

  await outboxRepo.create({
    commandId: 'cmd-first',
    dispatchIdempotencyKey: 'cmd-first',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: 1,
    correlationId: 'corr-first',
  });
  await outboxRepo.create({
    commandId: 'cmd-second',
    dispatchIdempotencyKey: 'cmd-second',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'RED'], ['EAST', 'YELLOW']]),
    order: 2,
    correlationId: 'corr-second',
  });

  const leased = await outboxRepo.claimNext(
    junction._id,
    'worker-a',
    new Date(Date.now() + 30000),
  );
  assert.equal(leased.commandId, 'cmd-first');
  assert.equal(leased.status, 'PROCESSING');

  const noSecondClaim = await outboxRepo.claimNext(
    junction._id,
    'worker-b',
    new Date(Date.now() + 30000),
  );
  assert.equal(noSecondClaim, null);
});

test('transactions commit and roll back atomically on replica set', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junctionRepo = new JunctionRepository();

  await runTransaction(async (session) => {
    await junctionRepo.create(junctionData('TX-COMMIT'), session);
  });
  assert.ok(await junctionRepo.findByCode('TX-COMMIT'));

  await assert.rejects(() => runTransaction(async (session) => {
    await junctionRepo.create(junctionData('TX-ROLLBACK'), session);
    throw new Error('forced rollback');
  }));
  assert.equal(await junctionRepo.findByCode('TX-ROLLBACK'), null);
});

test('session propagation is observable through repository methods', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await new VehicleTypeRepository().create({
        key: 'SESSION-TYPE',
        displayName: 'Session Type',
        priority: 10,
      }, session);
    });
  } finally {
    await session.endSession();
  }
  assert.ok(await VehicleType.findOne({ key: 'SESSION-TYPE' }));
});

function codeFromJunction(junction) {
  return junction.code;
}
