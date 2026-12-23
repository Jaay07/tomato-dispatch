export interface ErrorDetail {
  path?: string;
  message: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, details?: unknown, headers?: Record<string, string>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export function errorPayload(code: string, message: string, details?: unknown, requestId?: string) {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  if (requestId) error.request_id = requestId;
  return { error };
}

export const badRequest = (code: string, message: string, details?: unknown) => new ApiError(400, code, message, details);
export const unauthorized = (code = 'UNAUTHORIZED', message = 'Authentication is required.') => new ApiError(401, code, message);
export const forbidden = (code = 'FORBIDDEN', message = 'You do not have permission to do this.') => new ApiError(403, code, message);
export const notFound = (code = 'NOT_FOUND', message = 'The requested resource was not found.') => new ApiError(404, code, message);
export const conflict = (code: string, message: string, details?: unknown) => new ApiError(409, code, message, details);
export const tooManyRequests = (message: string, retryAfterSeconds: number, details?: unknown) =>
  new ApiError(429, 'RATE_LIMITED', message, details, { 'Retry-After': String(retryAfterSeconds) });
