import { normalizeDomainData } from '../utils/domainUtils.js';
import { DOMAIN_OPERATION_OUTCOMES } from '../constants/domainConstants.js';
import {
  InvalidDomainDataError,
  InvalidVehicleEventError,
} from '../errors/domainErrors.js';
import {
  validateJunctionConfiguration,
  validateQueueData,
  validateVehicleData,
  validateVehicleEventData,
} from '../validation/domainValidation.js';

export function createDomainResult(outcome, data = null, rejectionReason = null) {
  if (!Object.values(DOMAIN_OPERATION_OUTCOMES).includes(outcome)) {
    throw new InvalidDomainDataError(`Unsupported domain operation outcome: ${String(outcome)}`);
  }
  return Object.freeze(normalizeDomainData({
    outcome,
    accepted: outcome === 'ACCEPTED',
    data,
    rejectionReason,
  }));
}

export function createQueueData(count = 0, activeVehicleIds = [], waitStartedAt = null) {
  if (!Array.isArray(activeVehicleIds)) {
    throw new InvalidDomainDataError('activeVehicleIds must be an array.');
  }
  const queue = { count, activeVehicleIds: [...activeVehicleIds], waitStartedAt };
  validateQueueData(queue);
  if (waitStartedAt != null &&
      (!(waitStartedAt instanceof Date) || Number.isNaN(waitStartedAt.getTime()))) {
    throw new InvalidDomainDataError('waitStartedAt must be null or a valid Date.');
  }
  return normalizeDomainData(queue);
}

export function createVehicleData(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new InvalidDomainDataError('Vehicle data must be an object.');
  }
  validateVehicleData(data);
  return normalizeDomainData({ ...data });
}

export function createVehicleEventData(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new InvalidVehicleEventError('Vehicle event data must be an object.');
  }
  validateVehicleEventData(data);
  return normalizeDomainData({ ...data });
}

export function createJunctionState(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new InvalidDomainDataError('Junction state must be an object.');
  }
  validateJunctionConfiguration(data);
  return normalizeDomainData({ ...data });
}
