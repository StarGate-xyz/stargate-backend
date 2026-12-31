import { createHmac } from 'node:crypto';
import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encrypt } from '../src/crypto';
import { checkWebhookUrl, isPublicAddress, sendWebhook } from '../src/webhook-sender';
import { BACKOFF_SECS, WebhookWorker } from '../src/webhooks';
import { Harness } from './helpers';

const h = new Harness();
let sink: Server;
let url: string;
let reply = 200;
let got: { headers: IncomingHttpHeaders; body: string }[] = [];
const worker = () => h.app.get(WebhookWorker);

beforeAll(async () => {
  await h.start({ ALLOW_PRIVATE_WEBHOOKS: 'true' });
  sink = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      got.push({ headers: req.headers, body });
      res.writeHead(reply, reply === 302 ? { location: `${url}/elsewhere` } : {}).end();
    });
  });
  await new Promise<void>((ok) => sink.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;
});
afterAll(async () => { sink.close(); await h.stop(); });
beforeEach(async () => { got = []; reply = 200; await h.db.query('DELETE FROM webhook_deliveries'); });

const valid = (secret: string, r: (typeof got)[number]) => {
  const parts = String(r.headers['x-stargate-signature']).split(',').map((p) => p.split('=') as [string, string]);
  const t = parts.find(([k]) => k === 't')![1];
  const mac = createHmac('sha256', secret).update(`${t}.${r.body}`).digest('hex');
  return parts.some(([k, v]) => k === 'v1' && v === mac);
};

async function setup(events = ['invoice.paid']) {
  const m = await h.merchant();
  const { webhook, secret } = (await m.post('/webhooks', { url, events })).body;
  const { invoice } = (await m.post('/invoices', { amount_usdc: '7', reference: 'r1' })).body;
  return { m, webhook, secret, invoice };
}
const dueNow = () => h.db.query(`UPDATE webhook_deliveries SET next_attempt_at = now()`);

