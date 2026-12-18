import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AppError } from '../lib/errors';
import { errorHandler } from './errorHandler';

function createMocks() {
  const req = { log: { error: vi.fn() } } as unknown as Request;
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const res = { status } as unknown as Response;
  const next = vi.fn() as NextFunction;
  return { req, res, next, status, json };
}

function prismaError(code: string) {
  return new Prisma.PrismaClientKnownRequestError('prisma error', {
    code,
    clientVersion: '6.19.3',
  });
}

describe('errorHandler', () => {
  it('maps AppError to its status and code', () => {
    const { req, res, next, status, json } = createMocks();
    errorHandler(new AppError(403, 'FORBIDDEN', 'Denied', { role: 'VIEWER' }), req, res, next);
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      error: { code: 'FORBIDDEN', message: 'Denied', details: { role: 'VIEWER' } },
    });
  });

  it('maps ZodError to 400 VALIDATION_FAILED', () => {
    const { req, res, next, status, json } = createMocks();
    const parsed = z.object({ name: z.string() }).safeParse({});
    if (parsed.success) throw new Error('expected validation failure');

    errorHandler(parsed.error, req, res, next);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'VALIDATION_FAILED', message: 'Invalid request' }),
      }),
    );
  });

  it('maps malformed JSON parse error to 400 VALIDATION_FAILED', () => {
    const { req, res, next, status, json } = createMocks();
    errorHandler({ type: 'entity.parse.failed' }, req, res, next);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: { code: 'VALIDATION_FAILED', message: 'Malformed JSON' },
    });
  });

  it.each([
    { code: 'P2002', status: 409, errorCode: 'CONFLICT', message: 'Already exists' },
    { code: 'P2025', status: 404, errorCode: 'NOT_FOUND', message: 'Resource not found' },
    { code: 'P2023', status: 404, errorCode: 'NOT_FOUND', message: 'Resource not found' },
    {
      code: 'P2003',
      status: 400,
      errorCode: 'VALIDATION_FAILED',
      message: 'A referenced resource does not exist',
    },
  ])(
    'maps Prisma $code to $status $errorCode',
    ({ code, status: expectedStatus, errorCode, message }) => {
      const { req, res, next, status, json } = createMocks();
      errorHandler(prismaError(code), req, res, next);
      expect(status).toHaveBeenCalledWith(expectedStatus);
      expect(json).toHaveBeenCalledWith({
        error: { code: errorCode, message },
      });
    },
  );

  it('maps unexpected errors to 500 INTERNAL and logs them', () => {
    const { req, res, next, status, json } = createMocks();
    errorHandler(new Error('boom'), req, res, next);
    expect(req.log.error).toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'INTERNAL', message: 'Internal server error' }),
      }),
    );
  });
});
