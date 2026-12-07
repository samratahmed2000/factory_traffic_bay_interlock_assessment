import {
  CONTROLLER_STATUSES,
  SIGNAL_VALUES,
  TRAFFIC_MODES,
  TRANSITION_STAGES,
} from '../constants/domainConstants.js';
import {
  InvalidTransitionOperationError,
  SafetyInvariantViolationError,
  InvalidSignalStateError,
} from '../errors/domainErrors.js';
import {
  isPlainObject,
  normalizeDomainData,
  signalStatesEqual,
} from '../utils/domainUtils.js';
import {
  parseValidTimestamp as validTimestamp,
  validateDirectionsAndAxes,
  validateSignalState,
  validateTransitionData,
} from '../validation/domainValidation.js';

const YELLOW_HOLD_MS = 5000;
const ALL_RED_HOLD_MS = 2000;
const CLEARANCE_STAGES = new Set([
  TRANSITION_STAGES.YELLOW,
  TRANSITION_STAGES.ALL_RED,
]);

function asDate(milliseconds) {
  return new Date(milliseconds);
}

function result(outcome, status, state, data = {}) {
  return normalizeDomainData({
    outcome,
    accepted: outcome === 'ACCEPTED',
    status,
    state,
    commandRequest: null,
    reason: null,
    ...data,
  });
}

function accepted(state, status, data = {}) {
  return result('ACCEPTED', status, state, data);
}

function rejected(state, reason, status = 'REJECTED', data = {}) {
  return result('REJECTED', status, state, { reason, ...data });
}

function degraded(state, reason, data = {}) {
  return result('DEGRADED', 'DEGRADED', state, { reason, ...data });
}

function copyState(junction) {
  if (!isPlainObject(junction)) {
    throw new InvalidTransitionOperationError('Junction state must be a plain object.');
  }
  const state = normalizeDomainData(junction);
  if (!Object.values(TRAFFIC_MODES).includes(state.mode)) {
    throw new InvalidTransitionOperationError('Junction mode is invalid.');
  }
  if (!Object.values(CONTROLLER_STATUSES).includes(state.controllerStatus)) {
    throw new InvalidTransitionOperationError('Controller status is invalid.');
  }
  validateDirectionsAndAxes(state.directions);
  if (state.desiredState == null) {
    throw new InvalidTransitionOperationError('Junction desiredState is required.');
  }
  validateSignalState(state.desiredState, state.directions);
  if (state.actualState != null) {
    validateSignalState(state.actualState, state.directions);
  }
  if (state.activeTransition != null) {
    const transition = state.activeTransition;
    validateTransitionData(transition, state.directions);
    if (!Array.isArray(transition.completedStages) ||
        !Array.isArray(transition.departingDirections) ||
        !transition.departingDirections.length ||
        !state.directions.some((direction) => direction.axis === transition.fromAxis) ||
        transition.fromAxis === transition.targetAxis ||
        transition.departingDirections.some((key) =>
          !state.directions.some((direction) =>
            direction.key === key && direction.axis === transition.fromAxis))) {
      throw new InvalidTransitionOperationError(
        'Active transition is missing valid stage history or departing directions.',
      );
    }
    if (!isPlainObject(transition.expectedDesiredState)) {
      throw new InvalidTransitionOperationError(
        'Active transition requires its expected desired signal state.',
      );
    }
    validateSignalState(transition.expectedDesiredState, state.directions);
    if (!isPlainObject(transition.startingActualState)) {
      throw new InvalidTransitionOperationError(
        'Active transition requires its starting confirmed actual state.',
      );
    }
    validateSignalState(transition.startingActualState, state.directions);
    const startingGreenAxes = getGreenAxes(
      transition.startingActualState,
      state.directions,
    );
    const expectedDepartingDirections = state.directions
      .filter(({ axis, key }) => axis === transition.fromAxis &&
        transition.startingActualState[key] === SIGNAL_VALUES.GREEN)
      .map(({ key }) => key)
      .sort();
    const actualDepartingDirections = [...transition.departingDirections].sort();
    if (startingGreenAxes.length !== 1 ||
        startingGreenAxes[0] !== transition.fromAxis ||
        state.directions.some(({ key }) =>
          transition.startingActualState[key] !== SIGNAL_VALUES.RED &&
          transition.startingActualState[key] !== SIGNAL_VALUES.GREEN) ||
        expectedDepartingDirections.length === 0 ||
        !expectedDepartingDirections.every((key, index) =>
          actualDepartingDirections[index] === key) ||
        expectedDepartingDirections.length !== actualDepartingDirections.length) {
      throw new InvalidTransitionOperationError(
        'Transition must originate from one confirmed GREEN axis.',
      );
    }
    const expectedStageState = stageState(state, transition, transition.stage);
    if (!signalStatesEqual(transition.expectedDesiredState, expectedStageState) ||
        !signalStatesEqual(state.desiredState, expectedStageState) ||
        !validStageSequence(transition, state.directions)) {
      throw new InvalidTransitionOperationError(
        'Active transition state does not match its required clearance stage.',
      );
    }
    const acknowledged = transition.stageAcknowledgedAt != null;
    const pending = state.pendingControllerCommand;
    if (pending == null) {
      if (transition.stageCommandId == null && acknowledged) {
        throw new InvalidTransitionOperationError(
          'ACK evidence requires the command ID for the active stage.',
        );
      }
      if (transition.stageCommandId != null && !acknowledged) {
        throw new InvalidTransitionOperationError(
          'A bound stage command must be pending or ACK-confirmed.',
        );
      }
    } else if (transition.stageCommandId == null ||
        pending.commandId !== transition.stageCommandId ||
        pending.transitionId !== transition.transitionId ||
        pending.stage !== transition.stage ||
        !signalStatesEqual(pending.desiredState, expectedStageState) ||
        acknowledged) {
      throw new InvalidTransitionOperationError(
        'Pending controller command does not match the active transition stage.',
      );
    }
  }
  return state;
}

