import OutboxCommand from '../models/OutboxCommand.model.js';
import Junction from '../models/Junction.model.js';
import { queryOptions } from './base.js';

const unresolvedStatuses = ['PENDING', 'PROCESSING', 'DISPATCHED', 'FAILED'];
const signalValues = new Set(['RED', 'YELLOW', 'GREEN']);

function assertDate(value, name) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${name} must be a valid Date`);
  }
}

function assertWorkerId(workerId) {
  if (typeof workerId !== 'string' || workerId.trim().length === 0) {
    throw new TypeError('workerId must be a non-empty string');
  }
}

function plainState(value, name) {
  if (value instanceof Map) return Object.fromEntries(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object or Map`);
  }
  return { ...value };
}

function validateAckState(actualState, desiredState, directions) {
  const actual = plainState(actualState, 'actualState');
  const desired = plainState(desiredState, 'desiredState');
  if (!Array.isArray(directions) || directions.length === 0) {
    throw new Error('Configured junction directions are required to validate ACK safety');
  }
  const keys = directions.map((direction) => direction?.key);
  if (keys.some((key) => typeof key !== 'string' || !key.trim()) ||
      new Set(keys).size !== keys.length ||
      directions.some((direction) => typeof direction?.axis !== 'string' ||
        !direction.axis.trim())) {
    throw new Error('Configured junction directions are invalid');
  }
  const actualKeys = Object.keys(actual).sort();
  const desiredKeys = Object.keys(desired).sort();
  const configuredKeys = [...keys].sort();
  if (actualKeys.length !== desiredKeys.length ||
      actualKeys.length !== configuredKeys.length ||
      actualKeys.some((key, index) =>
        key !== desiredKeys[index] || key !== configuredKeys[index])) {
    throw new Error('ACK actual-state keys must exactly match desired and configured directions');
  }
  const greenAxes = new Set();
  for (const key of actualKeys) {
    if (!signalValues.has(actual[key])) {
      throw new Error(`ACK actual state has an invalid value for ${key}`);
    }
    if (!signalValues.has(desired[key])) {
      throw new Error(`Persisted desired state has an invalid value for ${key}`);
    }
    if (actual[key] === 'GREEN') {
      const direction = directions.find((entry) => entry.key === key);
      if (typeof direction.axis !== 'string' || !direction.axis.trim()) {
        throw new Error(`Configured axis is missing for direction ${key}`);
      }
      greenAxes.add(direction.axis);
    }
  }
  if (greenAxes.size > 1) throw new Error('ACK actual state contains conflicting GREEN axes');
  for (const key of actualKeys) {
    if (actual[key] !== desired[key]) {
      throw new Error(`ACK actual state does not match desired state for ${key}`);
    }
  }
  return actual;
}

export class OutboxRepository {
  constructor(model = OutboxCommand, junctionModel = Junction, maxDeliveryAttempts = null) {
    this.model = model;
    this.junctionModel = junctionModel;
    const configured = maxDeliveryAttempts ??
      (process.env.MAX_DELIVERY_ATTEMPTS == null ? 3 : Number(process.env.MAX_DELIVERY_ATTEMPTS));
    if (!Number.isInteger(configured) || configured < 1) {
      throw new RangeError('MAX_DELIVERY_ATTEMPTS must be a positive integer');
    }
    this.maxDeliveryAttempts = configured;
  }

  create(data, session) {
    if (Object.prototype.hasOwnProperty.call(data ?? {}, 'order')) {
      throw new Error('Direct Outbox creation with caller-supplied order is prohibited');
    }
    if (!session?.inTransaction?.()) {
      throw new Error('Outbox creation requires the authoritative active-transaction workflow');
    }
    return this.createWithNextOrder(data, session);
  }

  async createWithNextOrder(data, session) {
    if (!session?.inTransaction?.()) {
      throw new Error('Outbox order allocation and command creation require an active MongoDB transaction');
    }
    if (!data || typeof data !== 'object' || !data.junctionId) {
      throw new TypeError('Outbox command data with junctionId is required');
    }
    if (Object.prototype.hasOwnProperty.call(data, 'order')) {
      throw new Error('createWithNextOrder rejects caller-supplied order');
    }
    const order = await this.allocateNextOrder(data.junctionId, session);
    return this.model.create([{ ...data, order }], queryOptions(session)).then((docs) => docs[0]);
  }

