/**
 * Error Normalization & Formatting Utilities
 * Standardizes errors across all layers and formats safe HTTP error payloads.
 * @module core/errors/normalize
 */

const { WebspressoError } = require('./base');
const {
  HttpError,
  BadRequestError,
  PayloadTooLargeError,
} = require('./http');

const HTTP_TITLES = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/**
 * Get human-readable title for an HTTP status code
 * @param {number} status
 * @returns {string}
 */
function getStatusTitle(status) {
  return HTTP_TITLES[status] || (status >= 500 ? 'Internal Server Error' : 'Error');
}

/**
 * Validate and clamp a candidate HTTP error status code to the valid 400..599 integer range.
 * Non-HTTP or malformed values (< 400, > 599, NaN, non-integer, non-number) clamp to 500.
 * @param {unknown} status
 * @param {unknown} [statusCode]
 * @returns {{ status: number, clamped: boolean }}
 */
function resolveHttpErrorStatus(status, statusCode) {
  const candidate = status !== undefined ? status : statusCode;
  if (candidate === undefined) {
    return { status: 500, clamped: false };
  }
  if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599) {
    return { status: candidate, clamped: false };
  }
  if (
    status !== undefined &&
    typeof status !== 'number' &&
    typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 599
  ) {
    return { status: statusCode, clamped: false };
  }
  return { status: 500, clamped: true };
}

/**
 * Normalize any thrown value (Error, string, object, null) into a standardized HttpError or WebspressoError
 * @param {unknown} err - The raw thrown error
 * @param {boolean} [isDev=false] - Whether in development environment
 * @returns {HttpError|WebspressoError}
 */
function normalizeError(err, isDev = false) {
  // Handle nullish throws
  if (err === null || err === undefined) {
    return new HttpError(500, 'Internal Server Error', {
      expose: false,
    });
  }

  // If already a WebspressoError / HttpError
  if (err instanceof WebspressoError) {
    if (err.status !== undefined) {
      const { clamped } = resolveHttpErrorStatus(err.status);
      if (clamped) {
        const clampedErr = new HttpError(
          500,
          isDev ? (err.message || getStatusTitle(500)) : getStatusTitle(500),
          {
            code: err.code || 'INTERNAL_SERVER_ERROR',
            details: err.details,
            cause: err,
            headers: err.headers,
            expose: false,
          }
        );
        if (err.stack) clampedErr.stack = err.stack;
        if (err.route) clampedErr.route = err.route;
        if (err.method) clampedErr.method = err.method;
        if (err.source) clampedErr.source = err.source;
        if (err.module) clampedErr.module = err.module;
        if (err.phase) clampedErr.phase = err.phase;
        if (err.requestId) clampedErr.requestId = err.requestId;
        return clampedErr;
      }
    }
    return err;
  }

  // If standard JavaScript Error (TypeError, RangeError, standard Error)
  if (err instanceof Error) {
    const { status, clamped } = resolveHttpErrorStatus(err.status, err.statusCode);

    const isClientError = status < 500;
    const expose = clamped
      ? false
      : (typeof err.expose === 'boolean' ? err.expose : isClientError);

    // Body parser / payload limit error mapping (HTTP 413)
    if (status === 413 || err.type === 'entity.too.large' || err.type === 'parameters.too.many') {
      const code = err.code || (err.type === 'parameters.too.many' ? 'PARAMETERS_TOO_MANY' : 'PAYLOAD_TOO_LARGE');
      const details = err.details || (
        (err.limit !== undefined || err.length !== undefined || err.expected !== undefined)
          ? { limit: err.limit, length: err.length, expected: err.expected }
          : (err.type ? { type: err.type } : undefined)
      );
      const payloadErr = new PayloadTooLargeError(
        (expose || isDev) ? (err.message || getStatusTitle(413)) : getStatusTitle(413),
        {
          code,
          details,
          cause: err,
          headers: err.headers,
          expose,
        }
      );

      if (err.stack) payloadErr.stack = err.stack;
      if (err.route) payloadErr.route = err.route;
      if (err.method) payloadErr.method = err.method;
      if (err.source) payloadErr.source = err.source;
      if (err.module) payloadErr.module = err.module;
      if (err.phase) payloadErr.phase = err.phase;
      if (err.requestId) payloadErr.requestId = err.requestId;

      return payloadErr;
    }

    // Body parser JSON syntax error (HTTP 400)
    if (err.type === 'entity.parse.failed') {
      const badReqErr = new BadRequestError(
        (expose || isDev) ? (err.message || 'Invalid JSON payload') : 'Invalid JSON payload',
        {
          code: err.code || 'INVALID_JSON_PAYLOAD',
          details: err.details || { type: err.type },
          cause: err,
          headers: err.headers,
          expose: true,
        }
      );

      if (err.stack) badReqErr.stack = err.stack;
      if (err.route) badReqErr.route = err.route;
      if (err.method) badReqErr.method = err.method;
      if (err.source) badReqErr.source = err.source;
      if (err.module) badReqErr.module = err.module;
      if (err.phase) badReqErr.phase = err.phase;
      if (err.requestId) badReqErr.requestId = err.requestId;

      return badReqErr;
    }

    const httpErr = new HttpError(
      status,
      (expose || isDev) ? (err.message || getStatusTitle(status)) : getStatusTitle(status),
      {
        code: err.code || (status === 500 ? 'INTERNAL_SERVER_ERROR' : undefined),
        details: err.details,
        cause: err,
        headers: err.headers,
        expose,
      }
    );

    // Retain original stack
    if (err.stack) {
      httpErr.stack = err.stack;
    }

    // Retain route trace metadata
    if (err.route) httpErr.route = err.route;
    if (err.method) httpErr.method = err.method;
    if (err.source) httpErr.source = err.source;
    if (err.module) httpErr.module = err.module;
    if (err.phase) httpErr.phase = err.phase;
    if (err.requestId) httpErr.requestId = err.requestId;

    return httpErr;
  }

  // If primitive string or number thrown
  if (typeof err === 'string' || typeof err === 'number' || typeof err === 'boolean') {
    const msg = String(err);
    return new HttpError(500, isDev ? msg : 'Internal Server Error', {
      details: { rawValue: err },
      expose: false,
    });
  }

  // If plain object thrown (e.g. { message: 'Failed', status: 400 })
  if (typeof err === 'object') {
    const { status, clamped } = resolveHttpErrorStatus(err.status, err.statusCode);

    const isClientError = status < 500;
    const expose = clamped
      ? false
      : (typeof err.expose === 'boolean' ? err.expose : isClientError);

    if (status === 413 || err.type === 'entity.too.large' || err.type === 'parameters.too.many') {
      const code = err.code || (err.type === 'parameters.too.many' ? 'PARAMETERS_TOO_MANY' : 'PAYLOAD_TOO_LARGE');
      const details = err.details || (
        (err.limit !== undefined || err.length !== undefined || err.expected !== undefined)
          ? { limit: err.limit, length: err.length, expected: err.expected }
          : (err.type ? { type: err.type } : undefined)
      );
      const payloadErr = new PayloadTooLargeError(
        (expose || isDev) ? (err.message || getStatusTitle(413)) : getStatusTitle(413),
        {
          code,
          details,
          headers: err.headers,
          expose,
        }
      );
      if (err.route) payloadErr.route = err.route;
      if (err.method) payloadErr.method = err.method;
      if (err.source) payloadErr.source = err.source;
      if (err.module) payloadErr.module = err.module;
      if (err.phase) payloadErr.phase = err.phase;
      if (err.requestId) payloadErr.requestId = err.requestId;
      return payloadErr;
    }

    const msg = typeof err.message === 'string' ? err.message : getStatusTitle(status);

    const httpErr = new HttpError(status, (expose || isDev) ? msg : getStatusTitle(status), {
      code: err.code,
      details: err.details,
      headers: err.headers,
      expose,
    });

    if (err.route) httpErr.route = err.route;
    if (err.method) httpErr.method = err.method;
    if (err.source) httpErr.source = err.source;
    if (err.module) httpErr.module = err.module;
    if (err.phase) httpErr.phase = err.phase;
    if (err.requestId) httpErr.requestId = err.requestId;

    return httpErr;
  }

  return new HttpError(500, 'Internal Server Error', { expose: false });
}

