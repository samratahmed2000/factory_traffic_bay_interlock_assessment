import {
  CONTROLLER_STATUSES,
  SIGNAL_VALUES,
  TRAFFIC_MODES,
} from '../constants/domainConstants.js';
import { toObjectMap } from '../utils/domainUtils.js';
import {
  validateDirectionsAndAxes,
  validateSignalState,
} from '../validation/domainValidation.js';
import { signalStatesEqual } from '../utils/domainUtils.js';

export function getSchedulerGlobalBlockReason(junction) {
  if (!junction || typeof junction !== 'object') {
    return 'Junction state is malformed.';
  }
  if (junction.enabled !== true) return 'Junction is disabled.';
  if (junction.mode !== TRAFFIC_MODES.AUTOMATIC) {
    return `Junction mode is ${String(junction.mode)}; automatic scheduling is blocked.`;
  }
  if (junction.controllerStatus !== CONTROLLER_STATUSES.ONLINE) {
    return `Controller status is ${String(junction.controllerStatus)}; scheduling is blocked.`;
  }
  if (junction.activeTransition != null) {
    return 'An active transition prevents scheduling.';
  }
  if (junction.pendingControllerCommand != null) {
    return 'An unresolved controller command prevents scheduling.';
  }
  if (!junction.directions || !Array.isArray(junction.directions)) {
    return 'Junction direction configuration is missing.';
  }
  try {
    validateDirectionsAndAxes(junction.directions);
  } catch (error) {
    return error.message;
  }

  if (junction.actualState == null) {
    return 'Confirmed actual signal state is missing.';
  }
  if (junction.desiredState == null) {
    return 'Desired signal state is missing.';
  }
  const actualState = toObjectMap(junction.actualState);
  const desiredState = toObjectMap(junction.desiredState);
  if (!actualState) return 'Confirmed actual signal state is malformed.';
  if (!desiredState) return 'Desired signal state is missing.';
  try {
    validateSignalState(actualState, junction.directions);
    validateSignalState(desiredState, junction.directions);
  } catch (error) {
    return `Malformed signal state: ${error.message}`;
  }
  if (!signalStatesEqual(actualState, desiredState)) {
    return 'Desired and confirmed actual signal states diverge.';
  }
  if (Object.values(actualState).some((signal) =>
    ![SIGNAL_VALUES.RED, SIGNAL_VALUES.GREEN].includes(signal))) {
    return 'Confirmed actual signal state is unsafe or unknown.';
  }

  const greenAxes = new Set();
  for (const direction of junction.directions || []) {
    if (actualState[direction.key] === SIGNAL_VALUES.GREEN) {
      greenAxes.add(direction.axis);
    }
  }
  if (greenAxes.size > 1) {
    return 'Confirmed actual state contains conflicting greens.';
  }
  return null;
}

export function getDirectionEligibility(junction, direction) {
  const globalReason = getSchedulerGlobalBlockReason(junction);
  if (globalReason) return { eligible: false, reason: globalReason };
  if (!direction || typeof direction.key !== 'string' ||
      typeof direction.axis !== 'string') {
    return { eligible: false, reason: 'Direction configuration is malformed.' };
  }
  if (direction.enabled === false) {
    return { eligible: false, reason: 'Direction is disabled.' };
  }

  const actualState = toObjectMap(junction.actualState);
  const confirmedGreenDirections = (junction.directions || []).filter((configured) =>
    actualState[configured.key] === SIGNAL_VALUES.GREEN);
  if (confirmedGreenDirections.length > 1 &&
      confirmedGreenDirections.every((configured) =>
        configured.axis !== direction.axis)) {
    return {
      eligible: false,
      reason: 'Direction conflicts with the confirmed GREEN axis.',
    };
  }
  for (const configured of junction.directions || []) {
    // A confirmed GREEN direction that is disabled blocks candidate axes,
    // because it cannot safely participate in a transition even though the
    // actual signal state is known.
    if (actualState[configured.key] === SIGNAL_VALUES.GREEN &&
        configured.enabled === false &&
        configured.axis !== direction.axis) {
      return {
        eligible: false,
        reason: 'Direction conflicts with the currently confirmed GREEN axis.',
      };
    }
  }
  if (actualState[direction.key] === SIGNAL_VALUES.YELLOW) {
    return { eligible: false, reason: 'Direction has a currently unsafe YELLOW state.' };
  }
  return { eligible: true, reason: null };
}

