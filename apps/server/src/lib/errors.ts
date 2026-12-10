import type { ErrorCode } from '@collabboard/shared';

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  validation: (message = 'Invalid request', details?: unknown) =>
    new AppError(400, 'VALIDATION_FAILED', message, details),
  unauthenticated: (message = 'Not signed in') => new AppError(401, 'UNAUTHENTICATED', message),
  forbidden: (message = 'Your role does not allow this') => new AppError(403, 'FORBIDDEN', message),
  notFound: (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`),
  conflict: (message: string) => new AppError(409, 'CONFLICT', message),
};
