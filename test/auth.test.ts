import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { account, Harness, newAddress, PASSWORD } from './helpers';

const h = new Harness();
beforeAll(() => h.start());
afterAll(() => h.stop());

describe('accounts', () => {
  it('registers with an httpOnly cookie, signs out, signs in again', async () => {
    const c = h.client();
    const r = await c.post('/auth/register', { name: 'Shop', email: 'Shop@Example.com', password: PASSWORD });
    expect(r.status).toBe(201);
    expect(r.body.merchant.email).toBe('shop@example.com');
    expect(r.body.recovery_code).toMatch(/^([A-Z0-9]{5}-){3}[A-Z0-9]{5}$/);
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    expect(r.headers.get('set-cookie')).toMatch(/SameSite=Lax/i);
    expect(JSON.stringify(r.body)).not.toMatch(/hash/);
    const old = c.cookie;
    expect((await c.get('/merchants/me')).body.merchant.name).toBe('Shop');
    expect((await c.post('/auth/logout')).status).toBe(204);
    c.cookie = old;
    expect((await c.get('/merchants/me')).status).toBe(401);
    expect((await c.post('/auth/login', { email: 'SHOP@example.com', password: PASSWORD })).status).toBe(200);
    expect((await c.get('/merchants/me')).status).toBe(200);
  });

  it('rejects duplicates, weak passwords and wrong credentials identically', async () => {
    const m = await h.merchant(null);
    const c = h.client();
    expect((await c.post('/auth/register', { name: 'x', email: m.email, password: PASSWORD })).body.error.code).toBe('EMAIL_TAKEN');
    expect((await c.post('/auth/register', { name: 'x', email: 'a@b.co', password: 'short' })).status).toBe(400);
    const wrong = await c.post('/auth/login', { email: m.email, password: 'wrong password' });
    const unknown = await c.post('/auth/login', { email: 'nobody@example.com', password: 'wrong password' });
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('recovers an account once per code and ends other sessions', async () => {
    const m = await h.merchant(null);
    const c = h.client();
    const next = 'a brand new password';
    expect((await c.post('/auth/reset', { email: m.email, recovery_code: 'AAAAA-AAAAA', new_password: next })).body.error.code).toBe('INVALID_RECOVERY_CODE');
    const ok = await c.post('/auth/reset', { email: m.email, recovery_code: ` ${m.recovery.toLowerCase()} `, new_password: next });
    expect(ok.status).toBe(200);
    expect(ok.body.recovery_code).not.toBe(m.recovery);
    expect((await m.get('/merchants/me')).status).toBe(401);
    expect((await h.client().post('/auth/reset', { email: m.email, recovery_code: m.recovery, new_password: next })).status).toBe(401);
    expect((await h.client().post('/auth/login', { email: m.email, password: PASSWORD })).status).toBe(401);
    expect((await h.client().post('/auth/login', { email: m.email, password: next })).status).toBe(200);
  });

  it('limits password guesses per account across IP addresses', async () => {
    const m = await h.merchant(null);
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await h.client().post('/auth/login', { email: m.email, password: 'guess guess' })).status);
    expect(codes.filter((s) => s === 429)).toHaveLength(2);
  });

  it('refuses cross-site writes and expired sessions', async () => {
    const m = await h.merchant(null);
    const evil = await m.send('PATCH', '/merchants/me', { name: 'pwned' }, { origin: 'https://evil.test' });
    expect(evil.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
    m.headers = {};
    expect((await m.patch('/merchants/me', { name: 'pwned' })).status).toBe(403);
    expect((await m.get('/merchants/me')).body.merchant.name).toBe('Kiosk');
    await h.db.query(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE merchant_id = $1`, [m.id]);
    expect((await m.get('/merchants/me')).status).toBe(401);
  });
});

describe('payout address', () => {
  it('needs the password, a live account and a USDC trustline', async () => {
    const m = await h.merchant(null);
    const put = (stellar_address: string, password = PASSWORD) => m.put('/merchants/me/address', { stellar_address, password });
    expect((await put(newAddress(), 'not the password')).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await put('GABC')).body.error.code).toBe('INVALID_ADDRESS');
    vi.mocked(h.stellar.loadAccount).mockResolvedValueOnce(undefined);
    expect((await put(newAddress())).body.error.code).toBe('ACCOUNT_NOT_FOUND');
    vi.mocked(h.stellar.loadAccount).mockResolvedValueOnce(account(newAddress(), null));
    expect((await put(newAddress())).body.error.code).toBe('NO_USDC_TRUSTLINE');
    const a = newAddress();
    expect((await put(a)).body.merchant.stellar_address).toBe(a);
    expect(await h.db.one(`SELECT detail FROM audit_logs WHERE merchant_id = $1`, [m.id])).toEqual({ detail: { from: null, to: a } });
  });
});

describe('API keys', () => {
  it('work on invoices only, are stored hashed, and stop on revoke', async () => {
    const m = await h.merchant();
    const { body } = await m.post('/api-keys', { name: 'server' });
    expect(body.secret).toMatch(/^sk_test_/);
    expect(JSON.stringify(await h.db.query('SELECT * FROM api_keys'))).not.toContain(body.secret);
    const s = h.client();
    s.headers = { authorization: `Bearer ${body.secret}` };
    expect((await s.post('/invoices', { amount_usdc: '5' })).status).toBe(201);
    expect((await s.get('/invoices')).body.invoices).toHaveLength(1);
    for (const p of ['/merchants/me', '/api-keys', '/webhooks']) expect((await s.get(p)).body.error.code).toBe('SESSION_REQUIRED');
    const other = await h.merchant();
    expect((await other.del(`/api-keys/${body.api_key.id}`)).status).toBe(404);
    expect((await m.del(`/api-keys/${body.api_key.id}`)).status).toBe(204);
    expect((await s.get('/invoices')).status).toBe(401);
  });
});

it('reports health and hides internals on bad input', async () => {
  expect(await (await fetch(`${h.base}/health`)).json()).toEqual({ status: 'ok', database: 'ok', reconciler: { caught_up_to: null, lag_seconds: null } });
  const bad = await fetch(`${h.base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  expect(bad.status).toBe(400);
  expect((await bad.json()).error.code).toBe('BAD_REQUEST');
  expect((await h.client().get('/nope')).body.error.code).toBe('NOT_FOUND');
});