function hasKnownActualState(state) {
  return state.actualState != null && state.controllerStatus !== CONTROLLER_STATUSES.UNKNOWN;
}

function getGreenAxes(signalState, directions) {
  const axes = new Set();
  for (const direction of directions) {
    if (signalState[direction.key] === SIGNAL_VALUES.GREEN) axes.add(direction.axis);
  }
  return [...axes];
}

function allRedState(directions) {
  return Object.fromEntries(directions.map(({ key }) => [key, SIGNAL_VALUES.RED]));
}

function stateForAxis(directions, axis, signal) {
  return Object.fromEntries(directions.map(({ key, axis: directionAxis }) => [
    key,
    directionAxis === axis ? signal : SIGNAL_VALUES.RED,
  ]));
}

function stageState(state, transition, stage) {
  if (stage === TRANSITION_STAGES.YELLOW) {
    const desired = allRedState(state.directions);
    for (const key of transition.departingDirections) desired[key] = SIGNAL_VALUES.YELLOW;
    return desired;
  }
  if (stage === TRANSITION_STAGES.ALL_RED) return allRedState(state.directions);
  if (stage === TRANSITION_STAGES.TARGET_GREEN) {
    return stateForAxis(state.directions, transition.targetAxis, SIGNAL_VALUES.GREEN);
  }
  throw new InvalidTransitionOperationError(`Unsupported transition stage: ${String(stage)}`);
}

function makeCommandRequest(junction, transition, desiredSignalState) {
  return {
    commandId: null,
    junctionId: junction.junctionId ?? junction.id ?? null,
    transitionId: transition.transitionId,
    stage: transition.stage,
    targetAxis: transition.targetAxis,
    desiredSignalState: normalizeDomainData(desiredSignalState),
    correlation: {
      transitionId: transition.transitionId,
      stage: transition.stage,
    },
    requiredMinimumHoldDurationMs: transition.minimumHoldDurationMs,
  };
}

function setDegraded(state, reason, outcome, details = {}) {
  const updated = normalizeDomainData(state);
  const existingEvidence = state.controllerFailureEvidence ?? [];
  if (!Array.isArray(existingEvidence)) {
    throw new InvalidTransitionOperationError(
      'controllerFailureEvidence must be an array when present.',
    );
  }
  updated.mode = TRAFFIC_MODES.DEGRADED;
  if (outcome === 'OFFLINE') updated.controllerStatus = CONTROLLER_STATUSES.OFFLINE;
  else updated.controllerStatus = CONTROLLER_STATUSES.DEGRADED;
  const evidence = {
    outcome,
    reason,
    ...normalizeDomainData(details),
  };
  updated.lastControllerOutcome = evidence;
  updated.controllerFailureEvidence = [...existingEvidence, evidence];
  return updated;
}

function failSafe(state, reason, outcome, details = {}) {
  const updated = setDegraded(state, reason, outcome, details);
  return degraded(updated, reason, {
    controllerOutcome: outcome,
    failureEvidence: updated.lastControllerOutcome,
  });
}

function matchesCurrentCommandIdentity(state, response) {
  const transition = state.activeTransition;
  const command = state.pendingControllerCommand;
  if (transition == null || command == null) return false;
  return response.transitionId === transition.transitionId &&
    response.transitionId === command.transitionId &&
    response.stage === transition.stage &&
    response.stage === command.stage &&
    typeof response.commandId === 'string' &&
    response.commandId === transition.stageCommandId &&
    response.commandId === command.commandId;
}