/**
 * Format a normalized error into a clean JSON response object conforming to contract
 * @param {HttpError|WebspressoError|Error} error - Normalized error
 * @param {boolean} [isDev=false] - Whether running in development mode
 * @returns {Record<string, unknown>}
 */
function toErrorResponseObject(error, isDev = false) {
  const { status, clamped } = resolveHttpErrorStatus(error.status, error.statusCode);
  const errorTitle = error.name === 'ValidationError'
    ? 'Validation Error'
    : getStatusTitle(status);

  let shouldExpose;
  if (clamped) {
    shouldExpose = isDev;
  } else if (typeof error.expose === 'boolean') {
    shouldExpose = error.expose || isDev;
  } else {
    shouldExpose = isDev || status < 500;
  }

  const message = shouldExpose && error.message ? error.message : getStatusTitle(status);

  const payload = {
    status,
    error: errorTitle,
    message,
  };

  if (error.code) {
    payload.code = error.code;
  }

  // Include validation fields if present
  if (error.fields && Object.keys(error.fields).length > 0 && shouldExpose) {
    payload.fields = error.fields;
  }

  // Include contextual details if expose is true or in dev
  if (error.details !== undefined && shouldExpose) {
    payload.details = error.details;
  }

  // Include stack, cause, and trace strictly in development mode
  if (isDev) {
    if (error.route || error.source || error.module || error.requestId || error.phase) {
      payload.trace = {
        route: error.route || undefined,
        method: error.method || undefined,
        source: error.source || undefined,
        module: error.module || undefined,
        phase: error.phase || undefined,
        requestId: error.requestId || undefined,
      };
    }
    if (error.stack) {
      payload.stack = error.stack;
    }
    if (error.cause) {
      payload.cause = error.cause instanceof Error ? (error.cause.stack || error.cause.message) : error.cause;
    }
  }

  return payload;
}

module.exports = {
  getStatusTitle,
  normalizeError,
  toErrorResponseObject,
};
