import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto';

const derivedKeys = new Map<string, Buffer>();

// scrypt is deliberately slow; the dialer decrypts every pending contact on each tick.
function keyFromSecret(secret: string): Buffer {
  let key = derivedKeys.get(secret);
  if (!key) {
    key = scryptSync(secret, 'voice-platform-v1', 32);
    derivedKeys.set(secret, key);
  }
  return key;
}

export function encryptString(plain: string, masterKey: string): string {
  const key = keyFromSecret(masterKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decryptString(payload: string, masterKey: string): string {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const key = keyFromSecret(masterKey);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export function hmacPhone(e164: string, hmacKey: string): string {
  return createHmac('sha256', hmacKey).update(e164).digest('hex');
}