function matchingDispatchedCommand(state, response) {
  const command = state.pendingControllerCommand;
  return matchesCurrentCommandIdentity(state, response) &&
    command.status === 'DISPATCHED' &&
    validTimestamp(command.dispatchedAt) != null;
}

function validStageSequence(transition, directions) {
  if (!Array.isArray(transition.completedStages)) return false;
  const expected = transition.stage === TRANSITION_STAGES.YELLOW
    ? []
    : transition.stage === TRANSITION_STAGES.ALL_RED
      ? [{ stage: TRANSITION_STAGES.YELLOW, duration: YELLOW_HOLD_MS }]
      : transition.stage === TRANSITION_STAGES.TARGET_GREEN
        ? [
          { stage: TRANSITION_STAGES.YELLOW, duration: YELLOW_HOLD_MS },
          { stage: TRANSITION_STAGES.ALL_RED, duration: ALL_RED_HOLD_MS },
        ]
        : null;
  if (expected == null || transition.completedStages.length !== expected.length) return false;
  return transition.completedStages.every((completed, index) => {
    if (!isPlainObject(completed) || !isPlainObject(completed.actualState) ||
        !isPlainObject(completed.expectedDesiredState)) return false;
    const acknowledgedAt = validTimestamp(completed.acknowledgedAt);
    if (completed.stage !== expected[index].stage ||
        completed.minimumHoldDurationMs !== expected[index].duration ||
        typeof completed.commandId !== 'string' ||
        completed.commandId.length === 0 ||
        acknowledgedAt == null ||
        validTimestamp(completed.deadline) !== acknowledgedAt + expected[index].duration) {
      return false;
    }
    try {
      const expectedStageState = stageState(
        { directions },
        transition,
        completed.stage,
      );
      return signalStatesEqual(completed.expectedDesiredState, expectedStageState) &&
        signalStatesEqual(completed.actualState, expectedStageState);
    } catch (error) {
      if (error instanceof InvalidSignalStateError ||
          error instanceof SafetyInvariantViolationError) return false;
      throw error;
    }
  });
}

function validAcknowledgedStageEvidence(state, transition) {
  const lastOutcome = state.lastControllerOutcome;
  if (!(transition.stageCommandId != null &&
    state.pendingControllerCommand == null &&
    state.actualState != null &&
    lastOutcome?.outcome === 'ACK' &&
    lastOutcome.commandId === transition.stageCommandId &&
    validTimestamp(lastOutcome.acknowledgedAt) ===
      validTimestamp(transition.stageAcknowledgedAt) &&
    isPlainObject(lastOutcome.acknowledgedActualState))) return false;
  try {
    return signalStatesEqual(
      lastOutcome.acknowledgedActualState,
      transition.stageAcknowledgedActualState,
    ) && signalStatesEqual(state.actualState, transition.stageAcknowledgedActualState);
  } catch (error) {
    if (error instanceof InvalidSignalStateError ||
        error instanceof SafetyInvariantViolationError) return false;
    throw error;
  }
}

function validateCompletedStages(transition, directions) {
  return transition.stage === TRANSITION_STAGES.TARGET_GREEN &&
    validStageSequence(transition, directions);
}

function nextStage(currentStage) {
  if (currentStage === TRANSITION_STAGES.YELLOW) return TRANSITION_STAGES.ALL_RED;
  if (currentStage === TRANSITION_STAGES.ALL_RED) return TRANSITION_STAGES.TARGET_GREEN;
  return null;
}

function clearStageAcknowledgement(transition) {
  return {
    ...transition,
    stageCommandId: null,
    stageAcknowledgedAt: null,
    stageAcknowledgedActualState: null,
    stageDeadline: null,
  };
}

function advanceToStage(state, stage, now) {
  const prior = state.activeTransition;
  const completedStages = [
    ...(prior.completedStages || []),
    {
      stage: prior.stage,
      commandId: prior.stageCommandId,
      acknowledgedAt: prior.stageAcknowledgedAt,
      deadline: prior.stageDeadline,
      minimumHoldDurationMs: prior.minimumHoldDurationMs,
      actualState: state.actualState,
      expectedDesiredState: prior.expectedDesiredState,
    },
  ];
  const transition = {
    ...clearStageAcknowledgement(prior),
    stage,
    completedStages,
    stageStartedAt: asDate(now),
    minimumHoldDurationMs: stage === TRANSITION_STAGES.YELLOW
      ? YELLOW_HOLD_MS
      : stage === TRANSITION_STAGES.ALL_RED
        ? ALL_RED_HOLD_MS
        : null,
  };
  const desiredState = stageState(state, transition, stage);
  transition.expectedDesiredState = normalizeDomainData(desiredState);
  const updated = normalizeDomainData(state);
  updated.desiredState = desiredState;
  updated.activeTransition = transition;
  updated.pendingControllerCommand = null;
  return {
    state: updated,
    commandRequest: makeCommandRequest(state, transition, desiredState),
  };
}