  async allocateNextOrder(junctionId, session) {
    if (!session?.inTransaction?.()) {
      throw new Error('Outbox sequence allocation requires an active MongoDB transaction');
    }
    const updated = await Junction.findOneAndUpdate(
      { _id: junctionId },
      { $inc: { outboxSequence: 1 } },
      { returnDocument: 'after', runValidators: true, timestamps: false, ...queryOptions(session) },
    ).lean();
    if (!updated) throw new Error(`Cannot allocate Outbox order for unknown junction ${junctionId}`);
    return updated.outboxSequence;
  }

  findByCommandId(commandId, session) {
    return this.model.findOne({ commandId }, null, queryOptions(session)).lean();
  }

  findById(id, session) {
    return this.model.findById(id, null, queryOptions(session)).lean();
  }

  async findEarliestUnresolved(junctionId, session) {
    return this.model
      .findOne({ junctionId, status: { $in: unresolvedStatuses } }, null, queryOptions(session))
      .sort({ order: 1 })
      .lean();
  }

  async findEligiblePending(junctionId, now = new Date(), session) {
    assertDate(now, 'now');
    const earliest = await this.findEarliestUnresolved(junctionId, session);
    if (!earliest || earliest.status !== 'PENDING' ||
        (earliest.nextAttemptAt && earliest.nextAttemptAt > now)) return [];
    return [earliest];
  }

