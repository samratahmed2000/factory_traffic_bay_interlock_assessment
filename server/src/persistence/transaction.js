import mongoose from 'mongoose';

export function isTransientTransactionError(error) {
  if (!error) return false;
  if (error.hasErrorLabel?.('TransientTransactionError')) return true;
  if (error.hasErrorLabel?.('UnknownTransactionCommitResult')) return true;
  return ['TransientTransactionError', 'UnknownTransactionCommitResult'].includes(error.codeName);
}

export async function runTransaction(work, options = {}) {
  const {
    maxCommitAttempts = 5,
    maxStartAttempts = 3,
  } = options;
  const session = await mongoose.startSession();

  try {
    let attempt = 0;
    let result;

    while (attempt < maxStartAttempts) {
      attempt += 1;
      try {
        await session.withTransaction(
          async () => {
            result = await work(session);
          },
          {
            readPreference: 'primary',
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
            maxCommitTimeMS: options.maxCommitTimeMS,
          },
        );
        return result;
      } catch (error) {
        if (!isTransientTransactionError(error) || attempt >= maxStartAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(100 * 2 ** (attempt - 1), 1000)));
      }
    }

    throw new Error(`MongoDB transaction exceeded ${maxCommitAttempts} commit attempts`);
  } finally {
    await session.endSession();
  }
}

export async function withTransaction(work, options) {
  return runTransaction(work, options);
}

export default runTransaction;