function applyAcknowledgedStage(state, acknowledgement, acknowledgedAt, actualState) {
  const transition = {
    ...state.activeTransition,
    stageAcknowledgedAt: asDate(acknowledgedAt),
    stageAcknowledgedActualState: normalizeDomainData(actualState),
    stageDeadline: CLEARANCE_STAGES.has(state.activeTransition.stage)
      ? asDate(acknowledgedAt + state.activeTransition.minimumHoldDurationMs)
      : null,
  };
  const updated = normalizeDomainData(state);
  updated.actualState = normalizeDomainData(actualState);
  updated.controllerStatus = CONTROLLER_STATUSES.ONLINE;
  updated.activeTransition = transition;
  updated.pendingControllerCommand = null;
  updated.lastControllerOutcome = {
    outcome: 'ACK',
    commandId: acknowledgement.commandId,
    acknowledgedAt: asDate(acknowledgedAt),
    acknowledgedActualState: normalizeDomainData(actualState),
  };
  updated.lastControllerOutcome.acknowledgedAt = asDate(acknowledgedAt);
  return updated;
}

export function startTransition(junction, {
  transitionId,
  targetAxis,
} = {}) {
  const state = copyState(junction);
  if (typeof transitionId !== 'string' || transitionId.trim().length === 0) {
    throw new InvalidTransitionOperationError('transitionId must be non-empty.');
  }
  if (typeof targetAxis !== 'string' || targetAxis.trim().length === 0 ||
      !state.directions.some((direction) => direction.axis === targetAxis)) {
    throw new InvalidTransitionOperationError('targetAxis must be configured for this junction.');
  }
  if (state.activeTransition != null || state.pendingControllerCommand != null) {
    return rejected(state, 'A transition or controller command is already active.');
  }
  if (!hasKnownActualState(state)) {
    return failSafe(state, 'Actual signal state is unknown.', 'UNKNOWN');
  }
  if (state.controllerStatus !== CONTROLLER_STATUSES.ONLINE ||
      state.mode === TRAFFIC_MODES.DEGRADED) {
    const outcome = state.controllerStatus === CONTROLLER_STATUSES.OFFLINE
      ? 'OFFLINE'
      : 'UNCERTAIN';
    return failSafe(state, 'Controller state is not safe for a new transition.', outcome);
  }
  if (!signalStatesEqual(state.desiredState, state.actualState)) {
    return failSafe(state, 'Desired and actual signal states diverge.', 'DIVERGENCE', {
      desiredState: state.desiredState,
      actualState: state.actualState,
    });
  }

  const greenAxes = getGreenAxes(state.actualState, state.directions);
  if (greenAxes.length !== 1) {
    return rejected(state, 'A transition requires exactly one confirmed GREEN axis.');
  }
  const fromAxis = greenAxes[0];
  if (fromAxis === targetAxis) {
    return rejected(state, 'Target axis is already GREEN.');
  }
  const unexpectedActual = state.directions.some(({ key }) =>
    state.actualState[key] !== SIGNAL_VALUES.RED &&
    state.actualState[key] !== SIGNAL_VALUES.GREEN);
  if (unexpectedActual) {
    return failSafe(state, 'Actual signal state is not a stable GREEN stage.', 'UNCERTAIN');
  }
  const departingDirections = state.directions
    .filter(({ axis, key }) => axis === fromAxis &&
      state.actualState[key] === SIGNAL_VALUES.GREEN)
    .map(({ key }) => key);
  const transition = {
    transitionId,
    stage: TRANSITION_STAGES.YELLOW,
    fromAxis,
    targetAxis,
    departingDirections,
    stageCommandId: null,
    stageAcknowledgedAt: null,
    stageAcknowledgedActualState: null,
    minimumHoldDurationMs: YELLOW_HOLD_MS,
    stageDeadline: null,
    stageStartedAt: null,
    completedStages: [],
    startingActualState: normalizeDomainData(state.actualState),
    expectedDesiredState: null,
    originatingMode: state.mode,
  };
  const desiredState = stageState(state, transition, TRANSITION_STAGES.YELLOW);
  transition.expectedDesiredState = normalizeDomainData(desiredState);
  const updated = normalizeDomainData(state);
  updated.desiredState = desiredState;
  updated.activeTransition = transition;
  updated.pendingControllerCommand = null;
  return accepted(updated, 'TRANSITION_STARTED', {
    commandRequest: makeCommandRequest(state, transition, desiredState),
  });
}

