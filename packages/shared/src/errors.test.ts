import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from './errors';

describe('ERROR_CODES', () => {
  it('contains 16 unique error codes', () => {
    expect(ERROR_CODES).toHaveLength(16);
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
  });

  it('includes core HTTP error codes', () => {
    expect(ERROR_CODES).toContain('VALIDATION_FAILED');
    expect(ERROR_CODES).toContain('VERSION_CONFLICT');
    expect(ERROR_CODES).toContain('UNSUPPORTED_MEDIA_TYPE');
  });
});
