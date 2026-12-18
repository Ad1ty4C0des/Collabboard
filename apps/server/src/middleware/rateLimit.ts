import type { RequestHandler } from 'express';
import { AppError } from '../lib/errors';
import { redis } from '../lib/redis';

export function rateLimit(opts: {
  name: string;
  limit: number | (() => number);
  windowSec: number;
}): RequestHandler {
  return async (req, res, next) => {
    const limit = typeof opts.limit === 'function' ? opts.limit() : opts.limit;
    const key = `rl:${opts.name}:${req.ip}`;
    const results = await redis.multi().incr(key).expire(key, opts.windowSec, 'NX').exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    if (count > limit) {
      const ttl = await redis.ttl(key);
      res.setHeader('Retry-After', String(Math.max(ttl, 1)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many attempts. Try again shortly.');
    }
    next();
  };
}
