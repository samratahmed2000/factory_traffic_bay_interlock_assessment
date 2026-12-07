import mongoose from 'mongoose';
import AppError from '../utils/AppError.js';
import { VEHICLE_EVENT_TYPES } from '../domain/constants/domainConstants.js';
import { runTransaction } from '../persistence/transaction.js';
import JunctionRepository from '../persistence/repositories/JunctionRepository.js';
import VehicleRepository from '../persistence/repositories/VehicleRepository.js';
import VehicleTypeRepository from '../persistence/repositories/VehicleTypeRepository.js';
import TrafficEventRepository from '../persistence/repositories/TrafficEventRepository.js';
import OutboxRepository from '../persistence/repositories/OutboxRepository.js';
import AuditRepository from '../persistence/repositories/AuditRepository.js';
import { applyTelemetryQueueOperation } from '../domain/traffic/telemetryOperations.js';
import { parseValidTimestamp } from '../domain/validation/domainValidation.js';
import { evaluateTrafficSchedule } from '../domain/scheduler/traffic-scheduler.js';
import { startTransition, bindStageCommandId } from '../domain/stateMachine/trafficStateMachine.js';
import { generateStableCommandId, buildOutboxCommand } from './outbox/OutboxCommandBuilder.js';

const externalToDomainEventType = Object.freeze({
  VEHICLE_ARRIVED: VEHICLE_EVENT_TYPES.ARRIVED,
  VEHICLE_CLEARED: VEHICLE_EVENT_TYPES.CLEARED,
});

function plainMap(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toObject === 'function') return value.toObject();
  return { ...value };
}

function isDuplicateKey(error) {
  return error?.code === 11000 || error?.codeName === 'DuplicateKey';
}

function validIdentifier(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError(`${name} must be a non-empty identifier.`, 400, 'VALIDATION_ERROR');
  }
  return value.trim();
}

function normalizeRequest(payload, now) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AppError('Telemetry payload must be an object.', 400, 'VALIDATION_ERROR');
  }
  const eventId = validIdentifier(payload.event_id, 'event_id');
  const vehicleId = validIdentifier(payload.vehicle_id, 'vehicle_id');
  const vehicleTypeKey = validIdentifier(payload.vehicle_type, 'vehicle_type');
  const junctionCode = validIdentifier(payload.junctionId, 'junctionId');
  const direction = validIdentifier(payload.direction, 'direction');
  const eventType = validIdentifier(payload.eventType, 'eventType');
  const domainEventType = mapTelemetryEventType(eventType);
  if (!Number.isInteger(payload.sequence_no) || payload.sequence_no <= 0) {
    throw new AppError('sequence_no must be a positive integer.', 400, 'VALIDATION_ERROR');
  }
  const timestampMilliseconds = parseValidTimestamp(payload.timestamp);
  if (timestampMilliseconds == null) {
    throw new AppError('timestamp must be a valid date.', 400, 'VALIDATION_ERROR');
  }
  const eventTimestamp = new Date(timestampMilliseconds);
  if (eventTimestamp > now) {
    throw new AppError('timestamp cannot be in the future.', 400, 'FUTURE_EVENT_TIMESTAMP');
  }

  return {
    eventId,
    vehicleId,
    vehicleTypeKey,
    junctionCode,
    direction,
    eventType,
    domainEventType,
    sequenceNo: payload.sequence_no,
    eventTimestamp,
    requestPayload: {
      event_id: eventId,
      vehicle_id: vehicleId,
      vehicle_type: vehicleTypeKey,
      sequence_no: payload.sequence_no,
      timestamp: eventTimestamp.toISOString(),
      junctionId: junctionCode,
      direction,
      eventType,
    },
  };
}

function processingResult(event) {
  const value = event?.processingResult;
  return value && typeof value.toObject === 'function' ? value.toObject() : value;
}

function toSchedulerDecision(schedule) {
  return {
    outcome: schedule.outcome,
    selectedDirection: schedule.selectedDirection ?? null,
    selectedAxis: schedule.selectedAxis ?? null,
    score: schedule.score ?? null,
    candidates: (schedule.candidateScores ?? schedule.data?.candidates ?? []).map((candidate) => ({
      direction: candidate.direction,
      axis: candidate.axis,
      score: candidate.score,
      queueSize: candidate.queueSize,
      highestVehiclePriority: candidate.highestVehiclePriority,
      waitingSeconds: candidate.waitingSeconds,
    })),
  };
}

