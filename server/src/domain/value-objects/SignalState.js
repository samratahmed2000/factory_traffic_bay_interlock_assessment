import { InvalidSignalStateError } from '../errors/domainErrors.js';
import { cloneSignalState } from '../utils/domainUtils.js';
import { validateDirectionsAndAxes, validateSignalValue } from '../validation/domainValidation.js';

export function createSignalState(directions, defaultSignal = 'RED') {
  validateDirectionsAndAxes(directions);
  validateSignalValue(defaultSignal);
  const state = {};
  for (const direction of directions) {
    if (!direction?.key) {
      throw new InvalidSignalStateError('Every configured direction requires a key.');
    }
    state[String(direction.key)] = defaultSignal;
  }
  return Object.freeze(cloneSignalState(state));
}
