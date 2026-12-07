import { DEFAULT_VEHICLE_TYPE_PRIORITIES } from '../constants/domainConstants.js';
import { InvalidDomainDataError } from '../errors/domainErrors.js';
import { normalizeDomainData, toObjectMap } from '../utils/domainUtils.js';
import {
  validateDirectionsAndAxes,
  validateQueueData,
  validateSchedulerConfiguration,
  parseValidTimestamp,
} from '../validation/domainValidation.js';
import { calculateSchedulerScore } from './scheduler-scoring.js';
import {
  getDirectionEligibility,
  getSchedulerGlobalBlockReason,
} from './scheduler-eligibility.js';

function timestampMilliseconds(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  return parseValidTimestamp(value);
}

function normalizeVehicleLookup(vehicles) {
  const lookup = new Map();
  if (vehicles instanceof Map) {
    for (const [key, vehicle] of vehicles.entries()) lookup.set(String(key), vehicle);
  } else if (Array.isArray(vehicles)) {
    for (const vehicle of vehicles) {
      const keys = [
        vehicle?.externalVehicleId,
        vehicle?.externalId,
        vehicle?._id,
        vehicle?.id,
      ];
      for (const key of keys) if (key != null) lookup.set(String(key), vehicle);
    }
  } else if (vehicles && typeof vehicles === 'object') {
    for (const [key, vehicle] of Object.entries(vehicles)) lookup.set(String(key), vehicle);
  }
  return lookup;
}

function normalizePriorityMapping(vehicleTypes) {
  const mapping = { ...DEFAULT_VEHICLE_TYPE_PRIORITIES };
  if (vehicleTypes == null) return mapping;

  const entries = vehicleTypes instanceof Map
    ? [...vehicleTypes.entries()]
    : Array.isArray(vehicleTypes)
      ? vehicleTypes.map((item) => [item.key, item])
      : typeof vehicleTypes === 'object'
        ? Object.entries(vehicleTypes)
        : [];

  for (const [key, value] of entries) {
    if (typeof value === 'object' && value !== null && value.enabled === false) {
      continue;
    }
    const priority = typeof value === 'number'
      ? value
      : value?.priority;
    if (typeof priority === 'number' && Number.isInteger(priority) && priority >= 0) {
      mapping[String(key)] = priority;
    }
  }
  return mapping;
}

function highestQueuePriority(queue, vehicleLookup, priorityMapping) {
  let highest = 0;
  let foundVehiclePriority = false;
  for (const vehicleId of queue.activeVehicleIds || []) {
    const vehicle = vehicleLookup.get(String(vehicleId));
    if (!vehicle) continue;

    let priority = null;
    if (Number.isInteger(vehicle.prioritySnapshot) && vehicle.prioritySnapshot >= 0) {
      priority = vehicle.prioritySnapshot;
    } else if (Number.isInteger(vehicle.priority) && vehicle.priority >= 0) {
      priority = vehicle.priority;
    } else {
      const typeKey = vehicle.vehicleTypeKey ?? vehicle.vehicleType ?? vehicle.type;
      const mapped = priorityMapping[String(typeKey)];
      if (Number.isInteger(mapped) && mapped >= 0) priority = mapped;
    }
    if (priority != null) {
      foundVehiclePriority = true;
      highest = Math.max(highest, priority);
    }
  }
  return foundVehiclePriority ? highest : 0;
}

function oldestVehicleWaitMilliseconds(queue, vehicleLookup) {
  let oldest = null;
  for (const vehicleId of queue.activeVehicleIds || []) {
    const vehicle = vehicleLookup.get(String(vehicleId));
    if (!vehicle) continue;
    for (const field of [
      'arrivedAt',
      'arrivalTimestamp',
      'waitingStartedAt',
      'waitStartedAt',
    ]) {
      if (vehicle[field] != null) {
        const ms = timestampMilliseconds(vehicle[field]);
        if (ms != null) {
          if (oldest == null || ms < oldest) oldest = ms;
        }
      }
    }
  }
  return oldest;
}