export function bindStageCommandId(junction, {
  transitionId,
  stage,
  commandId,
} = {}) {
  const state = copyState(junction);
  const transition = state.activeTransition;
  if (transition == null || transition.transitionId !== transitionId ||
      transition.stage !== stage) {
    return rejected(state, 'Transition stage is stale or does not match.');
  }
  if (!validStageSequence(transition, state.directions)) {
    return rejected(state, 'A prior required transition stage has not completed.');
  }
  if (state.mode === TRAFFIC_MODES.DEGRADED ||
      state.controllerStatus !== CONTROLLER_STATUSES.ONLINE) {
    const outcome = state.controllerStatus === CONTROLLER_STATUSES.OFFLINE
      ? 'OFFLINE'
      : 'UNCERTAIN';
    return failSafe(state, 'Controller state is not safe for command binding.', outcome);
  }
  if (!hasKnownActualState(state)) {
    return failSafe(state, 'Actual signal state is unknown.', 'UNKNOWN');
  }
  const expectedActual = transition.stage === TRANSITION_STAGES.YELLOW
    ? transition.startingActualState
    : transition.completedStages[transition.completedStages.length - 1]?.actualState;
  if (!isPlainObject(expectedActual) ||
      !signalStatesEqual(state.actualState, expectedActual) ||
      !signalStatesEqual(state.desiredState, transition.expectedDesiredState)) {
    return failSafe(state, 'Signal state changed before the stage command was bound.', 'DIVERGENCE', {
      expectedActualState: expectedActual ?? null,
      actualState: state.actualState,
    });
  }
  if (transition.stageCommandId != null || state.pendingControllerCommand != null) {
    return rejected(state, 'A command is already bound to this transition stage.');
  }
  if (typeof commandId !== 'string' || commandId.trim().length === 0) {
    throw new InvalidTransitionOperationError(
      'commandId must be assigned by the persistence/Outbox boundary.',
    );
  }
  if ((transition.completedStages || []).some((completed) =>
    completed.commandId === commandId)) {
    return rejected(state, 'A completed stage command ID cannot be reused.');
  }
  const updated = normalizeDomainData(state);
  updated.activeTransition.stageCommandId = commandId;
  updated.pendingControllerCommand = {
    commandId,
    transitionId,
    stage,
    desiredState: normalizeDomainData(transition.expectedDesiredState),
    status: 'PENDING',
    dispatchedAt: null,
    ackDeadline: null,
  };
  return accepted(updated, 'COMMAND_BOUND', {
    commandRequest: {
      ...makeCommandRequest(state, transition, transition.expectedDesiredState),
      commandId,
    },
  });
}

export function recordCommandDispatched(junction, {
  transitionId,
  stage,
  commandId,
  dispatchedAt,
  ackDeadline = null,
} = {}) {
  const state = copyState(junction);
  const time = validTimestamp(dispatchedAt);
  if (time == null) return rejected(state, 'Dispatch timestamp is invalid.');
  if (!matchesCurrentCommandIdentity(state, { transitionId, stage, commandId }) ||
      !['PENDING', 'DISPATCHED'].includes(state.pendingControllerCommand.status)) {
    return rejected(state, 'Dispatch response does not match the active stage command.');
  }
  const stageStartedAt = validTimestamp(state.activeTransition.stageStartedAt);
  if (stageStartedAt != null && time < stageStartedAt) {
    return rejected(state, 'Dispatch timestamp precedes the active stage.');
  }
  const ackDeadlineMs = ackDeadline == null ? null : validTimestamp(ackDeadline);
  if (ackDeadline != null &&
      (ackDeadlineMs == null || ackDeadlineMs <= time)) {
    return rejected(state, 'Command acknowledgement deadline is invalid.');
  }
  const updated = normalizeDomainData(state);
  updated.pendingControllerCommand.status = 'DISPATCHED';
  const existingDispatchAt = validTimestamp(updated.pendingControllerCommand.dispatchedAt);
  updated.pendingControllerCommand.dispatchedAt = asDate(
    existingDispatchAt == null ? time : Math.min(existingDispatchAt, time),
  );
  if (ackDeadlineMs != null) {
    updated.pendingControllerCommand.ackDeadline = asDate(ackDeadlineMs);
  }
  return accepted(updated, 'COMMAND_DISPATCHED');
}

