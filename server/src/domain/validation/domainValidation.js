import {
  CONTROLLER_STATUSES,
  TRAFFIC_MODES,
  VEHICLE_EVENT_TYPES,
} from '../constants/domainConstants.js';
import {
  InvalidJunctionConfigurationError,
  InvalidSignalStateError,
  InvalidTransitionOperationError,
  InvalidVehicleEventError,
  SafetyInvariantViolationError,
  InvalidDomainDataError,
  InvalidDomainOperationError,
} from '../errors/domainErrors.js';
import {
  isPlainObject,
  isValidSignalValue,
  signalStatesEqual,
  toObjectMap,
} from '../utils/domainUtils.js';

function requireTrimmedString(value, message, ErrorClass = InvalidDomainDataError) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new ErrorClass(message);
  return true;
}

function requirePositiveInteger(value, message, ErrorClass = InvalidDomainDataError) {
  if (!Number.isInteger(value) || value <= 0) throw new ErrorClass(message);
  return true;
}

export function parseValidTimestamp(value) {
  if (value instanceof Date) {
    const milliseconds = value.getTime();
    return Number.isNaN(milliseconds) ? null : milliseconds;
  }
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return null;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    , zone, , zoneHourText, zoneMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const zoneHour = zoneHourText == null ? 0 : Number(zoneHourText);
  const zoneMinute = zoneMinuteText == null ? 0 : Number(zoneMinuteText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
  ][month - 1];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth ||
      hour > 23 || minute > 59 || second > 59 ||
      (zone !== 'Z' && (zoneHour > 23 || zoneMinute > 59))) {
    return null;
  }
  const milliseconds = Date.parse(value);
  return Number.isNaN(milliseconds) ? null : milliseconds;
}

export function validateSignalValue(value) {
  if (!isValidSignalValue(value)) {
    throw new InvalidSignalStateError(`Unsupported signal value: ${String(value)}`);
  }
  return true;
}

export function isValidSignalValueAlias(value) {
  try {
    validateSignalValue(value);
    return true;
  } catch {
    return false;
  }
}

export function validateDirectionsAndAxes(directions) {
  if (!Array.isArray(directions) || directions.length === 0) {
    throw new InvalidJunctionConfigurationError('Junction must contain at least one direction.');
  }
  const keys = new Set();
  for (const direction of directions) {
    if (!isPlainObject(direction)) {
      throw new InvalidJunctionConfigurationError('Each direction must be an object.');
    }
    requireTrimmedString(direction.key, 'Direction keys must be non-empty.',
      InvalidJunctionConfigurationError);
    requireTrimmedString(direction.axis, 'Direction axes must be non-empty.',
      InvalidJunctionConfigurationError);
    if (keys.has(direction.key)) {
      throw new InvalidJunctionConfigurationError(`Duplicate direction key: ${direction.key}`);
    }
    if (direction.enabled != null && typeof direction.enabled !== 'boolean') {
      throw new InvalidJunctionConfigurationError('Direction enabled must be a Boolean when provided.');
    }
    keys.add(direction.key);
  }
  return true;
}

export function validateSignalState(signalState, directions = null) {
  const state = toObjectMap(signalState);
  if (!state) throw new InvalidSignalStateError('Signal state must be an object or Map.');

  for (const [key, signal] of Object.entries(state)) {
    requireTrimmedString(key, 'Signal-state direction keys must be non-empty.',
      InvalidSignalStateError);
    validateSignalValue(signal);
  }

  if (directions !== null) {
    validateDirectionsAndAxes(directions);
    const configuredKeys = directions.map((direction) => direction.key).sort();
    const stateKeys = Object.keys(state).sort();
    if (configuredKeys.length !== stateKeys.length ||
        !configuredKeys.every((key, index) => key === stateKeys[index])) {
      throw new InvalidSignalStateError(
        'Signal-state keys must match exactly the configured junction directions.',
      );
    }
  }

  if (directions !== null) {
    const axisLookup = Object.fromEntries(directions.map(({ key, axis }) => [key, axis]));
    const greenAxes = new Set();
    for (const [directionKey, signal] of Object.entries(state)) {
      if (signal === 'GREEN') greenAxes.add(axisLookup[directionKey]);
    }
    if (greenAxes.size > 1) {
      throw new SafetyInvariantViolationError(
        'A signal state cannot put multiple axes green.',
      );
    }
  }
  return true;
}