export function evaluateTrafficSchedule(junction, options) {
  if (!junction || typeof junction !== 'object' || Array.isArray(junction)) {
    throw new InvalidDomainDataError('Junction state must be a plain object.');
  }
  if (options == null || typeof options !== 'object' || Array.isArray(options) ||
      options instanceof Map) {
    throw new InvalidDomainDataError(
      'Scheduler options must be an object containing a valid now evaluation time.',
    );
  }
  validateDirectionsAndAxes(junction.directions);
  const schedulerConfig = options.schedulerConfig ?? junction.schedulerConfig;
  validateSchedulerConfiguration(schedulerConfig);
  if (schedulerConfig.starvationThresholdSeconds <= 0) {
    throw new InvalidDomainDataError(
      'starvationThresholdSeconds must be a positive integer.',
    );
  }

  if (options.vehicles != null &&
      !Array.isArray(options.vehicles) &&
      !(options.vehicles instanceof Map) &&
      typeof options.vehicles !== 'object') {
    throw new InvalidDomainDataError('vehicles must be an array, Map, or object.');
  }
  if (options.vehicleTypes != null &&
      !Array.isArray(options.vehicleTypes) &&
      !(options.vehicleTypes instanceof Map) &&
      typeof options.vehicleTypes !== 'object') {
    throw new InvalidDomainDataError(
      'vehicleTypes must be an array, Map, or object.',
    );
  }

  const nowMilliseconds = timestampMilliseconds(options.now);
  if (nowMilliseconds == null) {
    throw new InvalidDomainDataError(
      'An explicit valid now/evaluationTime is required for scheduling.',
    );
  }

  const vehicleLookup = normalizeVehicleLookup(
    options.vehicles,
  );
  const priorityMapping = normalizePriorityMapping(
    options.vehicleTypes,
  );
  const queues = toObjectMap(junction.queues);
  if (!queues) throw new InvalidDomainDataError('Junction queues must be an object or Map.');

  const candidates = [];
  const ineligible = [];
  const globalReason = getSchedulerGlobalBlockReason(junction);

  for (let directionIndex = 0; directionIndex < junction.directions.length;
    directionIndex += 1) {
    const direction = junction.directions[directionIndex];
    const queue = queues[direction.key];
    if (queue == null) {
      ineligible.push({
        direction: direction.key,
        axis: direction.axis,
        reason: 'Queue data is missing.',
      });
      continue;
    }
    validateQueueData(queue);

    const eligibility = getDirectionEligibility(junction, direction);
    if (!eligibility.eligible) {
      ineligible.push({
        direction: direction.key,
        axis: direction.axis,
        reason: eligibility.reason,
      });
      continue;
    }
    if (queue.count === 0) {
      ineligible.push({
        direction: direction.key,
        axis: direction.axis,
        reason: 'Direction has no waiting vehicles.',
      });
      continue;
    }

    let waitStartMilliseconds = timestampMilliseconds(queue.waitStartedAt);
    if (waitStartMilliseconds == null) {
      waitStartMilliseconds = oldestVehicleWaitMilliseconds(queue, vehicleLookup);
    }
    const waitingSeconds = waitStartMilliseconds == null
      ? 0
      : Math.max(0, Math.floor((nowMilliseconds - waitStartMilliseconds) / 1000));
    const starvationReached =
      waitStartMilliseconds != null &&
      waitingSeconds >= schedulerConfig.starvationThresholdSeconds;
    const starvationBonus = starvationReached
      ? schedulerConfig.starvationBonus
      : 0;
    const highestVehiclePriority =
      highestQueuePriority(queue, vehicleLookup, priorityMapping);
    const scoring = calculateSchedulerScore({
      queueSize: queue.count,
      highestVehiclePriority,
      waitingSeconds,
      starvationBonus,
    }, schedulerConfig);

    candidates.push({
      direction: direction.key,
      axis: direction.axis,
      directionIndex,
      score: scoring.score,
      queueSize: queue.count,
      highestVehiclePriority,
      waitingSeconds,
      starvationBonusApplied: starvationBonus > 0,
      starvationStatus: starvationReached
        ? 'EXCEEDED'
        : waitingSeconds >= schedulerConfig.starvationThresholdSeconds * 0.8
          ? 'APPROACHING'
          : 'BELOW',
      breakdown: scoring.breakdown,
    });
  }

  candidates.sort((left, right) =>
    right.score - left.score ||
    right.waitingSeconds - left.waitingSeconds ||
    right.queueSize - left.queueSize ||
    left.directionIndex - right.directionIndex ||
    left.direction.localeCompare(right.direction));
  const selected = candidates[0] ?? null;
  const reason = selected
    ? null
    : globalReason ?? 'No eligible direction has waiting vehicles.';
  const data = {
    selected,
    selectedDirection: selected?.direction ?? null,
    selectedAxis: selected?.axis ?? null,
    score: selected?.score ?? null,
    candidateScores: candidates,
    candidates,
    ineligible,
    starvationBonusApplied: selected?.starvationBonusApplied ?? false,
    reason,
  };

  const result = normalizeDomainData({
    outcome: selected ? 'ACCEPTED' : 'REJECTED',
    accepted: selected != null,
    data,
    rejectionReason: reason,
  });
  return normalizeDomainData({
    ...result,
    selectedDirection: selected?.direction ?? null,
    selectedAxis: selected?.axis ?? null,
    score: selected?.score ?? null,
    candidateScores: candidates,
  });
}


