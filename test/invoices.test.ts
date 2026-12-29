import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Transaction } from '@stellar/stellar-sdk';
import { ApiError } from '../src/errors';
import { account, Harness, ISSUER, newAddress } from './helpers';

const h = new Harness();
beforeAll(() => h.start());
afterAll(() => h.stop());

describe('invoices', () => {
  it('gives every concurrent invoice its own address', async () => {
    const m = await h.merchant();
    const made = await Promise.all(Array.from({ length: 40 }, () => m.post('/invoices', { amount_usdc: '1' })));
    expect(made.every((r) => r.status === 201)).toBe(true);
    expect(new Set(made.map((r) => r.body.invoice.muxed_address)).size).toBe(40);
    expect(made[0]!.body.invoice).toMatchObject({ amount_usdc: '1.0000000', status: 'pending', destination: m.address });
    expect(made[0]!.body.invoice.payment_url).toBe(`http://app.test/pay/${made[0]!.body.invoice.id}`);

    const seen = new Set<string>();
    let cursor = '';
    do {
      const { body } = await m.get(`/invoices?limit=7${cursor && `&cursor=${cursor}`}`);
      body.invoices.forEach((i: any) => seen.add(i.id));
      cursor = body.next_cursor ?? '';
    } while (cursor);
    expect(seen.size).toBe(40);
  });

  it.each(['0', '0.0000000', '-1', '1e3', '1.00000001', '', 'NaN', '999999999999', 5, null])('rejects amount %j', async (amount_usdc) => {
    const m = await h.merchant();
    expect((await m.post('/invoices', { amount_usdc })).body.error.code).toBe('VALIDATION_FAILED');
  });

  it('replays an idempotency key, even when requests race', async () => {
    const m = await h.merchant();
    const body = { amount_usdc: '12.5', reference: 'order-1' };
    const all = await Promise.all(Array.from({ length: 8 }, () => m.post('/invoices', body, { 'idempotency-key': 'k1' })));
    expect(new Set(all.map((r) => r.body.invoice.id)).size).toBe(1);
    expect((await m.get('/invoices')).body.invoices).toHaveLength(1);
    expect((await m.post('/invoices', { amount_usdc: '13' }, { 'idempotency-key': 'k1' })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const other = await h.merchant();
    expect((await other.post('/invoices', body, { 'idempotency-key': 'k1' })).body.invoice.id).not.toBe(all[0]!.body.invoice.id);
  });

  it('needs a payout address, and keeps the one it was created with', async () => {
    const none = await h.merchant(null);
    expect((await none.post('/invoices', { amount_usdc: '1' })).body.error.code).toBe('PAYOUT_ADDRESS_REQUIRED');
    const m = await h.merchant();
    const { invoice } = (await m.post('/invoices', { amount_usdc: '1' })).body;
    await m.put('/merchants/me/address', { stellar_address: newAddress(), password: 'correct horse battery' });
    expect((await m.get(`/invoices/${invoice.id}`)).body.invoice.destination).toBe(m.address);
  });

  it('is invisible to other merchants', async () => {
    const [m, other] = [await h.merchant(), await h.merchant()];
    const { invoice } = (await m.post('/invoices', { amount_usdc: '1' })).body;
    expect((await other.get(`/invoices/${invoice.id}`)).status).toBe(404);
    expect((await other.post(`/invoices/${invoice.id}/cancel`)).status).toBe(404);
    expect((await other.get('/invoices')).body.invoices).toEqual([]);
    expect((await h.client().get('/invoices')).status).toBe(401);
  });

  it('filters, and treats search text literally', async () => {
    const m = await h.merchant();
    await m.post('/invoices', { amount_usdc: '1', reference: '100% off' });
    const b = (await m.post('/invoices', { amount_usdc: '1', reference: 'plain' })).body.invoice;
    await m.post(`/invoices/${b.id}/cancel`);
    await h.finishCancel(b.id);
    expect((await m.get('/invoices?q=%25')).body.invoices).toHaveLength(1);
    expect((await m.get('/invoices?status=cancelled')).body.invoices.map((i: any) => i.id)).toEqual([b.id]);
    expect((await m.get(`/invoices?q=${b.id.slice(0, 8)}`)).body.invoices).toHaveLength(1);
    expect((await m.get('/invoices?cursor=garbage')).status).toBe(400);
  });

  it('finds invoices whose payment needs attention', async () => {
    const m = await h.merchant();
    const [a] = [(await m.post('/invoices', { amount_usdc: '1' })).body.invoice, await m.post('/invoices', { amount_usdc: '2' })];
    await h.db.query(`INSERT INTO payment_events (paging_token, invoice_id, tx_hash, payer, amount_usdc, outcome, ledger_closed_at)
      VALUES ($1::text, $1::uuid, 'tx', 'G', 0.5, 'amount_mismatch', now())`, [a.id]);
    expect((await m.get('/invoices?attention=true')).body.invoices.map((i: any) => i.id)).toEqual([a.id]);
    expect((await m.get('/invoices')).body.invoices).toHaveLength(2);
    expect((await m.get('/merchants/me/stats')).body.attention_count).toBe(1);
  });

  it('cancels only once, and never after payment', async () => {
    const m = await h.merchant();
    const { invoice: a } = (await m.post('/invoices', { amount_usdc: '1' })).body;
    expect((await m.post(`/invoices/${a.id}/cancel`)).body.invoice).toMatchObject({ status: 'pending', cancelling: true });
    expect((await m.post(`/invoices/${a.id}/cancel`)).status).toBe(200);
    await h.finishCancel(a.id);
    expect((await m.post(`/invoices/${a.id}/cancel`)).body.error.code).toBe('INVOICE_NOT_PENDING');
    const { invoice: b } = (await m.post('/invoices', { amount_usdc: '2' })).body;
    const tx = await h.settle(b.id);
    expect((await m.post(`/invoices/${b.id}/cancel`)).status).toBe(409);
    const got = (await m.get(`/invoices/${b.id}`)).body;
    expect(got.invoice).toMatchObject({ status: 'paid', payment_tx_hash: tx });
    expect(got.payments).toHaveLength(1);
    expect((await m.get('/merchants/me/stats')).body).toMatchObject({ paid_usdc: '2.0000000', paid_count: 1, pending_count: 0, attention_count: 0 });
  });

  it('becomes paid, not cancelled, when the money had already landed', async () => {
    const m = await h.merchant();
    const { invoice } = (await m.post('/invoices', { amount_usdc: '1' })).body;
    await m.post(`/invoices/${invoice.id}/cancel`);
    await h.settle(invoice.id);
    expect((await m.get(`/invoices/${invoice.id}`)).body.invoice).toMatchObject({ status: 'paid', cancelling: false });
  });

  it('cannot be marked paid without a matching ledger payment, whoever asks', async () => {
    const m = await h.merchant();
    const { invoice } = (await m.post('/invoices', { amount_usdc: '3' })).body;
    await expect(h.db.query(`UPDATE invoices SET status = 'paid', payment_tx_hash = 'x' WHERE id = $1`, [invoice.id])).rejects.toThrow(/no matched ledger payment/);
    await expect(h.settle(invoice.id, '2.9999999')).rejects.toThrow(/no matched ledger payment/);
    await expect(h.db.query(`UPDATE invoices SET amount_usdc = 1 WHERE id = $1`, [invoice.id])).rejects.toThrow(/immutable/);
    await m.post(`/invoices/${invoice.id}/cancel`);
    await h.finishCancel(invoice.id);
    await expect(h.settle(invoice.id)).rejects.toThrow(/already cancelled/);
  });
});

describe('checkout', () => {
  const setup = async (amount = '12.5') => (await (await h.merchant()).post('/invoices', { amount_usdc: amount, reference: 'private-ref' })).body.invoice;

  it('shows only what a payer needs', async () => {
    const i = await setup();
    const { body } = await h.client().get(`/checkout/${i.id}`);
    expect(Object.keys(body.invoice).sort()).toEqual(
      ['amount_usdc', 'cancelling', 'description', 'expires_at', 'id', 'merchant_name', 'muxed_address', 'paid_at', 'payment_tx_hash', 'status']);
    expect(JSON.stringify(body)).not.toContain('private-ref');
    expect((await h.client().get('/checkout/not-a-uuid')).status).toBe(400);
    expect((await h.client().get('/checkout/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('returns one unsigned payment with the exact terms', async () => {
    const i = await setup();
    const payer = newAddress();
    const { status, body } = await h.client().post(`/checkout/${i.id}/prepare`, { payer });
    expect(status).toBe(200);
    const tx = new Transaction(body.xdr, body.network_passphrase);
    expect(tx.signatures).toHaveLength(0);
    expect(tx.source).toBe(payer);
    expect(tx.sequence).toBe('42');
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]).toMatchObject({ type: 'payment', destination: i.muxed_address, amount: '12.5000000', asset: { code: 'USDC', issuer: ISSUER } });
    expect(Number(tx.timeBounds!.maxTime)).toBeLessThanOrEqual(Date.now() / 1000 + 301);
  });

  it('never gives a blocked or unscreened payer a transaction', async () => {
    const i = await setup();
    const load = vi.mocked(h.stellar.loadAccount);
    const before = load.mock.calls.length;
    vi.mocked(h.stellar.screen).mockResolvedValueOnce('blocked');
    const blocked = await h.client().post(`/checkout/${i.id}/prepare`, { payer: newAddress() });
    expect(blocked.body).toEqual({ error: { code: 'PAYER_BLOCKED', message: expect.any(String) } });
    vi.mocked(h.stellar.screen).mockRejectedValueOnce(new ApiError(503, 'COMPLIANCE_UNAVAILABLE', 'x'));
    const down = await h.client().post(`/checkout/${i.id}/prepare`, { payer: newAddress() });
    expect(down.status).toBe(503);
    expect(down.body.xdr).toBeUndefined();
    expect(load.mock.calls.length).toBe(before);
  });

  it('explains each reason a wallet cannot pay', async () => {
    const i = await setup();
    const code = async (acct: any) => {
      vi.mocked(h.stellar.loadAccount).mockResolvedValueOnce(acct);
      return (await h.client().post(`/checkout/${i.id}/prepare`, { payer: newAddress() })).body.error?.code;
    };
    expect(await code(undefined)).toBe('PAYER_ACCOUNT_NOT_FOUND');
    expect(await code(account(newAddress(), null))).toBe('PAYER_NO_USDC_TRUSTLINE');
    expect(await code(account(newAddress(), '12.4999999'))).toBe('PAYER_INSUFFICIENT_USDC');
    expect(await code(account(newAddress(), '12.5000000'))).toBeUndefined();
    expect((await h.client().post(`/checkout/${i.id}/prepare`, { payer: i.muxed_address })).body.error.code).toBe('INVALID_ADDRESS');
  });

  it('refuses paid, cancelled and expired invoices', async () => {
    const tryPay = async (id: string) => (await h.client().post(`/checkout/${id}/prepare`, { payer: newAddress() })).body.error?.code;
    const a = await setup();
    await h.settle(a.id);
    expect(await tryPay(a.id)).toBe('INVOICE_NOT_PAYABLE');
    const c = await setup();
    await h.db.query(`UPDATE invoices SET cancel_requested_at = now() WHERE id = $1`, [c.id]);
    expect(await tryPay(c.id)).toBe('INVOICE_NOT_PAYABLE');
    expect((await h.client().get(`/checkout/${c.id}`)).body.invoice.cancelling).toBe(true);
    const b = await setup();
    await h.db.query(`UPDATE invoices SET expires_at = now() WHERE id = $1`, [b.id]);
    expect(await tryPay(b.id)).toBe('INVOICE_NOT_PAYABLE');
  });

  it('records how long a handed-out transaction can land, and hands out none if a cancel got in first', async () => {
    const i = await setup();
    const { body } = await h.client().post(`/checkout/${i.id}/prepare`, { payer: newAddress() });
    const max = Number(new Transaction(body.xdr, body.network_passphrase).timeBounds!.maxTime);
    expect(await h.db.one(`SELECT extract(epoch FROM prepared_until)::int AS t FROM invoices WHERE id = $1`, [i.id])).toEqual({ t: max });
    vi.mocked(h.stellar.loadAccount).mockImplementationOnce(async (a) => {
      await h.db.query(`UPDATE invoices SET cancel_requested_at = now() WHERE id = $1`, [i.id]);
      return account(a, '1000');
    });
    const late = await h.client().post(`/checkout/${i.id}/prepare`, { payer: newAddress() });
    expect(late.body).toEqual({ error: { code: 'INVOICE_NOT_PAYABLE', message: expect.any(String) } });
  });

  it('limits open streams per IP and frees them on disconnect', async () => {
    const i = await setup();
    const open = (ac: AbortController) => fetch(`${h.base}/api/v1/checkout/${i.id}/events`, { signal: ac.signal, headers: { 'x-forwarded-for': '10.9.9.9' } });
    const acs = Array.from({ length: 20 }, () => new AbortController());
    expect((await Promise.all(acs.map(open))).every((r) => r.status === 200)).toBe(true);
    expect((await open(new AbortController())).status).toBe(503);
    acs.forEach((a) => a.abort());
    await vi.waitFor(async () => { const ac = new AbortController(); const r = await open(ac); ac.abort(); expect(r.status).toBe(200); });
  });

  it('streams the status change and then closes', async () => {
    const i = await setup();
    const res = await fetch(`${h.base}/api/v1/checkout/${i.id}/events`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toContain('"pending"');
    await h.settle(i.id);
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += value;
    }
    expect(rest).toContain('event: status\ndata: {"status":"paid"}');
    expect(await (await fetch(`${h.base}/api/v1/checkout/${i.id}/events`)).text()).toContain('"paid"');
  });
});
