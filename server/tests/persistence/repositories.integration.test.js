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
import JunctionCommandWorkflow from '../../src/application/JunctionCommandWorkflow.js';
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

async function createOutboxForTest(repository, data) {
  const { order, ...authoritativeData } = data;
  return runTransaction((session) =>
    repository.createWithNextOrder(authoritativeData, session));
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

  const command = await createOutboxForTest(outboxRepo, {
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

  await assert.rejects(() => createOutboxForTest(outboxRepo, {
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
  const firstOrder = await runTransaction((session) =>
    outboxRepo.allocateNextOrder(junction._id, session));
  const secondOrder = await runTransaction((session) =>
    outboxRepo.allocateNextOrder(junction._id, session));
  assert.equal(firstOrder, 1);
  assert.equal(secondOrder, 2);

  await createOutboxForTest(outboxRepo, {
    commandId: 'cmd-first',
    dispatchIdempotencyKey: 'cmd-first',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: firstOrder,
    correlationId: 'corr-first',
  });
  await createOutboxForTest(outboxRepo, {
    commandId: 'cmd-second',
    dispatchIdempotencyKey: 'cmd-second',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'RED'], ['EAST', 'YELLOW']]),
    order: secondOrder,
    correlationId: 'corr-second',
  });

  const now = new Date();
  const requestedLater = await outboxRepo.claimWithLease(
    'cmd-second',
    'worker-later',
    new Date(now.getTime() + 30000),
    now,
  );
  assert.equal(requestedLater, null);
  assert.equal((await outboxRepo.findByCommandId('cmd-first')).status, 'PENDING');
  assert.equal((await outboxRepo.findByCommandId('cmd-second')).status, 'PENDING');

  const firstClaims = await Promise.all([
    outboxRepo.claimWithLease('cmd-first', 'worker-first', new Date(now.getTime() + 30000), now),
    outboxRepo.claimWithLease('cmd-first', 'worker-second', new Date(now.getTime() + 30000), now),
  ]);
  assert.equal(firstClaims.filter(Boolean).length, 1);
  assert.equal(firstClaims.find(Boolean).commandId, 'cmd-first');
  assert.equal(firstClaims.find(Boolean).status, 'PROCESSING');
  const owner = firstClaims.find(Boolean).workerId;

  await outboxRepo.releaseLease(
    'cmd-first',
    owner,
    null,
    new Date(now.getTime() + 1),
    null,
    true,
  );
  const leased = await outboxRepo.claimNext(
    junction._id,
    'worker-a',
    new Date(now.getTime() + 30000),
    new Date(now.getTime() + 2),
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

test('competing workers cannot bypass or double-claim earliest unresolved command', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-CONCURRENT'));
  const outboxRepo = new OutboxRepository();
  await createOutboxForTest(outboxRepo, {
    commandId: 'cmd-concurrent-1',
    dispatchIdempotencyKey: 'cmd-concurrent-1',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: 1,
    correlationId: 'corr-concurrent-1',
  });
  await createOutboxForTest(outboxRepo, {
    commandId: 'cmd-concurrent-2',
    dispatchIdempotencyKey: 'cmd-concurrent-2',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'RED'], ['EAST', 'YELLOW']]),
    order: 2,
    correlationId: 'corr-concurrent-2',
  });

  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 30000);
  const claims = await Promise.all([
    outboxRepo.claimNext(junction._id, 'worker-a', leaseExpiresAt, now),
    outboxRepo.claimNext(junction._id, 'worker-b', leaseExpiresAt, now),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(claims.filter(Boolean)[0].commandId, 'cmd-concurrent-1');
  assert.equal(await outboxRepo.claimWithLease(
    'cmd-concurrent-2',
    'worker-c',
    leaseExpiresAt,
    now,
  ), null);
});

test('expired processing lease becomes terminal uncertain reconciliation and stale workers are rejected', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-UNCERTAIN'));
  const outboxRepo = new OutboxRepository();
  const now = new Date();
  await createOutboxForTest(outboxRepo, {
    commandId: 'cmd-uncertain',
    dispatchIdempotencyKey: 'cmd-uncertain',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: 1,
    correlationId: 'corr-uncertain',
  });
  const claimed = await outboxRepo.claimNext(
    junction._id,
    'worker-a',
    new Date(now.getTime() + 100),
    now,
  );
  assert.equal(claimed.status, 'PROCESSING');
  const later = new Date(now.getTime() + 101);
  assert.equal(await outboxRepo.renewLease(
    'cmd-uncertain',
    'worker-a',
    new Date(later.getTime() + 1000),
    later,
  ), null);
  assert.equal(await outboxRepo.releaseLease(
    'cmd-uncertain',
    'worker-a',
    new Date(later.getTime() + 1000),
    later,
    null,
    true,
  ), null);
  const recovered = await outboxRepo.recoverExpiredLeases(later);
  assert.equal(recovered.modifiedCount, 1);
  const uncertain = await outboxRepo.findByCommandId('cmd-uncertain');
  assert.equal(uncertain.status, 'FAILED');
  assert.equal(uncertain.terminalOutcome, 'STALE');
  assert.equal(uncertain.nextAttemptAt, null);
  assert.equal(uncertain.workerId, null);

  assert.equal(await outboxRepo.scheduleRetry(
    'cmd-uncertain',
    'worker-a',
    new Date(later.getTime() + 1000),
    'retry attempt',
    later,
  ), null);
  assert.equal(await outboxRepo.renewLease(
    'cmd-uncertain',
    'worker-a',
    new Date(later.getTime() + 1000),
    later,
  ), null);
  assert.throws(() => outboxRepo.renewLease(
    'cmd-uncertain',
    'worker-a',
    'not-a-date',
    later,
  ), /valid Date/);
  await assert.rejects(() => outboxRepo.scheduleRetry(
    'cmd-uncertain',
    'worker-a',
    'not-a-date',
    'invalid retry',
    later,
  ), /future retry time/);
  await assert.rejects(() => outboxRepo.releaseLease(
    'cmd-uncertain',
    'worker-a',
    new Date(later.getTime() + 1000),
    'invalid-now',
    null,
    true,
  ), /valid Date/);
  await assert.rejects(() => outboxRepo.recoverExpiredLeases('not-a-date'), /valid Date/);
});

