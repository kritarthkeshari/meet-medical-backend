import crypto from 'crypto';
import config from '../config';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 12 bytes for GCM
const AUTH_TAG_LENGTH = 16; // 16 bytes for GCM

// Ensure we have a valid 32-byte key buffer from the hex config key
const ENCRYPTION_KEY_BUFFER = Buffer.from(config.ENCRYPTION_KEY, 'hex');

if (ENCRYPTION_KEY_BUFFER.length !== 32) {
  throw new Error('ENCRYPTION_KEY must represent exactly 32 bytes (64 hex characters)');
}

/**
 * Encrypt a text string using AES-256-GCM.
 * @param text The cleartext to encrypt
 * @returns string in format "iv_hex:encrypted_hex:tag_hex"
 */
export function encrypt(text: string): string {
  try {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY_BUFFER, iv);
    
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    
    const authTag = cipher.getAuthTag();
    
    return `${iv.toString('hex')}:${encrypted}:${authTag.toString('hex')}`;
  } catch (error) {
    throw new Error(`Encryption failed: ${(error as Error).message}`);
  }
}

/**
 * Decrypt a ciphertext string using AES-256-GCM.
 * @param encryptedText string in format "iv_hex:encrypted_hex:tag_hex"
 * @returns cleartext string
 */
export function decrypt(encryptedText: string): string {
  try {
    const parts = encryptedText.split(':');
    if (parts.length !== 3) {
      throw new Error('Invalid encrypted format');
    }

    const iv = Buffer.from(parts[0], 'hex');
    const ciphertext = parts[1];
    const authTag = Buffer.from(parts[2], 'hex');

    const decipher = crypto.createDecipheriv(ALGORITHM, ENCRYPTION_KEY_BUFFER, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  } catch (error) {
    throw new Error(`Decryption failed: ${(error as Error).message}`);
  }
}

/**
 * Encrypt a JSON object by converting it to string.
 */
export function encryptJSON(obj: Record<string, any>): string {
  return encrypt(JSON.stringify(obj));
}

/**
 * Decrypt a JSON string back to an object.
 */
export function decryptJSON(encryptedText: string): Record<string, any> {
  const decrypted = decrypt(encryptedText);
  return JSON.parse(decrypted);
}
