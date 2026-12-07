import AppError from '../../utils/AppError.js';

const STATUS_CODE_MIN = 400;
const STATUS_CODE_MAX = 599;

export default function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    next(error);
    return;
  }

  const candidateStatusCode = Number.isInteger(error.statusCode)
    ? error.statusCode
    : Number.isInteger(error.status) && error.status >= STATUS_CODE_MIN
      ? error.status
      : 500;
  const safeStatusCode = candidateStatusCode >= STATUS_CODE_MIN && candidateStatusCode <= STATUS_CODE_MAX
    ? candidateStatusCode
    : 500;
  const isClientError = safeStatusCode < 500;
  const code = error instanceof AppError
    ? error.code
    : safeStatusCode === 400
      ? 'VALIDATION_ERROR'
      : safeStatusCode === 404
        ? 'NOT_FOUND'
        : 'INTERNAL_SERVER_ERROR';

  if (!isClientError) {
    console.error('Unhandled API error:', error);
  }

  res.status(safeStatusCode).json({
    success: false,
    data: null,
    error: {
      code,
      message: isClientError ? error.message || 'The request could not be processed.' : 'An unexpected error occurred.',
    },
  });
}
