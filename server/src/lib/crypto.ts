import crypto from 'node:crypto';

const PASSWORD_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const AES_KEY_CACHE_MAX = 16;
export const MAX_CONCURRENT_KDF = 16;

const aesKeyCache = new Map<string, Buffer>();
let activeKdfJobs = 0;

/** 进程内异步密码派生并发超限时抛出的受控错误 */
export class KdfConcurrencyLimitError extends Error {
  constructor(message = '当前验证请求繁忙，请稍后再试') {
    super(message);
    this.name = 'KdfConcurrencyLimitError';
  }
}

export function getActiveKdfCount(): number {
  return activeKdfJobs;
}

function scryptAsync(password: string, salt: string): Promise<Buffer> {
  if (activeKdfJobs >= MAX_CONCURRENT_KDF) {
    return Promise.reject(new KdfConcurrencyLimitError());
  }
  activeKdfJobs += 1;
  return new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, PASSWORD_KEYLEN, SCRYPT_PARAMS, (err, derivedKey) => {
      activeKdfJobs = Math.max(0, activeKdfJobs - 1);
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, PASSWORD_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt)).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexKey] = parts;
  if (!salt || !hexKey) return false;
  const actual = crypto.scryptSync(password, salt, PASSWORD_KEYLEN, SCRYPT_PARAMS);
  const expected = Buffer.from(hexKey, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexKey] = parts;
  if (!salt || !hexKey) return false;
  const expected = Buffer.from(hexKey, 'hex');
  if (expected.length !== PASSWORD_KEYLEN) return false;
  const actual = await scryptAsync(password, salt);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function deriveAesKey(appSecret: string): Buffer {
  const cached = aesKeyCache.get(appSecret);
  if (cached) {
    // LRU 刷新最近访问顺序
    aesKeyCache.delete(appSecret);
    aesKeyCache.set(appSecret, cached);
    return cached;
  }
  const derived = crypto.scryptSync(appSecret, 'luobi-aes256gcm-v1', 32);
  if (aesKeyCache.size >= AES_KEY_CACHE_MAX) {
    const oldestKey = aesKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      aesKeyCache.delete(oldestKey);
    }
  }
  aesKeyCache.set(appSecret, derived);
  return derived;
}

export function encryptSecret(plaintext: string, appSecret: string): string {
  if (!plaintext) return '';
  const key = deriveAesKey(appSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc1$${iv.toString('base64')}$${tag.toString('base64')}$${encrypted.toString('base64')}`;
}

export function decryptSecret(ciphertext: string, appSecret: string): string {
  if (!ciphertext) return '';
  const parts = ciphertext.split('$');
  if (parts.length !== 4 || parts[0] !== 'enc1') {
    throw new Error('密钥密文格式无效');
  }
  const [, ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('密钥密文数据残缺');
  }
  const key = deriveAesKey(appSecret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function generateId(): string {
  return crypto.randomUUID();
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function signWebhookPayload(payload: string | Uint8Array, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyWebhookSignature(
  payload: string | Uint8Array,
  secret: string,
  providedSignature: string,
): boolean {
  if (!providedSignature || !secret) return false;
  const expected = signWebhookPayload(payload, secret);
  const actualBuf = Buffer.from(providedSignature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
