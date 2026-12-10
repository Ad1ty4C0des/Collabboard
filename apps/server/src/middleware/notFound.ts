import type { RequestHandler } from 'express';
import { Errors } from '../lib/errors';

export const apiNotFound: RequestHandler = (_req, _res, next) => {
  next(Errors.notFound('Route'));
};
