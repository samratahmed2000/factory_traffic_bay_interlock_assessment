export class DomainError extends Error {
  constructor(message, code = 'DOMAIN_ERROR', details = null) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
  }
}

export class InvalidDomainDataError extends DomainError {
  constructor(message = 'Invalid domain data.', details = null) {
    super(message, 'INVALID_DOMAIN_DATA', details);
  }
}

export class InvalidJunctionConfigurationError extends DomainError {
  constructor(message = 'Invalid junction configuration.', details = null) {
    super(message, 'INVALID_JUNCTION_CONFIGURATION', details);
  }
}

export class InvalidSignalStateError extends DomainError {
  constructor(message = 'Invalid signal state.', details = null) {
    super(message, 'INVALID_SIGNAL_STATE', details);
  }
}

export class InvalidVehicleEventError extends DomainError {
  constructor(message = 'Invalid vehicle event data.', details = null) {
    super(message, 'INVALID_VEHICLE_EVENT', details);
  }
}

export class InvalidTransitionOperationError extends DomainError {
  constructor(message = 'Invalid transition operation.', details = null) {
    super(message, 'INVALID_TRANSITION_OPERATION', details);
  }
}

export class SafetyInvariantViolationError extends DomainError {
  constructor(message = 'A safety invariant was violated.', details = null) {
    super(message, 'SAFETY_INVARIANT_VIOLATION', details);
  }
}

export class InvalidDomainOperationError extends DomainError {
  constructor(message = 'Invalid domain operation.', details = null) {
    super(message, 'INVALID_DOMAIN_OPERATION', details);
  }
}