test('findEligiblePending exposes only the earliest unresolved command', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  const statuses = [
    { status: 'FAILED', terminalOutcome: 'NACK' },
    {
      status: 'PROCESSING',
      workerId: 'worker',
      claimedAt: new Date('2026-12-08T00:00:00.000Z'),
      leaseExpiresAt: new Date('2026-12-08T00:00:30.000Z'),
    },
    {
      status: 'DISPATCHED',
      dispatchedAt: new Date('2026-12-08T00:00:00.000Z'),
      ackDeadline: new Date('2026-12-08T00:00:30.000Z'),
    },
  ];
  for (const [index, first] of statuses.entries()) {
    await mongoose.connection.dropDatabase();
    const junction = await Junction.create(junctionData(`J-BLOCK-${index}`));
    const repository = new OutboxRepository();
    await createOutboxForTest(repository, {
      commandId: `cmd-blocker-${index}`,
      dispatchIdempotencyKey: `cmd-blocker-${index}`,
      junctionId: junction._id,
      desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
      order: 1,
      correlationId: `corr-blocker-${index}`,
      ...first,
    });
    await createOutboxForTest(repository, {
      commandId: `cmd-eligible-${index}`,
      dispatchIdempotencyKey: `cmd-eligible-${index}`,
      junctionId: junction._id,
      desiredState: new Map([['NORTH', 'RED'], ['EAST', 'YELLOW']]),
      order: 2,
      correlationId: `corr-eligible-${index}`,
    });
    assert.deepEqual(await repository.findEligiblePending(junction._id, new Date()), []);
  }
});

test('dispatch failures distinguish confirmed non-dispatch from uncertain execution', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-DISPATCH-FAIL'));
  const repository = new OutboxRepository();
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 30000);
  for (const [commandId, order] of [['cmd-not-sent', 1], ['cmd-uncertain-send', 2]]) {
    await createOutboxForTest(repository, {
      commandId,
      dispatchIdempotencyKey: commandId,
      junctionId: junction._id,
      desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
      order,
      correlationId: `corr-${commandId}`,
    });
  }
  await repository.claimNext(junction._id, 'worker-a', leaseExpiresAt, now);
  const notSent = await repository.updateDispatchStatus('cmd-not-sent', 'worker-a', {
    failure: { classification: 'NOT_DISPATCHED', error: 'local validation rejected before send' },
    dispatchedAt: now,
    now,
    retryAt: new Date(now.getTime() + 1000),
  });
  assert.equal(notSent.status, 'PENDING');
  assert.equal(notSent.failureEvidence.classification, 'NOT_DISPATCHED');
  assert.equal(notSent.dispatchedAt, null);

  const retryTime = new Date(now.getTime() + 1001);
  await repository.claimNext(junction._id, 'worker-b', new Date(now.getTime() + 30000), retryTime);
  const uncertain = await repository.updateDispatchStatus('cmd-not-sent', 'worker-b', {
    failure: { classification: 'UNCERTAIN', error: 'connection dropped after send began' },
    dispatchedAt: retryTime,
    now: retryTime,
  });
  assert.equal(uncertain.status, 'FAILED');
  assert.equal(uncertain.terminalOutcome, 'STALE');
  assert.equal(uncertain.failureEvidence.classification, 'UNCERTAIN');
  assert.equal(uncertain.dispatchedAt, null);
  assert.equal(await repository.claimNext(
    junction._id,
    'worker-c',
    new Date(retryTime.getTime() + 30000),
    retryTime,
  ), null);
});

