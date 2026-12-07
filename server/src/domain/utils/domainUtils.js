import { SIGNAL_VALUES } from '../constants/domainConstants.js';
import { InvalidDomainDataError, InvalidJunctionConfigurationError, InvalidSignalStateError } from '../errors/domainErrors.js';

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function toObjectMap(value) {
  if (value instanceof Map) {
    return Object.fromEntries(value.entries());
  }
  return isPlainObject(value) ? { ...value } : null;
}

export function cloneSignalState(signalState) {
  const map = toObjectMap(signalState);
  if (!map) throw new InvalidSignalStateError('Signal state must be an object or Map.');
  if (Object.keys(map).length === 0) {
    throw new InvalidSignalStateError('Signal state must contain at least one direction.');
  }
  for (const [key, signal] of Object.entries(map)) {
    if (typeof key !== 'string' || key.trim().length === 0) {
      throw new InvalidSignalStateError('Signal-state keys must be non-empty.');
    }
    if (!Object.values(SIGNAL_VALUES).includes(signal)) {
      throw new InvalidSignalStateError(`Unsupported signal value: ${String(signal)}`);
    }
  }
  return Object.fromEntries(Object.entries(map).map(([key, signal]) => [key, signal]));
}

export function signalStatesEqual(left, right) {
  const leftMap = toObjectMap(left);
  const rightMap = toObjectMap(right);
  if (!leftMap || !rightMap) {
    throw new InvalidSignalStateError('Signal states must be objects or Maps.');
  }
  cloneSignalState(leftMap);
  cloneSignalState(rightMap);
  const leftKeys = Object.keys(leftMap).sort();
  const rightKeys = Object.keys(rightMap).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) =>
    key === rightKeys[index] && leftMap[key] === rightMap[key]);
}

export function getDirectionAxisLookup(directions) {
  if (!Array.isArray(directions) || directions.length === 0) {
    throw new InvalidJunctionConfigurationError('Directions must be a non-empty array.');
  }
  const lookup = {};
  const keys = new Set();
  for (const direction of directions) {
    if (!isPlainObject(direction) ||
        typeof direction.key !== 'string' || direction.key.trim().length === 0 ||
        typeof direction.axis !== 'string' || direction.axis.trim().length === 0) {
      throw new InvalidJunctionConfigurationError(
        'Each direction requires a non-empty key and axis.',
      );
    }
    if (keys.has(direction.key)) {
      throw new InvalidJunctionConfigurationError(`Duplicate direction key: ${direction.key}`);
    }
    keys.add(direction.key);
    lookup[direction.key] = direction.axis;
  }
  return Object.freeze(lookup);
}

export function normalizeDomainData(value, seen = new WeakSet()) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new InvalidDomainDataError('Domain data contains an invalid Date.');
    }
    return new Date(value.getTime());
  }
  if (value instanceof Map) {
    if (seen.has(value)) throw new InvalidDomainDataError('Circular domain data is not supported.');
    seen.add(value);
    const result = Object.fromEntries(
      [...value.entries()].map(([key, item]) => [key, normalizeDomainData(item, seen)]),
    );
    seen.delete(value);
    return result;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new InvalidDomainDataError('Circular domain data is not supported.');
    seen.add(value);
    const result = value.map((item) => normalizeDomainData(item, seen));
    seen.delete(value);
    return result;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new InvalidDomainDataError('Circular domain data is not supported.');
    seen.add(value);
    const result = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeDomainData(item, seen)]),
    );
    seen.delete(value);
    return result;
  }
  return value;
}

export function isValidSignalValue(value) {
  return Object.values(SIGNAL_VALUES).includes(value);
}