export function validateQueueData(queueData) {
  if (!isPlainObject(queueData)) {
    throw new InvalidDomainDataError('Queue data must be an object.');
  }
  if (!Number.isInteger(queueData.count) || queueData.count < 0) {
    throw new InvalidDomainDataError('Queue count must be a non-negative integer.');
  }
  if (!Array.isArray(queueData.activeVehicleIds)) {
    throw new InvalidDomainDataError('Queue activeVehicleIds must be an array.');
  }
  const uniqueIds = new Set(queueData.activeVehicleIds.map(String));
  if (uniqueIds.size !== queueData.activeVehicleIds.length) {
    throw new InvalidDomainDataError('Queue activeVehicleIds must be unique.');
  }
  if (queueData.count !== queueData.activeVehicleIds.length) {
    throw new InvalidDomainDataError('Queue count must equal activeVehicleIds length.');
  }
  return true;
}

export function validateJunctionQueues(queues, directions) {
  const queueMap = toObjectMap(queues);
  if (!queueMap) throw new InvalidJunctionConfigurationError('Junction queues must be an object or Map.');
  validateDirectionsAndAxes(directions);
  const directionKeys = directions.map((direction) => direction.key).sort();
  const queueKeys = Object.keys(queueMap).sort();
  if (directionKeys.length !== queueKeys.length ||
      !directionKeys.every((key, index) => key === queueKeys[index])) {
    throw new InvalidJunctionConfigurationError(
      'Queues must contain exactly one entry for every configured direction.',
    );
  }
  for (const queue of Object.values(queueMap)) validateQueueData(queue);
  return true;
}

export function validateVehicleData(vehicle) {
  if (!isPlainObject(vehicle)) throw new InvalidDomainDataError('Vehicle data must be an object.');
  requireTrimmedString(vehicle.externalVehicleId, 'externalVehicleId must be non-empty.');
  requireTrimmedString(vehicle.vehicleTypeKey, 'vehicleTypeKey must be non-empty.');
  if (!Number.isInteger(vehicle.prioritySnapshot) || vehicle.prioritySnapshot < 0) {
    throw new InvalidDomainDataError('prioritySnapshot must be a non-negative integer.');
  }
  if (vehicle.lastProcessedSequenceNo != null &&
      (!Number.isInteger(vehicle.lastProcessedSequenceNo) ||
       vehicle.lastProcessedSequenceNo < 0)) {
    throw new InvalidDomainDataError(
      'lastProcessedSequenceNo must be null or a non-negative integer.',
    );
  }
  if (typeof vehicle.active !== 'boolean') {
    throw new InvalidDomainDataError('Vehicle active field must be a Boolean.');
  }
  return true;
}

export function validateVehicleEventData(event, directions = null) {
  if (!isPlainObject(event)) throw new InvalidVehicleEventError('Vehicle event data must be an object.');
  requireTrimmedString(event.eventId, 'eventId must be non-empty.', InvalidVehicleEventError);
  requireTrimmedString(event.externalVehicleId, 'externalVehicleId must be non-empty.',
    InvalidVehicleEventError);
  requireTrimmedString(event.vehicleType, 'vehicleType must be non-empty.',
    InvalidVehicleEventError);
  requireTrimmedString(event.direction, 'direction must be non-empty.', InvalidVehicleEventError);
  if (!Object.values(VEHICLE_EVENT_TYPES).includes(event.eventType)) {
    throw new InvalidVehicleEventError(`Unsupported vehicle event type: ${String(event.eventType)}`);
  }
  if (!Number.isInteger(event.sequenceNo) || event.sequenceNo < 0) {
    throw new InvalidVehicleEventError('sequenceNo must be a non-negative integer.');
  }
  if (parseValidTimestamp(event.eventTimestamp) == null) {
    throw new InvalidVehicleEventError('eventTimestamp must be a valid timestamp.');
  }
  if (event.junctionId == null ||
      isPlainObject(event.junctionId) ||
      Array.isArray(event.junctionId)) {
    throw new InvalidVehicleEventError('junctionId is required.');
  }
  if (event.vehicleId != null &&
      (isPlainObject(event.vehicleId) || Array.isArray(event.vehicleId))) {
    throw new InvalidVehicleEventError('vehicleId must be a valid identifier when present.');
  }
  if (directions !== null) {
    validateDirectionsAndAxes(directions);
    const configuredDirection = directions.find((direction) =>
      direction.key === event.direction);
    if (!configuredDirection) {
      throw new InvalidVehicleEventError(
        `Unknown direction for junction: ${event.direction}`,
      );
    }
    if (configuredDirection.enabled === false) {
      throw new InvalidVehicleEventError(`Direction is disabled: ${event.direction}`);
    }
  }
  return true;
}

