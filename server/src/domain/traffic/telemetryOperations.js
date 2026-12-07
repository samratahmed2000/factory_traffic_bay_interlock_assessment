import { VEHICLE_EVENT_TYPES } from '../constants/domainConstants.js';
import { InvalidVehicleEventError } from '../errors/domainErrors.js';
import { createDomainResult } from '../entities/domainEntities.js';
import { normalizeDomainData, toObjectMap } from '../utils/domainUtils.js';
import { validateVehicleEventData } from '../validation/domainValidation.js';

export function applyTelemetryQueueOperation(junction, event, {
  vehicleId,
  now = new Date(),
  eventTimestamp = event?.eventTimestamp,
} = {}) {
  if (!junction || typeof junction !== 'object' || Array.isArray(junction)) {
    throw new InvalidVehicleEventError('A valid junction state is required.');
  }
  if (!vehicleId) throw new InvalidVehicleEventError('A vehicleId is required.');
  validateVehicleEventData(event, junction.directions);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new InvalidVehicleEventError('now must be a valid Date.');
  }
  const occurredAt = eventTimestamp instanceof Date
    ? eventTimestamp
    : new Date(eventTimestamp);
  if (Number.isNaN(occurredAt.getTime())) {
    throw new InvalidVehicleEventError('eventTimestamp must be a valid Date.');
  }

  const queueMap = toObjectMap(junction.queues);
  if (!queueMap) throw new InvalidVehicleEventError('Junction queues are required.');
  const queues = Object.fromEntries(Object.entries(queueMap).map(([key, entry]) => [
    key,
    {
      count: entry.count,
      activeVehicleIds: (entry.activeVehicleIds ?? []).map(String),
      waitStartedAt: entry.waitStartedAt ?? null,
    },
  ]));
  const queue = queues[event.direction];
  if (!queue) throw new InvalidVehicleEventError(`Unknown direction for junction: ${event.direction}`);

  const activeIds = (queue.activeVehicleIds ?? []).map(String);
  const id = String(vehicleId);
  if (event.eventType === VEHICLE_EVENT_TYPES.ARRIVED) {
    if (activeIds.includes(id)) {
      return createDomainResult('ACCEPTED', {
        junction: normalizeDomainData({ ...junction, queues }),
        queueMutated: false,
      });
    }
    const nextIds = [...activeIds, id];
    queues[event.direction] = {
      count: nextIds.length,
      activeVehicleIds: nextIds,
      waitStartedAt: queue.count === 0 ? occurredAt : (queue.waitStartedAt ?? occurredAt),
    };
    return createDomainResult('ACCEPTED', {
      junction: normalizeDomainData({ ...junction, queues }),
      queueMutated: true,
    });
  }

  if (!activeIds.includes(id)) {
    return createDomainResult('REJECTED', null, 'Vehicle is not active in the specified junction/direction.');
  }
  const nextIds = activeIds.filter((activeId) => activeId !== id);
  queues[event.direction] = {
    count: nextIds.length,
    activeVehicleIds: nextIds,
    waitStartedAt: nextIds.length === 0 ? null : (queue.waitStartedAt ?? occurredAt),
  };
  return createDomainResult('ACCEPTED', {
    junction: normalizeDomainData({ ...junction, queues }),
    queueMutated: true,
  });
}
