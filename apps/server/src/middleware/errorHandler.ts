import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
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
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({ error: { code: 'CONFLICT', message: 'Already exists' } });
      return;
    }
    if (err.code === 'P2025' || err.code === 'P2023') {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
      return;
    }
    if (err.code === 'P2003') {
      res
        .status(400)
        .json({
          error: { code: 'VALIDATION_FAILED', message: 'A referenced resource does not exist' },
        });
      return;
    }
  }
  (req.log ?? logger).error({ err }, 'unhandled error');
  const stack = env.NODE_ENV === 'production' ? undefined : (err as Error).stack;
  res
    .status(500)
    .json({ error: { code: 'INTERNAL', message: 'Internal server error', details: stack } });
};