export function validateSchedulerConfiguration(config) {
  if (!isPlainObject(config)) {
    throw new InvalidDomainDataError('Scheduler configuration must be an object.');
  }
  const numericWeightFields = [
    'queueWeight',
    'priorityWeight',
    'waitingWeight',
  ];
  for (const field of numericWeightFields) {
    if (typeof config[field] !== 'number' ||
        !Number.isFinite(config[field]) ||
        config[field] < 0) {
      throw new InvalidDomainDataError(`${field} must be a non-negative finite number.`);
    }
  }
  const integerFields = [
    'starvationThresholdSeconds',
    'starvationBonus',
  ];
  for (const field of integerFields) {
    if (!Number.isInteger(config[field]) || config[field] < 0) {
      throw new InvalidDomainDataError(`${field} must be a non-negative integer.`);
    }
  }
  return true;
}

export function validateTransitionData(transition, directions = null) {
  if (!isPlainObject(transition)) {
    throw new InvalidTransitionOperationError('Transition data must be an object.');
  }
  requireTrimmedString(transition.transitionId, 'transitionId must be non-empty.',
    InvalidTransitionOperationError);
  if (transition.stageCommandId != null) {
    requireTrimmedString(transition.stageCommandId, 'stageCommandId must be non-empty.',
      InvalidTransitionOperationError);
  }
  requireTrimmedString(transition.targetAxis, 'targetAxis must be non-empty.',
    InvalidTransitionOperationError);
  if (!['YELLOW', 'ALL_RED', 'TARGET_GREEN'].includes(transition.stage)) {
    throw new InvalidTransitionOperationError(`Unsupported transition stage: ${String(transition.stage)}`);
  }
  if (directions !== null) {
    validateDirectionsAndAxes(directions);
    const configuredAxes = new Set(directions.map((direction) => direction.axis));
    if (!configuredAxes.has(transition.targetAxis)) {
      throw new InvalidTransitionOperationError(
        `Unknown target axis for junction: ${transition.targetAxis}`,
      );
    }
  }

  const acknowledgedAt = transition.stageAcknowledgedAt;
  const acknowledgedState = transition.stageAcknowledgedActualState;
  const acknowledged = acknowledgedAt != null || acknowledgedState != null;
  if (acknowledged && (acknowledgedAt == null || acknowledgedState == null)) {
    throw new InvalidTransitionOperationError(
      'stageAcknowledgedAt and stageAcknowledgedActualState must be set together.',
    );
  }
  if (acknowledged && transition.stageCommandId == null) {
    throw new InvalidTransitionOperationError(
      'Acknowledged stages require the matching stageCommandId.',
    );
  }
  if (acknowledged) {
    if (parseValidTimestamp(acknowledgedAt) == null) {
      throw new InvalidTransitionOperationError('stageAcknowledgedAt must be a valid timestamp.');
    }
    try {
      validateSignalState(acknowledgedState, directions);
    } catch (error) {
      if (error instanceof InvalidSignalStateError || error instanceof SafetyInvariantViolationError) {
        throw new InvalidTransitionOperationError(
          'Acknowledged actual state must be a complete and safe signal state.',
          { cause: error.code },
        );
      }
      throw error;
    }
  } else if (transition.stageAcknowledgedAt != null ||
             transition.stageAcknowledgedActualState != null ||
             transition.stageDeadline != null) {
    throw new InvalidTransitionOperationError(
      'Unacknowledged transitions cannot contain ACK evidence or a stage deadline.',
    );
  }
  if (transition.stageDeadline != null) {
    if (parseValidTimestamp(transition.stageDeadline) == null) {
      throw new InvalidTransitionOperationError('stageDeadline must be a valid timestamp.');
    }
  }
  if (transition.stage === 'YELLOW' && transition.minimumHoldDurationMs !== 5000) {
    throw new InvalidTransitionOperationError('YELLOW requires a 5000 ms minimum hold.');
  }
  if (transition.stage === 'ALL_RED' && transition.minimumHoldDurationMs !== 2000) {
    throw new InvalidTransitionOperationError('ALL_RED requires a 2000 ms minimum hold.');
  }
  if (transition.stage === 'TARGET_GREEN' && transition.stageDeadline != null) {
    throw new InvalidTransitionOperationError('TARGET_GREEN cannot have a clearance hold deadline.');
  }
  if (transition.expectedDesiredState != null) {
    try {
      validateSignalState(transition.expectedDesiredState, directions);
      if (acknowledged &&
          !signalStatesEqual(transition.expectedDesiredState, acknowledgedState)) {
        throw new InvalidTransitionOperationError(
          'Acknowledged actual state does not match the expected stage desired state.',
        );
      }
    } catch (error) {
      if (error instanceof InvalidTransitionOperationError) throw error;
      throw new InvalidTransitionOperationError(
        'expectedDesiredState must be a complete and safe signal state.',
      );
    }
  }
  if (acknowledged && ['YELLOW', 'ALL_RED'].includes(transition.stage)) {
    if (transition.stageDeadline == null) {
      throw new InvalidTransitionOperationError('Acknowledged stages require a stage deadline.');
    }
    const acknowledgedMs = parseValidTimestamp(acknowledgedAt);
    const deadlineMs = parseValidTimestamp(transition.stageDeadline);
    if (deadlineMs < acknowledgedMs + transition.minimumHoldDurationMs) {
      throw new InvalidTransitionOperationError(
        'stageDeadline cannot be earlier than ACK time plus the required minimum hold.',
      );
    }
    if (deadlineMs !== acknowledgedMs + transition.minimumHoldDurationMs) {
      throw new InvalidTransitionOperationError(
        'stageDeadline must equal ACK time plus the required minimum hold.',
      );
    }
  }
  return true;
}

