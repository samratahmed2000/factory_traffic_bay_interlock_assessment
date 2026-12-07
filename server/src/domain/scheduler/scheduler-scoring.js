import { validateSchedulerConfiguration } from '../validation/domainValidation.js';
import { InvalidDomainDataError } from '../errors/domainErrors.js';

export function calculateSchedulerScore({
  queueSize,
  highestVehiclePriority,
  waitingSeconds,
  starvationBonus = 0,
}, schedulerConfig) {
  validateSchedulerConfiguration(schedulerConfig);
  if (!Number.isInteger(queueSize) || queueSize < 0) {
    throw new InvalidDomainDataError('queueSize must be a non-negative integer.');
  }
  if (!Number.isInteger(highestVehiclePriority) || highestVehiclePriority < 0) {
    throw new InvalidDomainDataError(
      'highestVehiclePriority must be a non-negative integer.',
    );
  }
  if (!Number.isFinite(waitingSeconds) || waitingSeconds < 0) {
    throw new InvalidDomainDataError('waitingSeconds must be a non-negative finite number.');
  }
  if (!Number.isFinite(starvationBonus) || starvationBonus < 0) {
    throw new InvalidDomainDataError('starvationBonus must be a non-negative finite number.');
  }

  const queueContribution = queueSize * schedulerConfig.queueWeight;
  const priorityContribution =
    highestVehiclePriority * schedulerConfig.priorityWeight;
  const waitingContribution =
    waitingSeconds * schedulerConfig.waitingWeight;
  return {
    score: queueContribution + priorityContribution +
      waitingContribution + starvationBonus,
    breakdown: {
      queueSize,
      queueContribution,
      highestVehiclePriority,
      priorityContribution,
      waitingSeconds,
      waitingContribution,
      starvationBonus,
    },
  };
}


