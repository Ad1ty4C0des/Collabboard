import type { Request } from 'express';
import { Errors } from './errors';

export function getUser(req: Request) {
  if (!req.user) throw Errors.unauthenticated();
  return req.user;
}
