import bcrypt from 'bcryptjs';
import { env } from '../env';

// Used on login when the email isn't found so timing matches a real password check.
export const DUMMY_HASH = bcrypt.hashSync('timing-equalizer', env.BCRYPT_COST);

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, env.BCRYPT_COST);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
