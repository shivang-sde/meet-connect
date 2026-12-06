// ─────────────────────────────────────────────────────────────
// src/middleware/errorHandler.js  —  Global Error Handler
// ─────────────────────────────────────────────────────────────
// Express calls this when any middleware/route does:
//   next(err)  or  throw err
//
// It catches the error and sends a clean JSON response
// instead of crashing the server or leaking stack traces.
// ─────────────────────────────────────────────────────────────

function errorHandler(err, req, res, _next) {
  // Default to 500 if no status was set
  const statusCode = err.statusCode || 500;

  // In development, include the stack trace for debugging.
  // In production, hide it so attackers can't learn our internals.
  const response = {
    success: false,
    message: err.message || 'Internal server error',
  };

  if (process.env.NODE_ENV === 'development') {
    response.stack = err.stack;
  }

  console.error(`❌  [${req.method}] ${req.path} →`, err.message);

  res.status(statusCode).json(response);
}

/**
 * Custom error class so we can throw with a status code.
 *
 * USAGE:
 *   throw new AppError('User not found', 404);
 */
class AppError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'AppError';
  }
}

module.exports = { errorHandler, AppError };