  async claimNext(junctionId, workerId, leaseExpiresAt, now = new Date(), session) {
    assertWorkerId(workerId);
    assertDate(now, 'now');
    assertDate(leaseExpiresAt, 'leaseExpiresAt');
    if (leaseExpiresAt <= now) throw new RangeError('leaseExpiresAt must be later than now');
    const earliest = await this.findEarliestUnresolved(junctionId, session);
    if (!earliest || earliest.status !== 'PENDING') return null;
    if (earliest.nextAttemptAt && earliest.nextAttemptAt > now) return null;

    return this.model.findOneAndUpdate(
      {
        _id: earliest._id,
        junctionId,
        status: 'PENDING',
        dispatchedAt: null,
        'failureEvidence.classification': { $ne: 'UNCERTAIN' },
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
      },
      {
        $set: {
          status: 'PROCESSING',
          deliveryAttempts: (earliest.deliveryAttempts ?? 0) + 1,
          workerId,
          claimedAt: now,
          leaseExpiresAt,
          nextAttemptAt: null,
          updatedAt: now,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async claimWithLease(commandId, workerId, leaseExpiresAt, now = new Date(), session) {
    assertWorkerId(workerId);
    assertDate(now, 'now');
    assertDate(leaseExpiresAt, 'leaseExpiresAt');
    if (leaseExpiresAt <= now) throw new RangeError('leaseExpiresAt must be later than now');
    const command = await this.findByCommandId(commandId, session);
    if (!command) return null;
    const earliest = await this.findEarliestUnresolved(command.junctionId, session);
    if (!earliest || earliest._id.toString() !== command._id.toString() ||
        earliest.status !== 'PENDING' ||
        (earliest.nextAttemptAt && earliest.nextAttemptAt > now)) return null;
    return this.model.findOneAndUpdate(
      {
        _id: command._id,
        junctionId: command.junctionId,
        status: 'PENDING',
        dispatchedAt: null,
        'failureEvidence.classification': { $ne: 'UNCERTAIN' },
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
      },
      {
        $set: {
          status: 'PROCESSING',
          workerId,
          claimedAt: now,
          leaseExpiresAt,
          nextAttemptAt: null,
          updatedAt: now,
        },
        $inc: { deliveryAttempts: 1 },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  renewLease(commandId, workerId, leaseExpiresAt, now = new Date(), session) {
    assertWorkerId(workerId);
    assertDate(now, 'now');
    assertDate(leaseExpiresAt, 'leaseExpiresAt');
    if (leaseExpiresAt <= now) throw new RangeError('leaseExpiresAt must be later than now');
    return this.model.findOneAndUpdate(
      {
        commandId,
        status: 'PROCESSING',
        workerId,
        claimedAt: { $lte: now },
        dispatchedAt: null,
        'failureEvidence.classification': { $ne: 'UNCERTAIN' },
        leaseExpiresAt: { $gt: now },
      },
      { $set: { leaseExpiresAt, updatedAt: now } },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async releaseLease(commandId, workerId, nextAttemptAt = null, now = new Date(), session,
    confirmedNotDispatched = false) {
    assertWorkerId(workerId);
    assertDate(now, 'now');
    if (!confirmedNotDispatched) {
      throw new Error('A PROCESSING lease can be released only when non-dispatch is confirmed');
    }
    if (nextAttemptAt != null) {
      assertDate(nextAttemptAt, 'nextAttemptAt');
      if (nextAttemptAt < now) throw new RangeError('nextAttemptAt cannot precede now');
    }
    const existing = await this.findByCommandId(commandId, session);
    if (!existing) return null;
    const exhausted = (existing.deliveryAttempts ?? 0) >= this.maxDeliveryAttempts;
    const stateUpdate = exhausted
      ? {
          status: 'FAILED',
          terminalOutcome: 'TIMEOUT',
          nextAttemptAt: null,
          lastError: 'Delivery retry limit exhausted',
          failureEvidence: {
            classification: 'NOT_DISPATCHED',
            error: 'Delivery retry limit exhausted',
            occurredAt: now,
          },
        }
      : {
          status: 'PENDING',
          nextAttemptAt,
          lastError: 'Worker confirmed command was not dispatched',
          failureEvidence: {
            classification: 'NOT_DISPATCHED',
            error: 'Worker confirmed command was not dispatched',
            occurredAt: now,
          },
        };
    return this.model.findOneAndUpdate(
      {
        commandId,
        status: 'PROCESSING',
        workerId,
        dispatchedAt: null,
        'failureEvidence.classification': { $ne: 'UNCERTAIN' },
        leaseExpiresAt: { $gt: now },
      },
      {
        $set: {
          ...stateUpdate,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          updatedAt: now,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async updateDispatchStatus(commandId, workerId, {
    ackDeadline = null,
    failure = null,
    dispatchedAt = null,
    now = new Date(),
    retryAt = null,
    session = null,
  } = {}) {
    assertWorkerId(workerId);
    assertDate(now, 'now');
    if (dispatchedAt != null) {
      assertDate(dispatchedAt, 'dispatchedAt');
      if (dispatchedAt > now) throw new RangeError('dispatchedAt cannot be in the future');
    }
    const existing = await this.findByCommandId(commandId, session);
    if (!existing) return null;
    let update;
    if (failure) {
      if (!['NOT_DISPATCHED', 'UNCERTAIN'].includes(failure.classification)) {
        throw new Error('Dispatch failure classification must be NOT_DISPATCHED or UNCERTAIN');
      }
      if (typeof failure.error !== 'string' || failure.error.trim().length === 0) {
        throw new TypeError('Dispatch failure must preserve a non-empty error');
      }
      if (failure.classification === 'NOT_DISPATCHED') {
        assertDate(retryAt, 'retryAt');
        if (retryAt < now) throw new RangeError('retryAt cannot precede now');
        if ((existing.deliveryAttempts ?? 0) >= this.maxDeliveryAttempts) {
          update = {
            $set: {
              status: 'FAILED',
              terminalOutcome: 'TIMEOUT',
              nextAttemptAt: null,
              ackDeadline: null,
              lastError: `Delivery retry limit exhausted: ${failure.error}`,
              failureEvidence: {
                classification: 'NOT_DISPATCHED',
                error: `Delivery retry limit exhausted: ${failure.error}`,
                occurredAt: now,
              },
              workerId: null,
              claimedAt: null,
              leaseExpiresAt: null,
              updatedAt: now,
            },
          };
        } else {
          update = {
            $set: {
              status: 'PENDING',
              nextAttemptAt: retryAt,
              lastError: failure.error,
              failureEvidence: {
                classification: 'NOT_DISPATCHED',
                error: failure.error,
                occurredAt: now,
                dispatchAttemptStartedAt: dispatchedAt,
              },
              workerId: null,
              claimedAt: null,
              leaseExpiresAt: null,
              ackDeadline: null,
              updatedAt: now,
            },
          };
        }
      } else {
        update = {
          $set: {
            status: 'FAILED',
            terminalOutcome: 'STALE',
            nextAttemptAt: null,
            ackDeadline: null,
            lastError: failure.error,
            failureEvidence: {
              classification: 'UNCERTAIN',
              error: failure.error,
              occurredAt: now,
              dispatchAttemptStartedAt: dispatchedAt,
              dispatchReference: failure.dispatchReference ?? null,
              reportedActualState: failure.reportedActualState ?? null,
            },
            workerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            updatedAt: now,
          },
        };
      }
    } else {
      assertDate(dispatchedAt, 'dispatchedAt');
      assertDate(ackDeadline, 'ackDeadline');
      if (ackDeadline <= dispatchedAt) throw new RangeError('ackDeadline must follow dispatchedAt');
      update = {
        $set: {
          status: 'DISPATCHED',
          ackDeadline,
          nextAttemptAt: null,
          lastError: null,
          failureEvidence: null,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          dispatchedAt,
          updatedAt: now,
        },
      };
    }
    return this.model.findOneAndUpdate(
      {
        commandId,
        status: 'PROCESSING',
        workerId,
        claimedAt: { $lte: now },
        dispatchedAt: null,
        'failureEvidence.classification': { $ne: 'UNCERTAIN' },
        leaseExpiresAt: { $gt: now },
      },
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async recordAck(commandId, acknowledgement, now = new Date(), session = null) {
    assertDate(now, 'now');
    const command = await this.findByCommandId(commandId, session);
    if (!command) throw new Error(`Unknown Outbox command ${commandId}`);
    if (!acknowledgement || typeof acknowledgement !== 'object' ||
        Array.isArray(acknowledgement)) {
      throw new TypeError('Controller acknowledgement must be an object');
    }
    const ackTimestamp = acknowledgement.timestamp ?? acknowledgement.acknowledgedAt;
    assertDate(ackTimestamp, 'acknowledgement timestamp');
    if (ackTimestamp > now) throw new RangeError('ACK timestamp cannot be in the future');
    const junctionId = command.junctionId?.toString?.() ?? String(command.junctionId);
    if (acknowledgement.commandId !== command.commandId ||
        acknowledgement.junctionId?.toString?.() !== junctionId ||
        acknowledgement.transitionId !== command.transitionId ||
        acknowledgement.stage !== command.stage) {
      throw new Error('Controller ACK does not match command, junction, transition, and stage');
    }
    const junction = await this.junctionModel
      .findById(command.junctionId, null, queryOptions(session))
      .lean();
    if (!junction) throw new Error('Configured junction is required to validate controller ACK');

    if (acknowledgement.outcome !== 'ACK') {
      if (!['NACK', 'OFFLINE', 'TIMEOUT', 'STALE'].includes(acknowledgement.outcome)) {
        throw new Error('Unsupported controller ACK outcome');
      }
      if (command.status !== 'DISPATCHED' ||
          !(command.dispatchedAt instanceof Date) ||
          !(command.ackDeadline instanceof Date)) {
        throw new Error('Controller outcome requires an actively dispatched command');
      }
      if (ackTimestamp < command.dispatchedAt || ackTimestamp > command.ackDeadline) {
        throw new Error('Controller outcome timestamp is outside the dispatch acknowledgement window');
      }
      const error = typeof acknowledgement.diagnostic === 'string'
        ? acknowledgement.diagnostic
        : `Controller reported ${acknowledgement.outcome}`;
      const failure = await this.markTerminalFailure(
        commandId,
        acknowledgement.outcome,
        error,
        null,
        now,
        session,
        {
          timestamp: ackTimestamp,
          dispatchReference: acknowledgement.controllerReference ?? null,
          reportedActualState: acknowledgement.actualState ?? null,
        },
      );
      if (!failure) throw new Error(`Cannot record controller outcome for ${commandId}`);
      return failure;
    }

    const actual = validateAckState(
      acknowledgement.actualState,
      command.desiredState,
      junction.directions,
    );
    if (command.status === 'ACKNOWLEDGED') {
      const previousActual = plainState(command.acknowledgedActualState, 'acknowledgedActualState');
      const previousKeys = Object.keys(previousActual).sort();
      const actualKeys = Object.keys(actual).sort();
      const sameActual = previousKeys.length === actualKeys.length &&
        previousKeys.every((key, index) =>
          key === actualKeys[index] && previousActual[key] === actual[key]);
      if (sameActual && command.acknowledgedAt?.getTime?.() === ackTimestamp.getTime()) return command;
      throw new Error(`Contradictory duplicate ACK for command ${commandId}`);
    }
    if (command.status !== 'DISPATCHED') {
      throw new Error(`Cannot acknowledge Outbox command in status ${command.status}`);
    }
    if (!(command.dispatchedAt instanceof Date) || !(command.ackDeadline instanceof Date)) {
      throw new Error(`Command ${commandId} has incomplete dispatch evidence`);
    }
    if (ackTimestamp < command.dispatchedAt) {
      throw new Error(`ACK timestamp precedes dispatch for command ${commandId}`);
    }
    if (ackTimestamp > command.ackDeadline) {
      throw new Error(`ACK timestamp is after deadline for command ${commandId}`);
    }
    return this.model.findOneAndUpdate(
      {
        _id: command._id,
        commandId,
        status: 'DISPATCHED',
        dispatchedAt: { $lte: ackTimestamp },
        ackDeadline: { $gte: ackTimestamp },
      },
      {
        $set: {
          status: 'ACKNOWLEDGED',
          acknowledgedAt: ackTimestamp,
          acknowledgedActualState: actual,
          ackDeadline: null,
          nextAttemptAt: null,
          terminalOutcome: 'ACK',
          updatedAt: now,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async scheduleRetry(commandId, workerId, nextAttemptAt, error, now = new Date(), session = null,
    confirmedNotDispatched = false) {
    assertDate(now, 'now');
    if (!(nextAttemptAt instanceof Date) || Number.isNaN(nextAttemptAt.getTime()) ||
        nextAttemptAt < now) {
      throw new Error('Retry scheduling requires a valid future retry time');
    }
    if (typeof error !== 'string' || error.trim().length === 0) {
      throw new TypeError('Retry scheduling requires a failure reason');
    }
    if (workerId != null) assertWorkerId(workerId);
    const existing = await this.findByCommandId(commandId, session);
    if (!existing || ['ACKNOWLEDGED', 'FAILED'].includes(existing.status)) return null;
    if ((existing.deliveryAttempts ?? 0) >= this.maxDeliveryAttempts) {
      return this.model.findOneAndUpdate(
        { commandId, status: { $in: ['PENDING', 'PROCESSING'] } },
        {
          $set: {
            status: 'FAILED',
            terminalOutcome: 'TIMEOUT',
            nextAttemptAt: null,
            ackDeadline: null,
            lastError: `Delivery retry limit exhausted: ${error}`,
            failureEvidence: {
              classification: 'NOT_DISPATCHED',
              error: `Delivery retry limit exhausted: ${error}`,
              occurredAt: now,
            },
            workerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            updatedAt: now,
          },
        },
        { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
      ).lean();
    }
    return this.model.findOneAndUpdate(
      {
        commandId,
        $or: [
          {
            status: 'PENDING',
            dispatchedAt: null,
            'failureEvidence.classification': { $ne: 'UNCERTAIN' },
          },
          ...(confirmedNotDispatched
            ? [{
                status: 'PROCESSING',
                workerId,
                claimedAt: { $lte: now },
                dispatchedAt: null,
                'failureEvidence.classification': { $ne: 'UNCERTAIN' },
                leaseExpiresAt: { $gt: now },
              }]
            : []),
        ],
      },
      {
        $set: {
          status: 'PENDING',
          nextAttemptAt,
          lastError: error ?? null,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          ackDeadline: null,
          failureEvidence: {
            classification: 'NOT_DISPATCHED',
            error,
            occurredAt: now,
          },
          updatedAt: now,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  markTerminalFailure(commandId, terminalOutcome, error, workerId = null, now = new Date(),
    session = null, evidence = {}) {
    assertDate(now, 'now');
    if (!['NACK', 'OFFLINE', 'TIMEOUT', 'STALE'].includes(terminalOutcome)) {
      throw new Error(`Unsupported terminal outbox outcome: ${terminalOutcome}`);
    }
    if (typeof error !== 'string' || error.trim().length === 0) {
      throw new TypeError('Terminal failure requires an evidence reason');
    }
    if (workerId != null) assertWorkerId(workerId);
    const processingFilter = terminalOutcome === 'STALE'
      ? { status: 'PROCESSING', workerId, leaseExpiresAt: { $lte: now } }
      : { status: 'PROCESSING', workerId, leaseExpiresAt: { $gt: now } };
    return this.model.findOneAndUpdate(
      {
        commandId,
        $or: [
          { status: 'PENDING' },
          { status: 'DISPATCHED' },
          processingFilter,
        ],
      },
      {
        $set: {
          status: 'FAILED',
          terminalOutcome,
          lastError: error ?? null,
          failureEvidence: {
            classification: terminalOutcome === 'STALE' ? 'UNCERTAIN' : 'CONTROLLER_OUTCOME',
            outcome: terminalOutcome,
            error,
            occurredAt: now,
            timestamp: evidence.timestamp ?? null,
            dispatchReference: evidence.dispatchReference ?? null,
            reportedActualState: evidence.reportedActualState ?? null,
          },
          nextAttemptAt: null,
          ackDeadline: null,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          acknowledgedAt: null,
          acknowledgedActualState: null,
          updatedAt: now,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async recoverExpiredLeases(now = new Date(), session = null) {
    assertDate(now, 'now');
    const expired = await this.model
      .find({ status: 'PROCESSING', leaseExpiresAt: { $lte: now } }, null, queryOptions(session))
      .lean();
    let modifiedCount = 0;
    for (const command of expired) {
      const result = await this.markTerminalFailure(
        command.commandId,
        'STALE',
        'Processing lease expired; execution outcome is uncertain and requires reconciliation.',
        command.workerId,
        now,
        session,
      );
      if (result) modifiedCount += 1;
    }
    return { acknowledged: true, modifiedCount };
  }
}

export default OutboxRepository;