export function processControllerAck(junction, acknowledgement) {
  const state = copyState(junction);
  if (!isPlainObject(acknowledgement)) {
    return rejected(state, 'Controller response must be an object.');
  }
  const outcome = acknowledgement.outcome ?? acknowledgement.status;
  if (!['ACK', 'NACK', 'OFFLINE', 'TIMEOUT'].includes(outcome)) {
    return rejected(state, 'Controller response outcome is unsupported.');
  }
  if (state.mode === TRAFFIC_MODES.DEGRADED ||
      state.controllerStatus !== CONTROLLER_STATUSES.ONLINE) {
    return rejected(state, 'Controller feedback requires explicit recovery or reconciliation.');
  }
  if (!matchingDispatchedCommand(state, acknowledgement)) {
    return rejected(state, 'Controller response requires matching dispatched-command evidence.');
  }
  if (!validStageSequence(state.activeTransition, state.directions)) {
    return rejected(state, 'Controller response is for an out-of-sequence stage.');
  }
  if (state.activeTransition.stage === TRANSITION_STAGES.TARGET_GREEN &&
      !validateCompletedStages(state.activeTransition, state.directions)) {
    return rejected(state, 'Target GREEN lacks completed clearance-stage evidence.');
  }

  if (outcome !== 'ACK') {
    const reason = acknowledgement.reason || `Controller reported ${outcome}.`;
    const updated = setDegraded(state, reason, outcome, {
      transitionId: acknowledgement.transitionId,
      stage: acknowledgement.stage,
      commandId: acknowledgement.commandId,
      reportedAt: acknowledgement.timestamp ?? acknowledgement.acknowledgedAt ?? null,
      reportedDesiredState: acknowledgement.desiredState ?? null,
      reportedActualState: acknowledgement.actualState ?? null,
    });
    return degraded(updated, reason, {
      controllerOutcome: outcome,
      failureEvidence: updated.lastControllerOutcome,
    });
  }

  const timestampValue = acknowledgement.acknowledgedAt ?? acknowledgement.timestamp;
  const acknowledgedAt = validTimestamp(timestampValue);
  if (acknowledgedAt == null) {
    return rejected(state, 'ACK timestamp is invalid.');
  }
  const pendingCommand = state.pendingControllerCommand;
  const dispatchedAt = validTimestamp(pendingCommand.dispatchedAt);
  if (dispatchedAt != null && acknowledgedAt < dispatchedAt) {
    return rejected(state, 'ACK timestamp precedes command dispatch.');
  }
  const ackDeadline = validTimestamp(pendingCommand.ackDeadline);
  if (ackDeadline != null && acknowledgedAt > ackDeadline) {
    return failSafe(state, 'ACK arrived after the command acknowledgement deadline.', 'STALE', {
      commandId: acknowledgement.commandId,
      acknowledgedAt: asDate(acknowledgedAt),
      ackDeadline: asDate(ackDeadline),
    });
  }
  const nowValue = acknowledgement.now;
  if (nowValue != null) {
    const now = validTimestamp(nowValue);
    if (now == null) return rejected(state, 'Current time is invalid.');
    if (acknowledgedAt > now) return rejected(state, 'ACK timestamp is in the future.');
  }
  const stageStartedAt = validTimestamp(state.activeTransition.stageStartedAt);
  if (stageStartedAt != null && acknowledgedAt < stageStartedAt) {
    return rejected(state, 'ACK timestamp precedes the active stage.');
  }

  const expectedState = state.activeTransition.expectedDesiredState;
  let desiredStateMatches = false;
  if (acknowledgement.desiredState == null) {
    desiredStateMatches = signalStatesEqual(pendingCommand.desiredState, expectedState);
  } else if (isPlainObject(acknowledgement.desiredState)) {
    try {
      desiredStateMatches = signalStatesEqual(acknowledgement.desiredState, expectedState) &&
        signalStatesEqual(pendingCommand.desiredState, expectedState);
    } catch (error) {
      if (!(error instanceof InvalidSignalStateError ||
            error instanceof SafetyInvariantViolationError)) throw error;
    }
  }
  if (!desiredStateMatches) {
    return failSafe(state, 'ACK desired state does not match the current stage.', 'DIVERGENCE', {
      commandId: acknowledgement.commandId,
      reportedDesiredState: acknowledgement.desiredState ?? null,
    });
  }

  try {
    validateSignalState(acknowledgement.actualState, state.directions);
  } catch (error) {
    if (!(error instanceof InvalidSignalStateError ||
          error instanceof SafetyInvariantViolationError)) throw error;
    return failSafe(state, 'Controller ACK reported an invalid or unsafe actual state.', 'UNSAFE_ACK', {
      commandId: acknowledgement.commandId,
      reportedActualState: acknowledgement.actualState ?? null,
    });
  }
  if (!signalStatesEqual(acknowledgement.actualState, expectedState)) {
    return failSafe(state, 'Controller ACK actual state does not match the requested stage.', 'DIVERGENCE', {
      commandId: acknowledgement.commandId,
      reportedActualState: acknowledgement.actualState,
      expectedActualState: expectedState,
    });
  }

  const updated = applyAcknowledgedStage(
    state,
    acknowledgement,
    acknowledgedAt,
    acknowledgement.actualState,
  );
  if (updated.activeTransition.stage === TRANSITION_STAGES.TARGET_GREEN) {
    return completeTransition(updated, { transitionId: updated.activeTransition.transitionId });
  }
  return accepted(updated, 'STAGE_ACKNOWLEDGED', {
    stageDeadline: updated.activeTransition.stageDeadline,
  });
}

