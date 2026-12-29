import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { decrypt, encrypt, hashPassword, verifyPassword } from '../src/crypto';
import { interpretStatus, toStroops } from '../src/stellar';

describe('money', () => {
  it('converts without floats', () => {
    expect(toStroops('0.0000001')).toBe(1n);
    expect(toStroops('12.5')).toBe(125_000_000n);
    expect(toStroops('99999999999.9999999')).toBe(999_999_999_999_999_999n);
    for (const bad of ['1.', '.5', '-1', '1.00000001', '1e5']) expect(() => toStroops(bad)).toThrow();
  });
});

describe('compliance status', () => {
  it('always refuses blocked payers and applies the policy to unlisted ones', () => {
    for (const p of ['allow', 'deny'] as const) {
      expect(interpretStatus(['Blocked'], p)).toBe('blocked');
      expect(interpretStatus(['Allowed'], p)).toBe('allowed');
      expect(interpretStatus(['AllowedUntil', 200n], p, 100)).toBe('allowed');
    }
    expect(interpretStatus(['Unknown'], 'allow')).toBe('allowed');
    expect(interpretStatus(['Unknown'], 'deny')).toBe('blocked');
    expect(interpretStatus(['AllowedUntil', 100n], 'deny', 100)).toBe('blocked');
    expect(() => interpretStatus(['Surprise'], 'allow')).toThrow();
    expect(() => interpretStatus(undefined, 'allow')).toThrow();
  });
});

describe('secrets', () => {
  it('sheds load instead of queueing hashes without limit', async () => {
    const all = await Promise.allSettled(Array.from({ length: 80 }, () => hashPassword('x')));
    expect(all.filter((r) => r.status === 'rejected')).toHaveLength(80 - 2 - 64);
    await expect(hashPassword('x')).resolves.toMatch(/^scrypt/);
  });

  it('hashes passwords and detects tampered ciphertext', async () => {
    const stored = await hashPassword('pässword one');
    expect(await verifyPassword('pässword one', stored)).toBe(true);
    expect(await verifyPassword('password one', stored)).toBe(false);
    const key = 'cd'.repeat(32);
    const enc = encrypt('whsec_x', key);
    expect(decrypt(enc, key)).toBe('whsec_x');
    const raw = Buffer.from(enc, 'base64');
    raw[raw.length - 1]! ^= 1;
    expect(() => decrypt(raw.toString('base64'), key)).toThrow();
  });
});

it('refuses to boot on bad configuration and names every problem', () => {
  expect(() => loadConfig({})).toThrow(/DATABASE_URL[\s\S]*USDC_ISSUER[\s\S]*ENCRYPTION_KEY/);
});