test('order allocation and Outbox creation commit or roll back together', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-ORDER-TX'));
  const repository = new OutboxRepository();
  await assert.rejects(() => repository.createWithNextOrder({
    commandId: 'cmd-no-transaction',
    dispatchIdempotencyKey: 'cmd-no-transaction',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    correlationId: 'corr-no-transaction',
  }), /active MongoDB transaction/);
  const makeCommand = (commandId) => ({
    commandId,
    dispatchIdempotencyKey: commandId,
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    correlationId: `corr-${commandId}`,
  });
  await runTransaction(async (session) => {
    await repository.createWithNextOrder(makeCommand('cmd-atomic-1'), session);
  });
  assert.equal((await repository.findByCommandId('cmd-atomic-1')).order, 1);
  await assert.rejects(() => runTransaction(async (session) => {
    await repository.createWithNextOrder(makeCommand('cmd-rollback'), session);
    throw new Error('forced transaction rollback');
  }));
  assert.equal(await repository.findByCommandId('cmd-rollback'), null);
  await assert.rejects(() => runTransaction(async (session) => {
    await repository.createWithNextOrder({
      commandId: 'cmd-invalid-create',
      dispatchIdempotencyKey: 'cmd-invalid-create',
      junctionId: junction._id,
      desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
      correlationId: '',
    }, session);
  }));
  assert.equal(await repository.findByCommandId('cmd-invalid-create'), null);
  const afterRollback = await Junction.findById(junction._id).lean();
  assert.equal(afterRollback.outboxSequence, 1);

  const concurrentOrders = await Promise.all(
    Array.from({ length: 8 }, () => runTransaction((session) =>
      repository.allocateNextOrder(junction._id, session))),
  );
  assert.deepEqual([...concurrentOrders].sort((a, b) => a - b), [2, 3, 4, 5, 6, 7, 8, 9]);
});

test('application workflow commits Junction, Outbox, sequence, and audit together', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-WORKFLOW'));
  const workflow = new JunctionCommandWorkflow();
  const result = await workflow.createCommandAndUpdateJunction({
    junctionId: junction._id,
    expectedVersion: junction.version,
    junctionSet: { desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]) },
    command: {
      commandId: 'cmd-workflow',
      dispatchIdempotencyKey: 'cmd-workflow',
      junctionId: junction._id,
      desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
      transitionId: 'T-WORKFLOW',
      stage: 'YELLOW',
      targetAxis: 'NORTH_SOUTH',
      correlationId: 'corr-workflow',
    },
    audit: {
      junctionId: junction._id,
      eventType: 'TRANSITION_COMMAND',
      mode: 'AUTOMATIC',
      actorType: 'SYSTEM',
      correlationId: 'corr-workflow',
      idempotencyKey: 'audit-workflow',
      outcome: 'ACCEPTED',
    },
  });
  assert.equal(result.outbox.order, 1);
  assert.equal(result.junction.version, 1);
  assert.equal((await Junction.findById(junction._id).lean()).outboxSequence, 1);
  assert.throws(() => new OutboxRepository().create({
    commandId: 'cmd-direct',
    dispatchIdempotencyKey: 'cmd-direct',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    correlationId: 'corr-direct',
  }), /authoritative active-transaction workflow|caller-supplied order/);
});