export function validateJunctionConfiguration(junction) {
  if (!isPlainObject(junction)) {
    throw new InvalidJunctionConfigurationError('Junction configuration must be an object.');
  }
  requireTrimmedString(junction.code, 'Junction code must be non-empty.',
    InvalidJunctionConfigurationError);
  requireTrimmedString(junction.name, 'Junction name must be non-empty.',
    InvalidJunctionConfigurationError);
  validateDirectionsAndAxes(junction.directions);

  if (typeof junction.enabled !== 'boolean') {
    throw new InvalidJunctionConfigurationError('Junction enabled field must be a Boolean.');
  }
  if (!Object.values(TRAFFIC_MODES).includes(junction.mode)) {
    throw new InvalidJunctionConfigurationError(`Unsupported junction mode: ${String(junction.mode)}`);
  }
  if (!Object.values(CONTROLLER_STATUSES).includes(junction.controllerStatus)) {
    throw new InvalidJunctionConfigurationError('Unsupported controller status.');
  }
  requirePositiveInteger(junction.manualOverrideDurationMs,
    'manualOverrideDurationMs must be a positive integer.', InvalidJunctionConfigurationError);
  requirePositiveInteger(junction.controllerAckTimeoutMs,
    'controllerAckTimeoutMs must be a positive integer.', InvalidJunctionConfigurationError);
  if (!Number.isInteger(junction.version) || junction.version < 0) {
    throw new InvalidJunctionConfigurationError('Junction version must be a non-negative integer.');
  }
  validateSchedulerConfiguration(junction.schedulerConfig);

  if (junction.queues == null) {
    throw new InvalidJunctionConfigurationError('Junction queues are required.');
  }
  validateJunctionQueues(junction.queues, junction.directions);
  if (junction.desiredState == null || junction.actualState == null) {
    throw new InvalidJunctionConfigurationError(
      'Junction desiredState and actualState are required.',
    );
  }
  validateSignalState(junction.desiredState, junction.directions);
  validateSignalState(junction.actualState, junction.directions);
  if (junction.activeTransition != null) {
    validateTransitionData(junction.activeTransition, junction.directions);
  }
  return true;
}

export function validateVehicleTypeConfiguration(vehicleType) {
  if (!isPlainObject(vehicleType)) throw new InvalidDomainDataError('Vehicle type must be an object.');
  requireTrimmedString(vehicleType.key, 'Vehicle type key must be non-empty.');
  requireTrimmedString(vehicleType.displayName, 'Vehicle type displayName must be non-empty.');
  if (!Number.isInteger(vehicleType.priority) || vehicleType.priority < 0) {
    throw new InvalidDomainDataError('Vehicle type priority must be a non-negative integer.');
  }
  if (!Number.isInteger(vehicleType.preemptionLevel) ||
      vehicleType.preemptionLevel < 0 || vehicleType.preemptionLevel > 3) {
    throw new InvalidDomainDataError('preemptionLevel must be an integer from 0 through 3.');
  }
  if (typeof vehicleType.enabled !== 'boolean') {
    throw new InvalidDomainDataError('Vehicle type enabled field must be a Boolean.');
  }
  return true;
}

export function validateDomainOperation(operation) {
  requireTrimmedString(operation, 'Domain operation name must be non-empty.',
    InvalidDomainOperationError);
  return true;
}


