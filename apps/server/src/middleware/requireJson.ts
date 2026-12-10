import type { RequestHandler } from 'express';
import { AppError } from '../lib/errors';

const METHODS_REQUIRING_JSON = new Set(['POST', 'PUT', 'PATCH']);

export const requireJson: RequestHandler = (req, _res, next) => {
  if (METHODS_REQUIRING_JSON.has(req.method) && !req.is('application/json')) {
    next(new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json'));
    return;
  }
  next();
};