test('ACK application workflow updates Outbox and Junction atomically and is idempotent', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create({
    ...junctionData('J-ACK-WORKFLOW'),
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    activeTransition: {
      transitionId: 'T-ACK-WORKFLOW',
      stage: 'YELLOW',
      targetAxis: 'EAST_WEST',
      stageCommandId: 'cmd-ack-workflow',
      stageAcknowledgedAt: null,
      stageAcknowledgedActualState: null,
      minimumHoldDurationMs: 5000,
      stageDeadline: null,
    },
    pendingControllerCommand: {
      commandId: 'cmd-ack-workflow',
      outboxId: new mongoose.Types.ObjectId(),
      status: 'DISPATCHED',
      desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
      transitionId: 'T-ACK-WORKFLOW',
      stage: 'YELLOW',
      order: 1,
      ackDeadline: new Date('2026-12-08T00:00:05.000Z'),
    },
  });
  const repository = new OutboxRepository();
  await createOutboxForTest(repository, {
    commandId: 'cmd-ack-workflow',
    dispatchIdempotencyKey: 'cmd-ack-workflow',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    transitionId: 'T-ACK-WORKFLOW',
    stage: 'YELLOW',
    targetAxis: 'EAST_WEST',
    correlationId: 'corr-ack-workflow',
    status: 'DISPATCHED',
    dispatchedAt: new Date('2026-12-08T00:00:01.000Z'),
    ackDeadline: new Date('2026-12-08T00:00:05.000Z'),
  });
  const workflow = new JunctionCommandWorkflow();
  const ack = {
    commandId: 'cmd-ack-workflow',
    junctionId: junction._id.toString(),
    transitionId: 'T-ACK-WORKFLOW',
    stage: 'YELLOW',
    outcome: 'ACK',
    actualState: { NORTH: 'YELLOW', EAST: 'RED' },
    timestamp: new Date('2026-12-08T00:00:02.000Z'),
  };
  const result = await workflow.processAck({
    commandId: 'cmd-ack-workflow',
    acknowledgement: ack,
    now: new Date('2026-12-08T00:00:03.000Z'),
  });
  assert.equal(result.outbox.status, 'ACKNOWLEDGED');
  const actualState = result.junction.actualState instanceof Map
    ? Object.fromEntries(result.junction.actualState)
    : result.junction.actualState;
  assert.equal(actualState.NORTH, 'YELLOW');
  const duplicate = await workflow.processAck({
    commandId: 'cmd-ack-workflow',
    acknowledgement: ack,
    now: new Date('2026-12-08T00:00:03.000Z'),
  });
  assert.equal(duplicate.duplicate, true);
});

test('recordAck validates identity, direction configuration, timing, safety, and idempotency', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-ACK'));
  const repository = new OutboxRepository();
  const now = new Date('2026-12-08T00:00:05.000Z');
  const dispatchedAt = new Date('2026-12-08T00:00:01.000Z');
  const ackDeadline = new Date('2026-12-08T00:00:04.000Z');
  await createOutboxForTest(repository, {
    commandId: 'cmd-ack',
    dispatchIdempotencyKey: 'cmd-ack',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    transitionId: 'T-ACK',
    stage: 'YELLOW',
    order: 1,
    correlationId: 'corr-ack',
    status: 'DISPATCHED',
    dispatchedAt,
    ackDeadline,
  });
  const ack = {
    commandId: 'cmd-ack',
    junctionId: junction._id.toString(),
    transitionId: 'T-ACK',
    stage: 'YELLOW',
    outcome: 'ACK',
    actualState: { NORTH: 'YELLOW', EAST: 'RED' },
    timestamp: new Date('2026-12-08T00:00:02.000Z'),
  };
  const acknowledged = await repository.recordAck('cmd-ack', ack, now);
  assert.equal(acknowledged.status, 'ACKNOWLEDGED');
  assert.equal((await repository.recordAck('cmd-ack', ack, now)).status, 'ACKNOWLEDGED');
  await assert.rejects(() => OutboxCommand.updateOne(
    { commandId: 'cmd-ack', status: 'ACKNOWLEDGED' },
    { $set: { acknowledgedAt: new Date('2026-12-08T00:00:03.000Z') } },
  ), /terminal and immutable/);
  await assert.rejects(() => repository.recordAck('cmd-ack', {
    ...ack,
    timestamp: new Date('2026-12-08T00:00:03.000Z'),
  }, now), /Contradictory duplicate ACK/);

  await createOutboxForTest(repository, {
    commandId: 'cmd-bad-ack',
    dispatchIdempotencyKey: 'cmd-bad-ack',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    transitionId: 'T-BAD',
    stage: 'YELLOW',
    order: 2,
    correlationId: 'corr-bad-ack',
    status: 'DISPATCHED',
    dispatchedAt,
    ackDeadline,
  });
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    actualState: { NORTH: 'GREEN', EAST: 'GREEN' },
  }, now), /conflicting GREEN axes/);
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    actualState: { NORTH: 'YELLOW', EAST: 'RED', UNKNOWN: 'RED' },
  }, now), /exactly match/);
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    timestamp: new Date('2026-12-08T00:00:00.000Z'),
  }, now), /precedes dispatch/);
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    timestamp: new Date('2026-12-08T00:00:04.001Z'),
  }, now), /after deadline/);
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    actualState: null,
  }, now), /actualState/);
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    actualState: { NORTH: 'INVALID', EAST: 'RED' },
  }, now), /invalid value/);
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    timestamp: new Date('2026-12-08T00:00:06.000Z'),
  }, now), /future/);

  const noDirectionsRepo = new OutboxRepository(OutboxCommand, {
    findById: () => ({ lean: async () => ({ directions: [] }) }),
  });
  await assert.rejects(() => noDirectionsRepo.recordAck('cmd-bad-ack', {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
  }, now), /directions are required/);

  const nackAck = {
    ...ack,
    commandId: 'cmd-bad-ack',
    transitionId: 'T-BAD',
    outcome: 'NACK',
    timestamp: new Date('2026-12-08T00:00:02.500Z'),
    controllerReference: 'controller-ref-1',
    diagnostic: 'controller rejected the requested stage',
    actualState: { NORTH: 'GREEN', EAST: 'RED' },
  };
  await assert.rejects(() => repository.recordAck('cmd-bad-ack', {
    ...nackAck,
    timestamp: new Date('2026-12-08T00:00:04.001Z'),
  }, now), /outside the dispatch acknowledgement window/);
  const nack = await repository.recordAck('cmd-bad-ack', nackAck, now);
  assert.equal(nack.status, 'FAILED');
  assert.equal(nack.terminalOutcome, 'NACK');
  assert.equal(nack.failureEvidence.dispatchReference, 'controller-ref-1');
  assert.deepEqual(nack.failureEvidence.reportedActualState, { NORTH: 'GREEN', EAST: 'RED' });
});