export function mapTelemetryEventType(eventType) {
  if (!Object.hasOwn(externalToDomainEventType, eventType)) {
    throw new AppError(`Unsupported eventType: ${String(eventType)}`, 400, 'VALIDATION_ERROR');
  }
  return externalToDomainEventType[eventType];
}

export class TelemetryService {
  constructor({
    junctionRepository = new JunctionRepository(),
    vehicleRepository = new VehicleRepository(),
    vehicleTypeRepository = new VehicleTypeRepository(),
    trafficEventRepository = new TrafficEventRepository(),
    outboxRepository = new OutboxRepository(),
    auditRepository = new AuditRepository(),
  } = {}) {
    this.junctionRepository = junctionRepository;
    this.vehicleRepository = vehicleRepository;
    this.vehicleTypeRepository = vehicleTypeRepository;
    this.trafficEventRepository = trafficEventRepository;
    this.outboxRepository = outboxRepository;
    this.auditRepository = auditRepository;
  }

  async processEvent(payload, { now = new Date() } = {}) {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new AppError('now must be a valid Date.', 400, 'VALIDATION_ERROR');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new AppError('Telemetry payload must be an object.', 400, 'VALIDATION_ERROR');
    }
    const eventId = validIdentifier(payload.event_id, 'event_id');

    const existing = await this.trafficEventRepository.findByEventId(eventId);
    if (existing) return this.resolveReplay(existing, payload, now);

