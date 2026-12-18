import type { CookieOptions, Response } from 'express';
import { env } from '../env';

export const ACCESS_COOKIE = 'cb_at';
export const REFRESH_COOKIE = 'cb_rt';

const BASE_OPTIONS: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: env.COOKIE_SECURE,
};

export type AuthCookieTokens = {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
};

export function setAuthCookies(res: Response, tokens: AuthCookieTokens): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    ...BASE_OPTIONS,
    path: '/',
    maxAge: env.ACCESS_TOKEN_TTL_SEC * 1000,
  });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...BASE_OPTIONS,
    path: '/api/auth',
    expires: tokens.refreshExpiresAt,
  });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, { ...BASE_OPTIONS, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...BASE_OPTIONS, path: '/api/auth' });
}
 