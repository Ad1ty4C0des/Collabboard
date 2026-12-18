import type { Role } from '@collabboard/shared';

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        name: string;
        avatarColor: string;
        jti: string;
        tokenExp: number;
      };
      ctx?: { workspaceId: string; boardId: string | null; role: Role };
    }
  }
}
export {};
