/**
 * Crypto utility unit tests.
 * AES-256-GCM encrypt/decrypt round-trips and tamper detection.
 * The config module validates ENCRYPTION_KEY from env.
 * We set a valid 64-char hex key in .env.test.
 */

// We need to set the env vars before importing crypto which imports config
process.env.NODE_ENV = 'test';
process.env.PORT = '5001';
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test_secret_key_123';
process.env.JWT_EXPIRES_IN = '1h';
process.env.ENCRYPTION_KEY = '0000000000000000000000000000000000000000000000000000000000000000';

import { encrypt, decrypt, encryptJSON, decryptJSON } from '../../../src/utils/crypto';

describe('Crypto Utilities', () => {
  describe('encrypt / decrypt', () => {
    it('should encrypt and decrypt a simple string', () => {
      const plaintext = 'Hello, DOCNITY!';
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);
      expect(decrypted).toBe(plaintext);
    });

    it('should produce different ciphertexts for the same input (random IV)', () => {
      const plaintext = 'Same input';
      const enc1 = encrypt(plaintext);
      const enc2 = encrypt(plaintext);
      expect(enc1).not.toBe(enc2);
    });

    it('should handle empty strings', () => {
      const encrypted = encrypt('');
      const decrypted = decrypt(encrypted);
      expect(decrypted).toBe('');
    });

    it('should handle unicode / special characters', () => {
      const plaintext = '🏥 Patient notes: température 38.5°C, μg/dL';
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);
      expect(decrypted).toBe(plaintext);
    });

    it('should handle long strings (multi-block)', () => {
      const plaintext = 'A'.repeat(10000);
      const encrypted = encrypt(plaintext);
      const decrypted = decrypt(encrypted);
      expect(decrypted).toBe(plaintext);
    });

    it('should produce output in iv:ciphertext:tag format', () => {
      const encrypted = encrypt('test');
      const parts = encrypted.split(':');
      expect(parts).toHaveLength(3);
      // IV = 12 bytes = 24 hex chars
      expect(parts[0]).toHaveLength(24);
      // Auth tag = 16 bytes = 32 hex chars
      expect(parts[2]).toHaveLength(32);
    });
  });

  describe('decrypt error handling', () => {
    it('should throw on invalid format (missing parts)', () => {
      expect(() => decrypt('invalid')).toThrow(/Invalid encrypted format|Decryption failed/);
    });

    it('should throw on tampered ciphertext', () => {
      const encrypted = encrypt('sensitive data');
      const parts = encrypted.split(':');
      // Tamper with ciphertext
      parts[1] = 'ff'.repeat(parts[1].length / 2);
      const tampered = parts.join(':');
      expect(() => decrypt(tampered)).toThrow(/Decryption failed/);
    });

    it('should throw on tampered auth tag', () => {
      const encrypted = encrypt('sensitive data');
      const parts = encrypted.split(':');
      // Tamper with auth tag
      parts[2] = '00'.repeat(16);
      const tampered = parts.join(':');
      expect(() => decrypt(tampered)).toThrow(/Decryption failed/);
    });
  });

  describe('encryptJSON / decryptJSON', () => {
    it('should round-trip a simple object', () => {
      const obj = { bp: '120/80', temp: 37.5, notes: 'Stable' };
      const encrypted = encryptJSON(obj);
      const decrypted = decryptJSON(encrypted);
      expect(decrypted).toEqual(obj);
    });

    it('should handle nested objects', () => {
      const obj = {
        vitals: { bp: '120/80', heart_rate: 72 },
        medications: [{ name: 'Aspirin', dose: '100mg' }],
      };
      const encrypted = encryptJSON(obj);
      const decrypted = decryptJSON(encrypted);
      expect(decrypted).toEqual(obj);
    });

    it('should handle empty objects', () => {
      const encrypted = encryptJSON({});
      const decrypted = decryptJSON(encrypted);
      expect(decrypted).toEqual({});
    });
  });
});
