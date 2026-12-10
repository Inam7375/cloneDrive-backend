import { randomBytes } from 'node:crypto';
import { FieldCipher } from './field-cipher.js';

describe('FieldCipher', () => {
  const cipher = new FieldCipher(randomBytes(32).toString('base64'));

  it('round-trips and never repeats ciphertext', () => {
    const a = cipher.encrypt('6110112345671');
    expect(a).not.toContain('6110112345671');
    expect(a).not.toBe(cipher.encrypt('6110112345671'));
    expect(cipher.decrypt(a)).toBe('6110112345671');
  });

  it('rejects tampered ciphertext', () => {
    const parts = cipher.encrypt('6110112345671').split('.');
    parts[3] = Buffer.from('6110112345672').toString('base64');
    expect(() => cipher.decrypt(parts.join('.'))).toThrow();
  });

  it('hashes deterministically per key', () => {
    expect(cipher.hash('x')).toBe(cipher.hash('x'));
    expect(new FieldCipher(randomBytes(32).toString('base64')).hash('x')).not.toBe(cipher.hash('x'));
  });

  it('refuses a short key', () => {
    expect(() => new FieldCipher(randomBytes(16).toString('base64'))).toThrow();
  });
});