export function evaluateTransition(junction, {
  transitionId,
  stage,
  now,
} = {}) {
  const state = copyState(junction);
  const current = state.activeTransition;
  if (current == null || current.transitionId !== transitionId || current.stage !== stage) {
    return rejected(state, 'Transition stage is stale or does not match.');
  }
  if (state.mode === TRAFFIC_MODES.DEGRADED) {
    return failSafe(state, 'Degraded junctions cannot advance a transition.', 'UNCERTAIN');
  }
  if (!CLEARANCE_STAGES.has(current.stage)) {
    return rejected(state, 'Only ACK-confirmed clearance stages can advance.');
  }
  if (current.stageAcknowledgedAt == null ||
      current.stageAcknowledgedActualState == null ||
      current.stageDeadline == null) {
    return rejected(state, 'A matching ACK is required before stage advancement.', 'AWAITING_ACK');
  }
  if (!hasKnownActualState(state) ||
      state.controllerStatus !== CONTROLLER_STATUSES.ONLINE) {
    const outcome = state.controllerStatus === CONTROLLER_STATUSES.OFFLINE
      ? 'OFFLINE'
      : 'UNCERTAIN';
    return failSafe(state, 'ACK-confirmed actual state is unknown or controller is uncertain.', outcome);
  }
  if (!validStageSequence(current, state.directions) ||
      !validAcknowledgedStageEvidence(state, current)) {
    return rejected(state, 'The current stage lacks matching ACK evidence.');
  }
  if (
      !signalStatesEqual(state.actualState, current.stageAcknowledgedActualState) ||
      !signalStatesEqual(state.actualState, current.expectedDesiredState)) {
    return failSafe(state, 'ACK-confirmed actual state is unknown or no longer safe.', 'UNCERTAIN');
  }
  const nowMs = validTimestamp(now);
  if (nowMs == null) return rejected(state, 'Current time is invalid.');
  const deadlineMs = validTimestamp(current.stageDeadline);
  if (deadlineMs == null) {
    throw new InvalidTransitionOperationError('ACK-confirmed stage has an invalid deadline.');
  }
  if (nowMs < deadlineMs) {
    return accepted(state, 'HOLD_PENDING', { stageDeadline: current.stageDeadline });
  }
  const followingStage = nextStage(current.stage);
  if (followingStage == null) {
    throw new InvalidTransitionOperationError('No following stage exists for this transition.');
  }
  const next = advanceToStage(state, followingStage, nowMs);
  return accepted(next.state, 'STAGE_ADVANCED', { commandRequest: next.commandRequest });
}

export function completeTransition(junction, { transitionId } = {}) {
  const state = copyState(junction);
  const transition = state.activeTransition;
  if (!hasKnownActualState(state)) {
    return failSafe(state, 'Actual signal state is unknown during transition completion.', 'UNKNOWN');
  }
  if (transition == null || transition.transitionId !== transitionId ||
      transition.stage !== TRANSITION_STAGES.TARGET_GREEN ||
      transition.stageAcknowledgedAt == null ||
      transition.stageAcknowledgedActualState == null ||
      !validateCompletedStages(transition, state.directions) ||
      !validAcknowledgedStageEvidence(state, transition) ||
      state.pendingControllerCommand != null ||
      !hasKnownActualState(state) ||
      !signalStatesEqual(state.actualState, transition.expectedDesiredState) ||
      !signalStatesEqual(state.desiredState, transition.expectedDesiredState) ||
      !signalStatesEqual(state.actualState, transition.stageAcknowledgedActualState) ||
      state.controllerStatus !== CONTROLLER_STATUSES.ONLINE ||
      state.mode === TRAFFIC_MODES.DEGRADED) {
    return rejected(state, 'Target GREEN is not confirmed for this active transition.');
  }
  const updated = normalizeDomainData(state);
  updated.activeTransition = null;
  updated.pendingControllerCommand = null;
  updated.mode = transition.originatingMode || TRAFFIC_MODES.AUTOMATIC;
  return accepted(updated, 'TRANSITION_COMPLETED');
}

