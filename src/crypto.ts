import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { ApiError } from './errors';

// 32 MB and roughly 100 ms per hash. Tests use a token cost; the cost is stored with each hash.
const COST = process.env.NODE_ENV === 'test' ? 2 ** 10 : 2 ** 15;

/**
 * Hashing shares Node's four worker threads with DNS and more, so a flood of logins must
 * not take them all. Beyond a short queue, requests are turned away.
 */
const MAX_HASHING = 2;
const MAX_WAITING = 64;
let hashing = 0;
const waiting: (() => void)[] = [];

async function scrypt(pw: string, salt: Buffer, N: number): Promise<Buffer> {
  if (hashing >= MAX_HASHING) {
    if (waiting.length >= MAX_WAITING) throw new ApiError(503, 'BUSY', 'We are handling too many sign-ins right now. Try again in a moment.');
    await new Promise<void>((go) => waiting.push(go)); // the slot is handed over, not released
  } else {
    hashing++;
  }
  try {
    return await new Promise((ok, fail) => scryptCb(pw.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? fail(e) : ok(k))));
  } finally {
    const next = waiting.shift();
    if (next) next();
    else hashing--;
  }
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${COST}$${salt.toString('base64')}$${(await scrypt(pw, salt, COST)).toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [, cost, salt, hash] = stored.split('$');
  if (!cost || !salt || !hash) return false;
  return timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'base64'), Number(cost)), Buffer.from(hash, 'base64'));
}

/** For high-entropy random tokens only, never for passwords. */
export const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/** 100 bits in a form people can write down: XXXXX-XXXXX-XXXXX-XXXXX. */
export function recoveryCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789';
  const chars = [...randomBytes(20)].map((b) => alphabet[b % 32]).join('');
  return chars.match(/.{5}/g)!.join('-');
}
export const normalizeRecovery = (v: string): string => v.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function encrypt(plain: string, keyHex: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

export function decrypt(enc: string, keyHex: string): string {
  const b = Buffer.from(enc, 'base64');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

export function signatureHeader(secrets: string[], timestamp: number, body: string): string {
  const macs = secrets.map((s) => `v1=${createHmac('sha256', s).update(`${timestamp}.${body}`).digest('hex')}`);
  return [`t=${timestamp}`, ...macs].join(',');
}
