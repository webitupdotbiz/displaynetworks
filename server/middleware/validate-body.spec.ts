import {
  copyAllowedFields, createSearchRegex, requireBodyObject, validateEmail, validateOptionalBoolean,
  validateOptionalNullableString, validateOptionalString, validateOptionalStringArray, validateOrigin
} from './validate-body.js';

describe('request validation', () => {
  it('accepts objects and copies only allowed own properties', () => {
    expect(requireBodyObject({ name: 'ok' })).toEqual({ name: 'ok' });
    for (const value of [null, [], 'invalid']) expect(() => requireBodyObject(value)).toThrow();
    expect(copyAllowedFields({ name: 'ok', role: 'admin' }, ['name'])).toEqual({ name: 'ok' });
  });

  it('validates optional strings, arrays, nullable strings and booleans', () => {
    expect(() => validateOptionalString({ value: 1 }, 'value')).toThrow();
    expect(() => validateOptionalString({ value: 'long' }, 'value', 2)).toThrow();
    expect(() => validateOptionalNullableString({ value: null }, 'value')).not.toThrow();
    expect(() => validateOptionalStringArray({ tags: ['good', 1] }, 'tags')).toThrow();
    expect(() => validateOptionalBoolean({ active: 'true' }, 'active')).toThrow();
    expect(() => validateOptionalBoolean({ active: false }, 'active')).not.toThrow();
  });

  it('escapes search text and rejects invalid search, email and origin', () => {
    expect(createSearchRegex('a.b')?.test('a.b')).toBe(true);
    expect(createSearchRegex('a.b')?.test('axb')).toBe(false);
    expect(createSearchRegex('')).toBeUndefined();
    expect(() => createSearchRegex(1)).toThrow();
    expect(() => createSearchRegex('long', 2)).toThrow();
    expect(validateEmail('a@example.com')).toBe('a@example.com');
    expect(() => validateEmail('invalid')).toThrow();
    expect(validateOrigin('https://example.com')).toBe('https://example.com');
    for (const origin of ['https://example.com/path', 'javascript:alert(1)', 1]) {
      expect(() => validateOrigin(origin)).toThrow();
    }
  });
});