export function reconcileControllerRecovery(junction, {
  actualState,
  controllerStatus,
  reconciledAt,
} = {}) {
  const state = copyState(junction);
  const reconciledAtMs = validTimestamp(reconciledAt);
  if (reconciledAtMs == null) {
    return rejected(state, 'Controller reconciliation timestamp is invalid.');
  }
  if (controllerStatus !== CONTROLLER_STATUSES.ONLINE) {
    return rejected(state, 'Recovery requires an explicit ONLINE controller confirmation.');
  }
  if (state.mode !== TRAFFIC_MODES.DEGRADED &&
      state.controllerStatus === CONTROLLER_STATUSES.ONLINE) {
    return rejected(state, 'Explicit recovery is only valid for a degraded controller state.');
  }
  const transition = state.activeTransition;
  const pendingCommand = state.pendingControllerCommand;
  if (transition == null || pendingCommand == null ||
      !['PENDING', 'DISPATCHED'].includes(pendingCommand.status) ||
      pendingCommand.commandId !== transition.stageCommandId ||
      transition.stageAcknowledgedAt != null) {
    return rejected(state, 'No retryable active stage command is available for recovery.');
  }
  try {
    validateSignalState(actualState, state.directions);
  } catch (error) {
    if (!(error instanceof InvalidSignalStateError ||
          error instanceof SafetyInvariantViolationError)) throw error;
    return failSafe(state, 'Reconciliation reported an invalid or unsafe actual state.',
      'UNSAFE_RECONCILIATION', { reportedActualState: actualState ?? null });
  }
  const expectedActual = transition.stage === TRANSITION_STAGES.YELLOW
    ? transition.startingActualState
    : transition.completedStages[transition.completedStages.length - 1]?.actualState;
  if (!isPlainObject(expectedActual) || !signalStatesEqual(actualState, expectedActual)) {
    return failSafe(state, 'Reconciled actual state does not match the pre-command safe state.',
      'DIVERGENCE', {
        commandId: pendingCommand.commandId,
        reportedActualState: actualState,
        expectedActualState: expectedActual ?? null,
      });
  }

  const updated = normalizeDomainData(state);
  updated.actualState = normalizeDomainData(actualState);
  updated.controllerStatus = CONTROLLER_STATUSES.ONLINE;
  updated.mode = transition.originatingMode || TRAFFIC_MODES.AUTOMATIC;
  updated.lastControllerOutcome = {
    outcome: 'RECONCILED',
    commandId: pendingCommand.commandId,
    reconciledAt: asDate(reconciledAtMs),
    actualState: normalizeDomainData(actualState),
  };
  return accepted(updated, 'CONTROLLER_RECONCILED');
}

export function reconcileDesiredActualState(junction) {
  const state = copyState(junction);
  let outcome;
  if (state.controllerStatus === CONTROLLER_STATUSES.OFFLINE) outcome = 'CONTROLLER_OFFLINE';
  else if (state.controllerStatus === CONTROLLER_STATUSES.UNKNOWN || state.actualState == null) {
    outcome = 'ACTUAL_UNKNOWN';
  } else if (state.controllerStatus === CONTROLLER_STATUSES.DEGRADED) {
    outcome = 'CONTROLLER_DEGRADED';
  } else if (state.pendingControllerCommand != null &&
      state.pendingControllerCommand.status !== 'ACKNOWLEDGED') {
    outcome = 'COMMAND_UNRESOLVED';
  } else if (!signalStatesEqual(state.desiredState, state.actualState)) outcome = 'DIVERGED';
  else outcome = 'MATCH';

  return normalizeDomainData({
    outcome,
    matches: outcome === 'MATCH',
    desiredState: state.desiredState,
    actualState: state.actualState,
    controllerStatus: state.controllerStatus,
    pendingControllerCommand: state.pendingControllerCommand,
  });
}

export function reconcileJunctionState(junction) {
  const state = copyState(junction);
  const reconciliation = reconcileDesiredActualState(state);
  if (reconciliation.outcome === 'MATCH') {
    return accepted(state, reconciliation.outcome, { reconciliation });
  }
  if (reconciliation.outcome === 'COMMAND_UNRESOLVED' &&
      state.pendingControllerCommand?.status !== 'FAILED') {
    return accepted(state, reconciliation.outcome, { reconciliation });
  }
  const updated = normalizeDomainData(state);
  updated.mode = TRAFFIC_MODES.DEGRADED;
  if (reconciliation.outcome === 'DIVERGED' ||
      (reconciliation.outcome === 'COMMAND_UNRESOLVED' &&
       state.pendingControllerCommand?.status === 'FAILED')) {
    if (state.controllerStatus !== CONTROLLER_STATUSES.OFFLINE) {
      updated.controllerStatus = CONTROLLER_STATUSES.DEGRADED;
    }
  }
  return degraded(updated, reconciliation.outcome, { reconciliation });
}
