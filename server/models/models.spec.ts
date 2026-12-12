import { publicUser } from './user.js';
import { user } from '../test-support.js';

describe('publicUser', () => {
  it('returns user data without exposing the password', () => {
    const original = user({ password: 'secret' });
    expect(publicUser(original)).toEqual(expect.objectContaining({ email: 'user@example.com' }));
    expect(publicUser(original)).not.toHaveProperty('password');
    expect(original.password).toBe('secret');
  });
});