    const request = normalizeRequest(payload, now);
    try {
      return await runTransaction(
        (session) => this.processTransaction(request, now, session),
        { maxStartAttempts: 8 },
      );
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const committed = await this.trafficEventRepository.findByEventId(eventId);
      if (!committed) throw error;
      return this.resolveReplay(committed, payload, now);
    }
  }

  resolveReplay(existing, payload, now) {
    if (existing.status === 'PENDING' || !processingResult(existing)) {
      throw new AppError(
        'The event is still processing or its result is unresolved.',
        409,
        'EVENT_PROCESSING_UNRESOLVED',
      );
    }
    let request;
    try {
      request = normalizeRequest(payload, now);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new AppError(
        'event_id is already associated with a different or invalid payload.',
        409,
        'EVENT_ID_PAYLOAD_CONFLICT',
      );
    }
    return this.resolveReplayPayload(existing, request.requestPayload);
  }

  resolveReplayPayload(existing, requestPayload) {
    if (existing.status === 'PENDING' || !processingResult(existing)) {
      throw new AppError(
        'The event is still processing or its result is unresolved.',
        409,
        'EVENT_PROCESSING_UNRESOLVED',
      );
    }
    if (JSON.stringify(requestPayload) !== JSON.stringify(existing.requestPayload)) {
      throw new AppError(
        'event_id is already associated with a different payload.',
        409,
        'EVENT_ID_PAYLOAD_CONFLICT',
      );
    }
    return processingResult(existing);
  }

  async processTransaction(request, now, session) {
    const {
      eventId, vehicleId, vehicleTypeKey, junctionCode, direction, eventType,
      domainEventType, sequenceNo, eventTimestamp, requestPayload,
    } = request;

    const alreadyClaimed = await this.trafficEventRepository.findByEventId(eventId, session);
    if (alreadyClaimed) return this.resolveReplayPayload(alreadyClaimed, requestPayload);

    const junction = await this.junctionRepository.findByCode(junctionCode, session);
    if (!junction) {
      throw new AppError(`Unknown junction ${junctionCode}.`, 404, 'NOT_FOUND');
    }

    const eventRecord = await this.trafficEventRepository.create({
      eventId,
      requestPayload,
      junctionId: junction._id,
      vehicleId: null,
      externalVehicleId: vehicleId,
      vehicleType: vehicleTypeKey,
      eventType,
      direction,
      sequenceNo,
      eventTimestamp,
      prioritySnapshot: null,
      processedAt: null,
      status: 'PENDING',
      rejectionReason: null,
      processingVersion: null,
      processingResult: null,
    }, session);

    if (!junction.enabled) {
      return this.persistRejectedEvent({
        eventRecord, vehicle: null, junction, request, reason: 'Junction is disabled.', now, session,
      });
    }
    const directionConfig = junction.directions?.find((item) => item.key === direction);
    if (!directionConfig) {
      return this.persistRejectedEvent({
        eventRecord, vehicle: null, junction, request,
        reason: `Unknown direction for junction: ${direction}`, now, session,
      });
    }
    if (directionConfig.enabled === false) {
      return this.persistRejectedEvent({
        eventRecord, vehicle: null, junction, request,
        reason: `Direction is disabled: ${direction}`, now, session,
      });
    }

    const vehicleType = await this.vehicleTypeRepository.findByKey(vehicleTypeKey, session);
    const vehicle = await this.vehicleRepository.findByExternalId(vehicleId, session);
    const typeAllowedForExistingActiveVehicle =
      eventType === 'VEHICLE_CLEARED' &&
      vehicle?.active &&
      vehicle.vehicleTypeKey === vehicleTypeKey;
    if (!vehicleType || (!vehicleType.enabled && !typeAllowedForExistingActiveVehicle)) {
      return this.persistRejectedEvent({
        eventRecord, vehicle, junction, request,
        reason: `Unknown or disabled vehicle type: ${vehicleTypeKey}`, now, session,
      });
    }
    if (vehicle && vehicle.vehicleTypeKey !== vehicleTypeKey) {
      return this.persistRejectedEvent({
        eventRecord, vehicle, junction, request,
        reason: `Vehicle ${vehicleId} is configured as ${vehicle.vehicleTypeKey}, not ${vehicleTypeKey}.`,
        now, session,
      });
    }

    if (vehicle?.lastProcessedSequenceNo != null &&
        sequenceNo <= vehicle.lastProcessedSequenceNo) {
      return this.persistRejectedEvent({
        eventRecord, vehicle, junction, request,
        reason: `sequence_no must be greater than ${vehicle.lastProcessedSequenceNo}.`,
        now, session,
      });
    }

    if (eventType === 'VEHICLE_ARRIVED' && vehicle?.active &&
        (String(vehicle.currentJunctionId) !== String(junction._id) ||
         vehicle.currentDirection !== direction)) {
      return this.persistRejectedEvent({
        eventRecord, vehicle, junction, request,
        reason: 'Vehicle is already active in a different junction/direction.',
        now, session,
      });
    }
    if (eventType === 'VEHICLE_CLEARED' &&
        (!vehicle?.active ||
         String(vehicle.currentJunctionId) !== String(junction._id) ||
         vehicle.currentDirection !== direction)) {
      return this.persistRejectedEvent({
        eventRecord, vehicle, junction, request,
        reason: 'Vehicle is not active in the specified junction/direction.',
        now, session,
      });
    }

    const vehicleObjectId = vehicle?._id ?? new mongoose.Types.ObjectId();
    const domainEvent = {
      eventId,
      externalVehicleId: vehicleId,
      vehicleType: vehicleTypeKey,
      eventType: domainEventType,
      direction,
      sequenceNo,
      eventTimestamp,
      junctionId: junction.code,
    };
    const queueResult = applyTelemetryQueueOperation(
      plainMap(junction),
      domainEvent,
      { vehicleId: vehicleObjectId, now, eventTimestamp },
    );
    if (queueResult.outcome === 'REJECTED') {
      return this.persistRejectedEvent({
        eventRecord, vehicle, junction, request,
        reason: queueResult.rejectionReason, now, session,
      });
    }

    const isNewActivation = eventType === 'VEHICLE_ARRIVED' && !vehicle?.active;
    const prioritySnapshot = eventType === 'VEHICLE_ARRIVED'
      ? (isNewActivation ? vehicleType.priority : vehicle.prioritySnapshot)
      : (vehicle?.prioritySnapshot ?? null);
    const postEventVehicle = {
      ...(vehicle ?? {}),
      _id: vehicleObjectId,
      externalVehicleId: vehicleId,
      vehicleTypeKey,
      prioritySnapshot,
      priority: isNewActivation ? vehicleType.priority : (vehicle?.priority ?? prioritySnapshot),
      prioritySnapshotAt: isNewActivation ? eventTimestamp : vehicle?.prioritySnapshotAt,
      active: eventType === 'VEHICLE_ARRIVED',
      currentJunctionId: eventType === 'VEHICLE_ARRIVED' ? junction._id : null,
      currentDirection: eventType === 'VEHICLE_ARRIVED' ? direction : null,
      arrivedAt: eventType === 'VEHICLE_ARRIVED' ? eventTimestamp : vehicle?.arrivedAt,
      vehicleTypeRef: vehicleType._id,
    };

    const activeVehicles = await this.vehicleRepository.findActiveByJunction(junction._id, session);
    const postEventVehicles = activeVehicles.filter((item) =>
      String(item._id) !== String(vehicleObjectId));
    if (eventType === 'VEHICLE_ARRIVED') postEventVehicles.push(postEventVehicle);
    const vehicleTypes = await this.vehicleTypeRepository.findAll({ enabled: true }, session);
    let schedulerDecision = null;
    let outbox = null;
    let boundState = null;

    if (junction.mode === 'AUTOMATIC' &&
        junction.activeTransition == null &&
        junction.pendingControllerCommand == null) {
      const postEventJunction = queueResult.data.junction;
      const schedule = evaluateTrafficSchedule(postEventJunction, {
        now,
        vehicles: postEventVehicles,
        vehicleTypes,
      });
      schedulerDecision = toSchedulerDecision(schedule);
      const actualState = plainMap(junction.actualState);
      const currentGreenAxis = junction.directions.find((item) =>
        actualState[item.key] === 'GREEN')?.axis ?? null;
      if (schedule.selectedAxis && schedule.selectedAxis !== currentGreenAxis) {
        const transitionId = `telemetry:${eventId}`;
        const transition = startTransition(postEventJunction, {
          transitionId,
          targetAxis: schedule.selectedAxis,
        });
        if (transition.accepted) {
          const commandId = generateStableCommandId({
            junctionId: junction._id,
            transitionId,
            stage: 'YELLOW',
          });
          const bound = bindStageCommandId(transition.state, {
            transitionId,
            stage: 'YELLOW',
            commandId,
          });
          if (bound.accepted) {
            boundState = bound.state;
            outbox = await this.outboxRepository.createWithNextOrder(buildOutboxCommand({
              junctionId: junction._id,
              junctionCode: junction.code,
              transitionId,
              stage: 'YELLOW',
              targetAxis: schedule.selectedAxis,
              desiredState: boundState.desiredState,
              correlationId: eventId,
              issuedAt: now,
            }), session);
          }
        }
      }
    }

    let updatedVehicle = vehicle;
    const vehicleUpdate = eventType === 'VEHICLE_ARRIVED'
      ? {
          $set: {
            vehicleTypeKey,
            vehicleTypeRef: vehicleType._id,
            prioritySnapshot,
            prioritySnapshotAt: postEventVehicle.prioritySnapshotAt,
            priority: postEventVehicle.priority,
            lastProcessedSequenceNo: sequenceNo,
            active: true,
            currentJunctionId: junction._id,
            currentDirection: direction,
            arrivedAt: eventTimestamp,
            clearedAt: null,
            updatedAt: now,
          },
        }
      : {
          $set: {
            lastProcessedSequenceNo: sequenceNo,
            active: false,
            currentJunctionId: null,
            currentDirection: null,
            clearedAt: eventTimestamp,
            updatedAt: now,
          },
        };
    if (!vehicle) {
      await this.vehicleRepository.create({
        _id: vehicleObjectId,
        externalVehicleId: vehicleId,
        vehicleTypeKey,
        vehicleTypeRef: vehicleType._id,
        prioritySnapshot,
        prioritySnapshotAt: eventTimestamp,
        lastProcessedSequenceNo: null,
        priority: vehicleType.priority,
        active: false,
        currentJunctionId: null,
        currentDirection: null,
        arrivedAt: null,
        clearedAt: null,
      }, session);
    }
    updatedVehicle = await this.vehicleRepository.advanceSequenceIfHigher(
      vehicleId,
      sequenceNo,
      vehicleUpdate,
      session,
    );
    if (!updatedVehicle) throw new Error('Vehicle sequence optimistic conflict');

    const junctionSet = {
      queues: queueResult.data.junction.queues,
      updatedAt: now,
    };
    if (boundState) {
      junctionSet.desiredState = boundState.desiredState;
      junctionSet.mode = boundState.mode;
      junctionSet.controllerStatus = boundState.controllerStatus;
      junctionSet.activeTransition = boundState.activeTransition;
      junctionSet.pendingControllerCommand = {
        commandId: outbox.commandId,
        outboxId: outbox._id,
        status: 'PENDING',
        desiredState: boundState.desiredState,
        transitionId: boundState.activeTransition.transitionId,
        stage: boundState.activeTransition.stage,
        order: outbox.order,
        ackDeadline: null,
      };
    }
    const updatedJunction = await this.junctionRepository.updateInTransaction(
      junction._id,
      { $set: junctionSet, $inc: { version: 1 } },
      junction.version,
      session,
    );
    if (!updatedJunction) throw new Error('Junction optimistic version conflict');

    const result = {
      outcome: 'ACCEPTED',
      eventId,
      status: 'PROCESSED',
      vehicleId,
      junctionId: junctionCode,
      direction,
      eventType,
      sequenceNo,
      outboxCommandId: outbox?.commandId ?? null,
      rejectionReason: null,
      prioritySnapshot: eventType === 'VEHICLE_ARRIVED' ? prioritySnapshot : null,
      schedulerDecision,
    };
    const processedEvent = await this.trafficEventRepository.updateById(
      eventRecord._id,
      {
        $set: {
          vehicleId: updatedVehicle._id,
          prioritySnapshot: result.prioritySnapshot,
          processedAt: now,
          status: 'PROCESSED',
          rejectionReason: null,
          processingVersion: updatedJunction.version,
          processingResult: result,
        },
      },
      session,
    );

    await this.auditRepository.append({
      junctionId: junction._id,
      entityType: 'TrafficEvent',
      entityId: processedEvent._id,
      eventType,
      direction,
      axis: directionConfig.axis,
      mode: updatedJunction.mode,
      actorType: 'TELEMETRY',
      actorId: vehicleId,
      correlationId: eventId,
      idempotencyKey: `${eventId}:TELEMETRY:PROCESSED`,
      previousState: {
        vehicleActive: vehicle?.active ?? false,
        vehicleJunctionId: vehicle?.currentJunctionId ?? null,
        vehicleDirection: vehicle?.currentDirection ?? null,
        queues: plainMap(junction.queues),
      },
      newState: {
        vehicleActive: updatedVehicle.active,
        vehicleJunctionId: updatedVehicle.currentJunctionId ?? null,
        vehicleDirection: updatedVehicle.currentDirection ?? null,
        queues: plainMap(updatedJunction.queues),
      },
      operationDetails: {
        sequenceNo,
        eventTimestamp,
        prioritySnapshot: result.prioritySnapshot,
        schedulerDecision,
        outboxCommandId: outbox?.commandId ?? null,
      },
      outcome: 'ACCEPTED',
      reason: null,
      createdAt: now,
    }, session);

    return result;
  }

  async persistRejectedEvent({
    eventRecord,
    vehicle,
    junction,
    request,
    reason,
    now,
    session,
  }) {
    const axis = junction.directions?.find((item) => item.key === request.direction)?.axis ?? null;
    const result = {
      outcome: 'REJECTED',
      eventId: request.eventId,
      status: 'REJECTED',
      vehicleId: request.vehicleId,
      junctionId: request.junctionCode,
      direction: request.direction,
      eventType: request.eventType,
      sequenceNo: request.sequenceNo,
      outboxCommandId: null,
      rejectionReason: reason,
      prioritySnapshot: null,
      schedulerDecision: null,
    };
    const updatedEvent = await this.trafficEventRepository.updateById(
      eventRecord._id,
      {
        $set: {
          vehicleId: vehicle?._id ?? null,
          processedAt: now,
          status: 'REJECTED',
          rejectionReason: reason,
          processingVersion: null,
          processingResult: result,
        },
      },
      session,
    );
    await this.auditRepository.append({
      junctionId: junction._id,
      entityType: 'TrafficEvent',
      entityId: updatedEvent._id,
      eventType: request.eventType,
      direction: request.direction,
      axis,
      mode: junction.mode,
      actorType: 'TELEMETRY',
      actorId: request.vehicleId,
      correlationId: request.eventId,
      idempotencyKey: `${request.eventId}:TELEMETRY:REJECTED`,
      previousState: null,
      newState: null,
      operationDetails: {
        sequenceNo: request.sequenceNo,
        eventTimestamp: request.eventTimestamp,
      },
      outcome: 'REJECTED',
      reason,
      createdAt: now,
    }, session);
    return result;
  }
}

export default TelemetryService;
