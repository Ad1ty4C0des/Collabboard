import { describe, expect, it } from 'vitest';
import { safeNextPath, withNextParam } from './authRedirect';

describe('authRedirect', () => {
  it('keeps valid internal paths including query strings', () => {
    expect(safeNextPath('/b/sprint-12?task=42&tab=comments')).toBe(
      '/b/sprint-12?task=42&tab=comments',
    );
    expect(safeNextPath('/invite/abc')).toBe('/invite/abc');
  });

  it('rejects null, empty, external, protocol-relative, and backslash paths', () => {
    expect(safeNextPath(null)).toBe('/');
    expect(safeNextPath('')).toBe('/');
    expect(safeNextPath('https://evil.com')).toBe('/');
    expect(safeNextPath('//evil.com')).toBe('/');
    expect(safeNextPath('/\\evil.com')).toBe('/');
    expect(safeNextPath('b/sprint-12')).toBe('/');
  });

  it('preserves valid next params when switching auth pages', () => {
    expect(withNextParam('/register', '/invite/token123')).toBe(
      '/register?next=%2Finvite%2Ftoken123',
    );
    expect(withNextParam('/register', 'https://evil.com')).toBe('/register');
    expect(withNextParam('/login', '/')).toBe('/login');
  });
});
