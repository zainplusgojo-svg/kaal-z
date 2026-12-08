import crypto from 'node:crypto';

let volatileSessionSecret: Buffer | null = null;
let instanceMasterKey: Buffer | null = null;

function getSessionSecret(): Buffer {
  const envSecret = process.env.KAALZ_SESSION_SECRET;
  if (envSecret && envSecret.trim().length >= 16) {
    return crypto.createHash('sha256').update(envSecret).digest();
  }
  if (!volatileSessionSecret) {
    volatileSessionSecret = crypto.randomBytes(32);
  }
  return volatileSessionSecret;
}

export function initializeEncryptionKey(seedHex?: string): void {
  const envKey = process.env.KAALZ_ENCRYPTION_KEY;
  if (envKey && envKey.trim().length >= 16) {
    instanceMasterKey = crypto.createHash('sha256').update(envKey).digest();
    return;
  }
  if (seedHex && seedHex.length === 64) {
    instanceMasterKey = Buffer.from(seedHex, 'hex');
    return;
  }
  instanceMasterKey = crypto.randomBytes(32);
}

export function getMasterKeyHex(): string {
  if (!instanceMasterKey) {
    initializeEncryptionKey();
  }
  return instanceMasterKey!.toString('hex');
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  if (!instanceMasterKey) {
    initializeEncryptionKey();
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', instanceMasterKey!, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  if (!payload) return '';
  if (!instanceMasterKey) {
    initializeEncryptionKey();
  }
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret payload.');
  }
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const data = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', instanceMasterKey!, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export interface SessionPayload {
  uid: string;
  email: string;
  role: 'admin' | 'member';
  exp: number;
}

export function signSessionToken(payload: Omit<SessionPayload, 'exp'>, ttlMs = 1000 * 60 * 60 * 24 * 7): string {
  const full: SessionPayload = {
    ...payload,
    exp: Date.now() + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  if (!token || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!parsed.uid || !parsed.exp || parsed.exp < Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function redactSecrets(input: string): string {
  return input
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/ghp_[0-9A-Za-z]{20,}/g, '[REDACTED_KEY]')
    .replace(/gsk_[0-9A-Za-z]{20,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z\-_.]{20,}/gi, 'Bearer [REDACTED_TOKEN]');
}
