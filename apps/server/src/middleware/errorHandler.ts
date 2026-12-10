import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { env } from '../env';
import { AppError } from '../lib/errors';
import { logger } from '../lib/logger';

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) {
    res
      .status(err.status)
      .json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: { code: 'VALIDATION_FAILED', message: 'Invalid request', details: err.flatten() },
    });
    return;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    err.type === 'entity.parse.failed'
  ) {
    res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'Malformed JSON' } });
    return;
  }
  // Prisma error codes (P2002, P2025, P2023, P2003) will be added in Step 0.2/1.3.
  (req.log ?? logger).error({ err }, 'unhandled error');
  const stack = env.NODE_ENV === 'production' ? undefined : (err as Error).stack;
  res
    .status(500)
    .json({ error: { code: 'INTERNAL', message: 'Internal server error', details: stack } });
};
