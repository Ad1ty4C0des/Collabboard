import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { isValidKey, keyBetween, keysAfter } from './fractional';

function assertStrictlyIncreasing(keys: string[]): void {
  for (let i = 1; i < keys.length; i++) {
    const prev = keys[i - 1];
    const curr = keys[i];
    if (prev === undefined || curr === undefined) {
      throw new Error('Unexpected missing key');
    }
    expect(prev < curr).toBe(true);
  }
}

describe('fractional keys', () => {
  it('generates a valid key between null and null', () => {
    const key = keyBetween(null, null);
    expect(isValidKey(key)).toBe(true);
  });

  it('generates valid keys before the first and after the last', () => {
    const before = keyBetween(null, 'V');
    const after = keyBetween('V', null);

    expect(isValidKey(before)).toBe(true);
    expect(isValidKey(after)).toBe(true);
    expect(before < 'V').toBe(true);
    expect(after > 'V').toBe(true);
  });

  it('throws on invalid keys and out-of-order bounds', () => {
    expect(isValidKey('')).toBe(false);
    expect(isValidKey('0')).toBe(false);
    expect(isValidKey('a0')).toBe(false);

    expect(() => keyBetween('V', 'V')).toThrow();
    expect(() => keyBetween('b', 'a')).toThrow();
    expect(() => keyBetween('a0', null)).toThrow();
    expect(() => keyBetween(null, 'V0')).toThrow();
    expect(() => keyBetween('!', null)).toThrow();
    expect(() => keyBetween(null, 'a-b')).toThrow();
  });

  it('survives 1,000 inserts into the same gap', () => {
    const keys: string[] = ['V'];
    let prev = 'V';
    const upper = 'W';

    for (let i = 0; i < 1000; i++) {
      const next = keyBetween(prev, upper);
      expect(isValidKey(next)).toBe(true);
      expect(prev < next && next < upper).toBe(true);
      keys.push(next);
      prev = next;
    }

    keys.push(upper);
    assertStrictlyIncreasing(keys);
  });

  it('generates 1,000 strictly increasing keys with keysAfter', () => {
    const keys = keysAfter(null, 1000);
    expect(keys).toHaveLength(1000);
    for (const key of keys) {
      expect(isValidKey(key)).toBe(true);
    }
    assertStrictlyIncreasing(keys);
  });

  it('stays strictly ordered under random insertions (property test)', () => {
    fc.assert(
      fc.property(fc.array(fc.nat(), { maxLength: 300 }), (indexes) => {
        const list: string[] = [];
        for (const rawIndex of indexes) {
          const idx = rawIndex % (list.length + 1);
          const left = idx > 0 ? (list[idx - 1] ?? null) : null;
          const right = idx < list.length ? (list[idx] ?? null) : null;
          const key = keyBetween(left, right);
          expect(isValidKey(key)).toBe(true);
          list.splice(idx, 0, key);
          assertStrictlyIncreasing(list);
        }
      }),
    );
  });

  it('matches default JavaScript byte-order sort', () => {
    const keys = keysAfter(null, 20);
    const first = keys[0];
    const second = keys[1];
    if (first === undefined || second === undefined) {
      throw new Error('Expected seeded keys');
    }
    const inserted = keyBetween(first, second);
    const ordered = [first, inserted, second, ...keys.slice(2)];

    expect([...ordered].sort()).toEqual(ordered);
  });
});
