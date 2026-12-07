import JunctionRepository from '../persistence/repositories/JunctionRepository.js';
import OutboxRepository from '../persistence/repositories/OutboxRepository.js';
import AuditRepository from '../persistence/repositories/AuditRepository.js';
import { runTransaction } from '../persistence/transaction.js';
import { processControllerAck } from '../domain/stateMachine/trafficStateMachine.js';

function plainMap(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toObject === 'function') return value.toObject();
  return { ...value };
}

export class JunctionCommandWorkflow {
  constructor({
    junctionRepository = new JunctionRepository(),
    outboxRepository = new OutboxRepository(),
    auditRepository = new AuditRepository(),
  } = {}) {
    this.junctionRepository = junctionRepository;
    this.outboxRepository = outboxRepository;
    this.auditRepository = auditRepository;
  }

  async createCommandAndUpdateJunction({
    junctionId,
    expectedVersion,
    junctionSet,
    command,
    audit,
  }) {
    if (!junctionSet || typeof junctionSet !== 'object') {
      throw new TypeError('junctionSet is required');
    }
    if (!command || typeof command !== 'object') {
      throw new TypeError('Outbox command data is required');
    }
    if (Object.prototype.hasOwnProperty.call(command, 'order')) {
      throw new Error('Callers cannot supply an Outbox order');
    }
    if (!audit || typeof audit !== 'object') {
      throw new TypeError('Audit data is required');
    }
    return runTransaction(async (session) => {
      const junction = await this.junctionRepository.findById(junctionId, session);
      if (!junction) throw new Error(`Unknown junction ${junctionId}`);
      if (junction.version !== expectedVersion) {
        throw new Error('Junction optimistic version conflict');
      }
      const updated = await this.junctionRepository.updateInTransaction(
        junctionId,
        { $set: { ...junctionSet, updatedAt: new Date() }, $inc: { version: 1 } },
        expectedVersion,
        session,
      );
      if (!updated) throw new Error('Junction optimistic version conflict');

      const outbox = await this.outboxRepository.createWithNextOrder(command, session);
      const appended = await this.auditRepository.append(audit, session);
      return { junction: updated, outbox, audit: appended };
    });
  }

  async processAck({ commandId, acknowledgement, now = new Date() }) {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new TypeError('now must be a valid Date');
    }
    return runTransaction(async (session) => {
      const command = await this.outboxRepository.findByCommandId(commandId, session);
      if (!command) throw new Error(`Unknown Outbox command ${commandId}`);
      const junction = await this.junctionRepository.findById(command.junctionId, session);
      if (!junction) throw new Error(`Unknown junction ${command.junctionId}`);

      if (command.status === 'ACKNOWLEDGED') {
        const accepted = await this.outboxRepository.recordAck(commandId, acknowledgement, now, session);
        return { acknowledged: true, duplicate: true, junction, outbox: accepted };
      }

      const desiredState = plainMap(command.desiredState);
      const actualState = plainMap(junction.actualState);
      const activeTransition = plainMap(junction.activeTransition) ?? {};
      const greenDirections = (junction.directions ?? [])
        .filter((direction) => actualState[direction.key] === 'GREEN')
        .map((direction) => direction.key);
      const fromAxis = (junction.directions ?? [])
        .find((direction) => actualState[direction.key] === 'GREEN')?.axis ?? null;
      const syntheticTransition = {
        ...activeTransition,
        stageStartedAt: activeTransition.stageStartedAt ?? null,
        fromAxis,
        departingDirections: activeTransition.departingDirections ?? greenDirections,
        completedStages: activeTransition.completedStages ?? [],
        expectedDesiredState: activeTransition.expectedDesiredState ?? desiredState,
        startingActualState: activeTransition.startingActualState ?? actualState,
      };
      const domainJunction = {
        ...plainMap(junction),
        desiredState: plainMap(junction.desiredState),
        actualState,
        directions: junction.directions,
        activeTransition: syntheticTransition,
        pendingControllerCommand: {
          ...plainMap(junction.pendingControllerCommand),
          outboxId: command._id,
          dispatchedAt: command.dispatchedAt,
          ackDeadline: command.ackDeadline,
          desiredState: plainMap(command.desiredState),
          status: command.status,
          order: command.order,
        },
      };
      const domainResult = processControllerAck(domainJunction, {
        ...acknowledgement,
        timestamp: acknowledgement.timestamp ?? acknowledgement.acknowledgedAt,
        now,
        desiredState: plainMap(command.desiredState),
      });
      if (!domainResult.accepted) {
        throw new Error(domainResult.reason || 'Invalid controller ACK');
      }

      const outbox = await this.outboxRepository.recordAck(commandId, acknowledgement, now, session);
      if (!outbox) throw new Error(`Cannot acknowledge Outbox command ${commandId}`);

      const state = domainResult.state;
      const updated = await this.junctionRepository.updateInTransaction(
        junction._id,
        {
          $set: {
            actualState: plainMap(state.actualState),
            controllerStatus: state.controllerStatus,
            activeTransition: state.activeTransition ?? null,
            pendingControllerCommand: state.pendingControllerCommand ?? null,
            mode: state.mode,
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
        junction.version,
        session,
      );
      if (!updated) throw new Error('Junction optimistic version conflict while recording ACK');

      const audit = await this.auditRepository.append({
        junctionId: junction._id,
        eventType: 'CONTROLLER_ACK',
        entityType: 'OutboxCommand',
        entityId: command._id,
        direction: null,
        axis: command.targetAxis ?? null,
        mode: updated.mode,
        actorType: 'CONTROLLER',
        actorId: acknowledgement.controllerReference ?? null,
        correlationId: command.correlationId,
        idempotencyKey: `${junction._id}:CONTROLLER_ACK:${commandId}:${junction.version + 1}`,
        previousState: { actualState: plainMap(junction.actualState) },
        newState: { actualState: plainMap(updated.actualState) },
        operationDetails: {
          transitionId: command.transitionId,
          stage: command.stage,
          outboxId: command._id,
        },
        controllerResponse: 'ACK',
        outcome: 'ACCEPTED',
        reason: null,
        createdAt: now,
      }, session);
      return { acknowledged: true, duplicate: false, junction: updated, outbox, audit };
    });
  }
}

export default JunctionCommandWorkflow;
