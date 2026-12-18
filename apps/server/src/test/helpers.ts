import type { RegisterInput, UserDTO } from '@collabboard/shared';
import request from 'supertest';
import { expect } from 'vitest';
import { createApp } from '../app';

let userSeq = 0;

export function agent() {
  return request.agent(createApp());
}

export async function signUp(
  client: ReturnType<typeof agent>,
  overrides: Partial<RegisterInput> = {},
): Promise<UserDTO> {
  userSeq += 1;
  const payload: RegisterInput = {
    name: overrides.name ?? `User ${userSeq}`,
    email: overrides.email ?? `user-${userSeq}-${Date.now()}@test.dev`,
    password: overrides.password ?? 'password123',
  };

  const res = await client.post('/api/auth/register').send(payload);
  expect(res.status).toBe(201);
  return (res.body as { data: { user: UserDTO } }).data.user;
}
