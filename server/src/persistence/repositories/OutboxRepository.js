import OutboxCommand from '../models/OutboxCommand.model.js';
import { queryOptions } from './base.js';

const unresolvedStatuses = ['PENDING', 'PROCESSING', 'DISPATCHED', 'FAILED'];

export class OutboxRepository {
  constructor(model = OutboxCommand) {
    this.model = model;
  }

  create(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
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

  findEligiblePending(junctionId, now = new Date(), session) {
    return this.model
      .find({
        junctionId,
        status: 'PENDING',
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
      }, null, queryOptions(session))
      .sort({ order: 1 })
      .lean();
  }

  async claimNext(junctionId, workerId, leaseExpiresAt, now = new Date(), session) {
    const earliest = await this.findEarliestUnresolved(junctionId, session);
    if (!earliest || earliest.status !== 'PENDING') return null;
    if (earliest.nextAttemptAt && earliest.nextAttemptAt > now) return null;

    return this.model.findOneAndUpdate(
      {
        _id: earliest._id,
        junctionId,
        status: 'PENDING',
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

  claimWithLease(commandId, workerId, leaseExpiresAt, now = new Date(), session) {
    return this.model.findOneAndUpdate(
      {
        commandId,
        status: 'PENDING',
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
      },
      {
        $set: {
          status: 'PROCESSING',
          workerId,
          claimedAt: now,
          leaseExpiresAt,
          nextAttemptAt: null,
        },
        $inc: { deliveryAttempts: 1 },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  renewLease(commandId, workerId, leaseExpiresAt, session) {
    return this.model.findOneAndUpdate(
      { commandId, status: 'PROCESSING', workerId, leaseExpiresAt: { $gt: new Date() } },
      { $set: { leaseExpiresAt } },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  releaseLease(commandId, workerId, nextAttemptAt = null, session) {
    return this.model.findOneAndUpdate(
      { commandId, status: 'PROCESSING', workerId },
      {
        $set: {
          status: 'PENDING',
          nextAttemptAt,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  updateDispatchStatus(commandId, ackDeadline, dispatchError = null, session) {
    const update = dispatchError
      ? {
          $set: {
            status: 'PENDING',
            nextAttemptAt: ackDeadline,
            lastError: dispatchError,
            workerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
          },
        }
      : {
          $set: {
            status: 'DISPATCHED',
            ackDeadline,
            nextAttemptAt: null,
            lastError: null,
            workerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
          },
        };
    return this.model.findOneAndUpdate(
      { commandId, status: { $in: ['PROCESSING', 'PENDING'] } },
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  async recordAck(commandId, acknowledgedAt, acknowledgedActualState, session) {
    const command = await this.findByCommandId(commandId, session);
    if (!command) return null;
    if (!command.desiredState) return null;
    const desired = command.desiredState instanceof Map
      ? Object.fromEntries(command.desiredState)
      : command.desiredState;
    const matches = Object.keys(desired).every((key) => desired[key] === acknowledgedActualState[key]);
    if (!matches) throw new Error(`ACK actual state does not match desired state for command ${commandId}`);

    return this.model.findOneAndUpdate(
      { commandId, status: 'DISPATCHED', ackDeadline: { $gte: acknowledgedAt } },
      {
        $set: {
          status: 'ACKNOWLEDGED',
          acknowledgedAt,
          acknowledgedActualState,
          ackDeadline: null,
          nextAttemptAt: null,
          terminalOutcome: 'ACK',
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  scheduleRetry(commandId, nextAttemptAt, error, session) {
    return this.model.findOneAndUpdate(
      { commandId },
      {
        $set: {
          status: 'PENDING',
          nextAttemptAt,
          lastError: error ?? null,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          ackDeadline: null,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  markTerminalFailure(commandId, terminalOutcome, error, session) {
    if (!['NACK', 'OFFLINE', 'TIMEOUT', 'STALE'].includes(terminalOutcome)) {
      throw new Error(`Unsupported terminal outbox outcome: ${terminalOutcome}`);
    }
    return this.model.findOneAndUpdate(
      { commandId },
      {
        $set: {
          status: 'FAILED',
          terminalOutcome,
          lastError: error ?? null,
          nextAttemptAt: null,
          ackDeadline: null,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
        },
      },
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  recoverExpiredLeases(now = new Date(), retryAt = now, session) {
    return this.model.updateMany(
      { status: 'PROCESSING', leaseExpiresAt: { $lte: now } },
      {
        $set: {
          status: 'PENDING',
          nextAttemptAt: retryAt,
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
        },
      },
      queryOptions(session),
    );
  }
}

export default OutboxRepository;
