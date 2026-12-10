export const ERROR_CODES = [
  'VALIDATION_FAILED',
  'UNAUTHENTICATED',
  'TOKEN_EXPIRED',
  'FORBIDDEN',
  'INVITE_EMAIL_MISMATCH',
  'NOT_FOUND',
  'CONFLICT',
  'VERSION_CONFLICT',
  'REFRESH_RACE',
  'ALREADY_UNDONE',
  'UNSUPPORTED_MEDIA_TYPE',
  'LAST_OWNER',
  'COLUMN_NOT_EMPTY',
  'NOT_UNDOABLE',
  'RATE_LIMITED',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type ApiErrorBody = { error: { code: ErrorCode; message: string; details?: unknown } };

export type VersionConflictDetails<T> = {
  current: T;
  conflictingFields: string[];
  by: { id: string; name: string } | null;
};
