import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { LOCK } from './helpers';
import { decrypt, encrypt, hashPassword, verifyPassword } from '../src/crypto';
import { interpretStatus, Stellar, toStroops } from '../src/stellar';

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

describe('Stellar network failures', () => {
  // Answers every request with a 500, or drops it, and counts how often it was asked.
  const broken = async (run: (s: Stellar, calls: () => number) => Promise<void>, status = 500) => {
    let calls = 0;
    const server = createServer((_, res) => { calls++; res.writeHead(status, { 'content-type': 'application/json' }).end('{}'); });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const issuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
    const stellar = new Stellar(loadConfig({
      NODE_ENV: 'test', DATABASE_URL: 'x', APP_URL: url, HORIZON_URL: url, SOROBAN_RPC_URL: url, USDC_ISSUER: issuer,
      COMPLIANCE_CONTRACT_ID: 'CDL7YB6VKSUX6IAIE2EXIBUIFZIVXEGWEBYZZ62IHPUHPNFAWFM4TOX2', LOCK_CONTRACT_ID: LOCK, LOCK_REFEREE: issuer, ENCRYPTION_KEY: 'ab'.repeat(32),
    }));
    await run(stellar, () => calls).finally(() => server.close());
  };
  const payer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

  it('retries screening once, then refuses rather than letting the payer through', () =>
    broken(async (s, calls) => {
      await expect(s.screen(payer)).rejects.toMatchObject({ code: 'COMPLIANCE_UNAVAILABLE' });
      expect(calls()).toBe(2);
    }));

  it('tells a missing account from an unreachable network', async () => {
    await broken(async (s) => { await expect(s.loadAccount(payer)).rejects.toMatchObject({ code: 'HORIZON_UNAVAILABLE' }); });
    await broken(async (s, calls) => { expect(await s.loadAccount(payer)).toBeUndefined(); expect(calls()).toBe(1); }, 404);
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
