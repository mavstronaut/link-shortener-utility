/**
 * Small HTTP helpers for the admin API: JSON responses (always `no-store`,
 * SPEC.md §4.2) and typed HTTP errors that map to generic, internals-free
 * responses (SPEC.md §6.4).
 */

import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

/** A machine-readable error with an HTTP status. `reason` is an optional, safe code. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    readonly reason?: string,
  ) {
    super(code);
    this.name = 'HttpError';
  }
}

export class BadRequestError extends HttpError {
  constructor(code = 'bad_request', reason?: string) {
    super(400, code, reason);
  }
}
export class UnauthorizedError extends HttpError {
  constructor(code = 'unauthorized', reason?: string) {
    super(401, code, reason);
  }
}
export class ForbiddenError extends HttpError {
  constructor(code = 'forbidden', reason?: string) {
    super(403, code, reason);
  }
}
export class NotFoundError extends HttpError {
  constructor(code = 'not_found', reason?: string) {
    super(404, code, reason);
  }
}
export class MethodNotAllowedError extends HttpError {
  constructor(code = 'method_not_allowed', reason?: string) {
    super(405, code, reason);
  }
}
export class UnprocessableError extends HttpError {
  constructor(code = 'unprocessable', reason?: string) {
    super(422, code, reason);
  }
}

export function jsonResponse(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

export function errorResponse(err: HttpError): APIGatewayProxyStructuredResultV2 {
  const res = jsonResponse(err.statusCode, {
    error: err.code,
    ...(err.reason !== undefined ? { reason: err.reason } : {}),
  });
  if (err.statusCode === 401) {
    res.headers = { ...res.headers, 'WWW-Authenticate': 'Bearer' };
  }
  return res;
}