test('Outbox query updates reject terminal reopening and unsupported update patterns', async (t) => {
  if (!requireReplicaSet()) { t.skip(skipReason); return; }
  await mongoose.connection.dropDatabase();
  const junction = await Junction.create(junctionData('J-UPDATE-GUARD'));
  const repository = new OutboxRepository();
  await createOutboxForTest(repository, {
    commandId: 'cmd-terminal-update',
    dispatchIdempotencyKey: 'cmd-terminal-update',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: 1,
    correlationId: 'corr-terminal-update',
    status: 'FAILED',
    terminalOutcome: 'NACK',
    lastError: 'controller rejected',
  });
  await assert.rejects(() => OutboxCommand.updateOne(
    { commandId: 'cmd-terminal-update' },
    { $set: { status: 'PENDING', terminalOutcome: null, lastError: null } },
  ), /terminal and immutable/);
  await assert.rejects(() => OutboxCommand.updateOne(
    { commandId: 'cmd-terminal-update' },
    { $set: { 'desiredState.NORTH': 'GREEN' } },
  ), /Dotted/);
  await assert.rejects(() => OutboxCommand.updateMany(
    { junctionId: junction._id },
    { $set: { status: 'PENDING' } },
  ), /updateMany is not allowed/);
  const claimedAt = new Date();
  await createOutboxForTest(repository, {
    commandId: 'cmd-processing-update',
    dispatchIdempotencyKey: 'cmd-processing-update',
    junctionId: junction._id,
    desiredState: new Map([['NORTH', 'YELLOW'], ['EAST', 'RED']]),
    order: 2,
    correlationId: 'corr-processing-update',
    status: 'PROCESSING',
    workerId: 'worker-update',
    claimedAt,
    leaseExpiresAt: new Date(claimedAt.getTime() + 30000),
  });
  await assert.rejects(() => OutboxCommand.updateOne(
    { commandId: 'cmd-processing-update', status: 'PROCESSING' },
    {
      $set: {
        status: 'PENDING',
        workerId: null,
        claimedAt: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
      },
    },
  ), /confirmed non-dispatch evidence/);
  await assert.rejects(() => Junction.updateOne(
    { _id: junction._id },
    { $set: { 'desiredState.NORTH': 'RED' } },
  ), /Only the enabled flag/);
});

function codeFromJunction(junction) {
  return junction.code;
}
