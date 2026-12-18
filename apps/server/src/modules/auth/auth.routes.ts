import { Router, type Request } from 'express';
import { loginSchema, registerSchema } from '@collabboard/shared';
import { env } from '../../env';
import { ACCESS_COOKIE, REFRESH_COOKIE, clearAuthCookies, setAuthCookies } from '../../lib/cookies';
import { AppError } from '../../lib/errors';
import { getUser } from '../../lib/http';
import { rateLimit } from '../../middleware/rateLimit';
import { requireAuth } from '../../middleware/requireAuth';
import * as authService from './auth.service';

export const authRouter = Router();

const registerLimit = rateLimit({ name: 'register', limit: 5, windowSec: 60 });
const loginLimit = rateLimit({
  name: 'login',
  limit: () => env.AUTH_LOGIN_LIMIT_PER_MIN,
  windowSec: 60,
});
const refreshLimit = rateLimit({ name: 'refresh', limit: 60, windowSec: 60 });

function readCookie(req: Request, name: string): string | undefined {
  const value: unknown = req.cookies?.[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

authRouter.post('/auth/register', registerLimit, async (req, res) => {
  const input = registerSchema.parse(req.body);
  const { user, tokens } = await authService.register(input, req.get('user-agent'));
  setAuthCookies(res, tokens);
  res.status(201).json({ data: { user } });
});

authRouter.post('/auth/login', loginLimit, async (req, res) => {
  const input = loginSchema.parse(req.body);
  const { user, tokens } = await authService.login(input, req.get('user-agent'));
  setAuthCookies(res, tokens);
  res.json({ data: { user } });
});

authRouter.post('/auth/refresh', refreshLimit, async (req, res) => {
  try {
    const { user, tokens } = await authService.refreshSession(
      readCookie(req, REFRESH_COOKIE),
      req.get('user-agent'),
    );
    setAuthCookies(res, tokens);
    res.json({ data: { user } });
  } catch (err) {
    // Only clear cookies on 401 (expired/revoked), NEVER on 409 REFRESH_RACE
    // where a sibling tab just wrote fresh cookies to the browser.
    if (err instanceof AppError && err.status === 401) {
      clearAuthCookies(res);
    }
    throw err;
  }
});

authRouter.post('/auth/logout', async (req, res) => {
  await authService.logout(readCookie(req, REFRESH_COOKIE), readCookie(req, ACCESS_COOKIE));
  clearAuthCookies(res);
  res.status(204).end();
});

authRouter.get('/auth/me', requireAuth, (req, res) => {
  const user = authService.toUserDTO(getUser(req));
  res.json({ data: { user } });
});

authRouter.post('/auth/guest', loginLimit, async (req, res) => {
  const { user, tokens } = await authService.loginAsGuest(req.get('user-agent'));
  setAuthCookies(res, tokens);
  res.json({ data: { user } });
});