describe('delivery', () => {
  it('sends one signed event for a paid invoice', async () => {
    const { m, webhook, secret, invoice } = await setup();
    const tx = await h.settle(invoice.id);
    await Promise.all([worker().tick(), worker().tick(), worker().tick()]);
    expect(got).toHaveLength(1);
    expect(JSON.parse(got[0]!.body)).toMatchObject({ type: 'invoice.paid', data: { invoice_id: invoice.id, amount_usdc: '7.0000000', reference: 'r1', tx_hash: tx } });
    expect(valid(secret, got[0]!)).toBe(true);
    expect(valid('whsec_wrong', got[0]!)).toBe(false);
    const { deliveries } = (await m.get(`/webhooks/${webhook.id}/deliveries`)).body;
    expect(deliveries).toMatchObject([{ status: 'delivered', attempts: 1, response_code: 200 }]);
  });

  it('only sends subscribed events', async () => {
    const { m, invoice } = await setup(['invoice.paid']);
    await m.post(`/invoices/${invoice.id}/cancel`);
    await h.finishCancel(invoice.id);
    expect(await worker().tick()).toBe(0);
  });

  it('retries with backoff, gives up, and can be retried by hand', async () => {
    const { m, webhook, invoice } = await setup();
    await h.settle(invoice.id);
    reply = 500;
    await worker().tick();
    expect(await worker().tick()).toBe(0); // not due yet
    const list = async () => (await m.get(`/webhooks/${webhook.id}/deliveries`)).body.deliveries[0];
    expect(await list()).toMatchObject({ status: 'pending', attempts: 1, response_code: 500 });
    expect((await m.post(`/webhooks/deliveries/${(await list()).id}/retry`)).body.error.code).toBe('DELIVERY_NOT_DEAD');
    for (let i = 0; i < BACKOFF_SECS.length; i++) { await dueNow(); await worker().tick(); }
    const dead = await list();
    expect(dead).toMatchObject({ status: 'dead', attempts: BACKOFF_SECS.length + 1 });
    await dueNow();
    expect(await worker().tick()).toBe(0);
    reply = 200;
    const other = await h.merchant();
    expect((await other.post(`/webhooks/deliveries/${dead.id}/retry`)).status).toBe(404);
    expect((await m.post(`/webhooks/deliveries/${dead.id}/retry`)).status).toBe(202);
    await worker().tick();
    expect((await list()).status).toBe('delivered');
  });

  it('redelivers when a worker died after claiming', async () => {
    const { invoice } = await setup();
    await h.settle(invoice.id);
    await h.db.query(`UPDATE webhook_deliveries SET attempts = 1, next_attempt_at = now() + interval '60 seconds'`);
    expect(await worker().tick()).toBe(0);
    await dueNow(); // the lease ran out
    expect(await worker().tick()).toBe(1);
    expect(got).toHaveLength(1);
  });

  it('does not follow redirects', async () => {
    const { invoice } = await setup();
    await h.settle(invoice.id);
    reply = 302;
    await worker().tick();
    expect(got).toHaveLength(1);
    expect(await h.db.one('SELECT status, response_code FROM webhook_deliveries')).toEqual({ status: 'pending', response_code: 302 });
  });

  it('signs with both secrets for 24 hours after a rotation', async () => {
    const { m, webhook, secret } = await setup();
    const next = (await m.post(`/webhooks/${webhook.id}/rotate-secret`)).body.secret;
    expect((await m.post(`/webhooks/${webhook.id}/rotate-secret`)).body.error.code).toBe('ROTATION_IN_PROGRESS');
    await m.post(`/webhooks/${webhook.id}/test`);
    await worker().tick();
    expect([valid(secret, got[0]!), valid(next, got[0]!)]).toEqual([true, true]);
    await h.db.query(`UPDATE webhooks SET previous_secret_expires = now()`);
    await m.post(`/webhooks/${webhook.id}/test`);
    await worker().tick();
    expect([valid(secret, got[1]!), valid(next, got[1]!)]).toEqual([false, true]);
    expect(JSON.stringify(await h.db.query('SELECT * FROM webhooks'))).not.toContain(next);
  });

  it('does not let one merchant with a backlog hold up another', async () => {
    const [slow, other] = [await setup(), await setup()];
    await h.db.query(`INSERT INTO webhook_deliveries (webhook_id, event_type, payload, next_attempt_at)
      SELECT $1, 'webhook.test', '{"from":"slow"}', now() - interval '1 hour' FROM generate_series(1, 200)`, [slow.webhook.id]);
    await other.m.post(`/webhooks/${other.webhook.id}/test`);
    expect(await worker().tick()).toBe(6);
    expect(got.filter((r) => r.body.includes('slow'))).toHaveLength(5);
  });

  it('counts an unreadable secret as a failed attempt', async () => {
    const { m, webhook } = await setup();
    await h.db.query(`UPDATE webhooks SET secret_enc = $1 WHERE id = $2`, [encrypt('x', 'ef'.repeat(32)), webhook.id]);
    await m.post(`/webhooks/${webhook.id}/test`);
    await worker().tick();
    expect(got).toHaveLength(0);
    const [d] = (await m.get(`/webhooks/${webhook.id}/deliveries`)).body.deliveries;
    expect(d).toMatchObject({ status: 'pending', attempts: 1, last_error: expect.stringContaining('secret') });
    expect(Date.parse(d.next_attempt_at)).toBeLessThan(Date.now() + 15_000);
  });

  it('belongs to one merchant', async () => {
    const { webhook } = await setup();
    const other = await h.merchant();
    for (const r of [await other.get(`/webhooks/${webhook.id}/deliveries`), await other.post(`/webhooks/${webhook.id}/test`),
      await other.post(`/webhooks/${webhook.id}/rotate-secret`), await other.del(`/webhooks/${webhook.id}`)]) expect(r.status).toBe(404);
  });
});

describe('private addresses', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1',
    'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', 'junk'])('%s is refused', (a) => expect(isPublicAddress(a)).toBe(false));
  it.each(['1.1.1.1', '2606:4700:4700::1111'])('%s is allowed', (a) => expect(isPublicAddress(a)).toBe(true));

  it.each(['http://example.com', 'https://127.0.0.1', 'https://[::1]/x', 'https://2130706433/', 'https://0x7f.1/', 'https://localhost', 'https://u:p@example.com',
    'ftp://example.com', 'nope'])('registration rejects %s', async (u) => expect(await checkWebhookUrl(u, false)).toBeTypeOf('string'));

  it('checks again when connecting, so DNS changes do not help', async () => {
    expect(await sendWebhook('https://localhost:1/', {}, '{}', false)).toEqual({ ok: false, error: 'host resolves to a private address' });
    expect(await sendWebhook('https://127.0.0.1:1/', {}, '{}', false)).toEqual({ ok: false, error: 'URL is not allowed' });
    expect(got).toHaveLength(0);
  });
});
