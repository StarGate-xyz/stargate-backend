import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/errors';
import { Jobs, matchesTerms } from '../src/jobs';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { decodeLock, Lock, LockContract } from '../src/lock';
import { account, Harness, LOCK, newAddress, REFEREE } from './helpers';

const DAY = 86_400;
const h = new Harness();
/** Stands in for the ledger: what each job id has locked. */
const ledger = new Map<string, Lock>();
let read: ReturnType<typeof vi.spyOn>;
let prepare: ReturnType<typeof vi.spyOn>;

beforeAll(async () => { await h.start(); });
afterAll(() => h.stop());
beforeEach(() => {
  const lock = h.app.get(LockContract);
  read = vi.spyOn(lock, 'read').mockImplementation(async (jobs) => new Map(jobs.filter((j) => ledger.has(j.id)).map((j) => [j.id, ledger.get(j.id)!])));
  prepare = vi.spyOn(lock, 'prepare').mockResolvedValue({ xdr: 'AAAA' });
});
afterEach(() => { read.mockRestore(); prepare.mockRestore(); });

const now = () => Math.floor(Date.now() / 1000);
async function job(body: Record<string, unknown> = {}) {
  const m = await h.merchant();
  const r = await m.post('/jobs', { title: 'Logo design', amount_usdc: '800', deliver_in_days: 14, ...body });
  expect(r.status).toBe(201);
  return { m, job: r.body.job };
}
function onLedger(j: any, over: Partial<Lock> = {}): Lock {
  const lock: Lock = {
    client: newAddress(), freelancer: j.freelancer, referee: j.referee, amount: 8_000_000_000n, locked_at: now(), deliver_by: now() + 14 * DAY, review_secs: 7 * DAY,
    status: 'locked', to_freelancer: 0n, freelancer_due: 0n, client_due: 0n, ...over,
  };
  ledger.set(j.id, lock);
  return lock;
}
/** Skips the few seconds in which a page view reuses the last read. */
const stale = (id: string) => h.db.query(`UPDATE jobs SET synced_at = NULL WHERE id = $1`, [id]);
const view = async (id: string) => { await stale(id); return (await h.client().get(`/job/${id}`)).body.job; };

describe('creating a job', () => {
  it('fixes the terms and gives back a link', async () => {
    const { m, job: j } = await job();
    expect(j).toMatchObject({ status: 'waiting', amount_usdc: '800.0000000', freelancer: m.address, referee: REFEREE, deliver_days: 14, review_secs: 7 * DAY, problem: null });
    expect(j.job_url).toBe(`http://app.test/job/${j.id}`);
    await expect(h.db.query('UPDATE jobs SET amount_usdc = 1 WHERE id = $1', [j.id])).rejects.toThrow('immutable');
    await expect(h.db.query('UPDATE jobs SET freelancer = $2 WHERE id = $1', [j.id, newAddress()])).rejects.toThrow('immutable');
  });

  it('refuses bad terms, a missing payout address, and more than the contract can hold', async () => {
    const m = await h.merchant();
    for (const bad of [{ amount_usdc: '0' }, { amount_usdc: 5 }, { title: ' ' }, { deliver_in_days: 0 }, { deliver_in_days: 61 }]) {
      expect((await m.post('/jobs', { title: 'x', amount_usdc: '1', ...bad })).body.error.code).toBe('VALIDATION_FAILED');
    }
    expect((await m.post('/jobs', { title: 'x', amount_usdc: '1000.0000001' })).body.error.code).toBe('AMOUNT_TOO_LARGE');
    expect((await (await h.merchant(null)).post('/jobs', { title: 'x', amount_usdc: '1' })).body.error.code).toBe('PAYOUT_ADDRESS_REQUIRED');
  });

  it('shows other merchants nothing', async () => {
    const { m, job: j } = await job();
    const other = await h.merchant();
    expect((await other.get(`/jobs/${j.id}`)).body.error.code).toBe('JOB_NOT_FOUND');
    expect((await other.get('/jobs')).body.jobs).toEqual([]);
    expect((await m.get('/jobs')).body.jobs).toHaveLength(1);
    expect((await h.client().get('/jobs')).status).toBe(401);
  });
});

describe('the green light', () => {
  it('turns on when exactly the agreed terms are locked', async () => {
    const { job: j } = await job();
    expect(await view(j.id)).toMatchObject({ status: 'waiting', freelancer_name: 'Kiosk' });
    const lock = onLedger(j);
    expect(await view(j.id)).toMatchObject({ status: 'locked', client: lock.client, problem: null });
  });

  it.each<[string, Partial<Lock>]>([
    ['a smaller amount', { amount: 7_999_999_999n }],
    ['a larger amount', { amount: 8_000_000_001n }],
    ['another freelancer', { freelancer: newAddress() }],
    ['another referee', { referee: newAddress() }],
    ['a shorter review', { review_secs: DAY }],
    ['a deadline that is almost over', { deliver_by: now() + 60 }],
    ['a later deadline', { deliver_by: now() + 15 * DAY }],
  ])('stays off for %s', async (_, wrong) => {
    const { job: j } = await job();
    onLedger(j, wrong);
    expect(await view(j.id)).toMatchObject({ status: 'waiting', problem: 'terms_mismatch' });
    // It stays off, whatever happens to that lock later.
    onLedger(j, { ...wrong, status: 'settled', outcome: 'approved' });
    expect(await view(j.id)).toMatchObject({ status: 'waiting', problem: 'terms_mismatch' });
  });

  it('stays off for a blocked client who went around us, and waits when screening is down', async () => {
    const { job: j } = await job();
    onLedger(j);
    const screen = vi.spyOn(h.stellar, 'screen').mockRejectedValue(new ApiError(503, 'COMPLIANCE_UNAVAILABLE', 'x'));
    expect(await view(j.id)).toMatchObject({ status: 'waiting', problem: null });
    screen.mockResolvedValue('blocked');
    expect(await view(j.id)).toMatchObject({ status: 'waiting', problem: 'client_blocked' });
    screen.mockResolvedValue('allowed');
  });

  it('shows the last known state when the ledger cannot be read', async () => {
    const { job: j } = await job();
    onLedger(j);
    await view(j.id);
    read.mockRejectedValue(new Error('down'));
    expect(await view(j.id)).toMatchObject({ status: 'locked' });
  });
});

describe('following the ledger', () => {
  it('copies each step and never goes back', async () => {
    const { job: j } = await job();
    const base = onLedger(j);
    await view(j.id);
    ledger.set(j.id, { ...base, status: 'delivered', delivered_at: base.locked_at + 60 });
    const delivered = await view(j.id);
    expect(delivered.status).toBe('delivered');
    expect(Date.parse(delivered.review_ends) - Date.parse(delivered.delivered_at)).toBe(7 * DAY * 1000);
    // A slower, older read arrives late.
    ledger.set(j.id, base);
    expect((await view(j.id)).status).toBe('delivered');
    ledger.set(j.id, { ...base, status: 'disputed', delivered_at: base.locked_at + 60, disputed_at: base.locked_at + 90 });
    expect((await view(j.id)).status).toBe('disputed');
    ledger.set(j.id, { ...base, status: 'settled', outcome: 'refereed', to_freelancer: 2_000_000_000n, client_due: 6_000_000_000n });
    expect(await view(j.id)).toMatchObject({ status: 'settled', outcome: 'refereed', to_freelancer: '200.0000000', client_due: '600.0000000' });
    ledger.set(j.id, { ...base, status: 'settled', outcome: 'refereed', to_freelancer: 2_000_000_000n });
    expect(await view(j.id)).toMatchObject({ client_due: '0.0000000' });
  });

  it('the background sync finds a lock nobody is looking at, and one bad job does not stop it', async () => {
    const [a, b, quiet] = [await job(), await job(), await job()];
    for (const { job: j } of [a, b]) await h.client().post(`/job/${j.id}/prepare`, { action: 'lock', signer: newAddress() });
    onLedger(a.job, { client: null as never }); // breaks a database rule
    onLedger(b.job);
    onLedger(quiet.job);
    await h.app.get(Jobs).syncOpen();
    const status = async (id: string) => (await h.db.one<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [id]))!.status;
    expect([await status(a.job.id), await status(b.job.id)]).toEqual(['waiting', 'locked']);
    expect(await status(quiet.job.id)).toBe('waiting'); // never prepared, so not watched until someone opens it
    expect((await view(quiet.job.id)).status).toBe('locked');
  });
});

describe('preparing a step', () => {
  const post = (id: string, action: string, signer: string) => h.client().post(`/job/${id}/prepare`, { action, signer });

  it('hands the client a lock with the agreed terms', async () => {
    const { job: j } = await job();
    const client = newAddress();
    const r = await post(j.id, 'lock', client);
    expect(r).toMatchObject({ status: 200, body: { xdr: 'AAAA' } });
    const [, method, , signer, args] = prepare.mock.calls[0]! as [string, string, string, string, xdr.ScVal[]];
    expect([method, signer, args.length]).toEqual(['lock', client, 7]);
    expect(args.slice(1, 4).map((a) => Address.fromScVal(a).toString())).toEqual([client, j.freelancer, REFEREE]);
    expect(args[4]!.toXDR('base64')).toBe(nativeToScVal(8_000_000_000n, { type: 'i128' }).toXDR('base64'));
  });

  it('refuses wallets that cannot or must not pay', async () => {
    const { job: j } = await job();
    const code = async (signer = newAddress()) => (await post(j.id, 'lock', signer)).body.error.code;
    expect(await code('nope')).toBe('INVALID_ADDRESS');
    expect(await code(j.freelancer)).toBe('WRONG_WALLET');
    expect(await code(REFEREE)).toBe('WRONG_WALLET');
    const screen = vi.spyOn(h.stellar, 'screen').mockResolvedValue('blocked');
    expect(await code()).toBe('PAYER_BLOCKED');
    screen.mockResolvedValue('allowed');
    const load = vi.spyOn(h.stellar, 'loadAccount');
    const with_ = (client: string | null, freelancer: string | null) => load.mockImplementation(async (a) => account(a, a === j.freelancer ? freelancer : client));
    with_(null, '0'); expect(await code()).toBe('PAYER_NO_USDC_TRUSTLINE');
    with_('799.9999999', '0'); expect(await code()).toBe('PAYER_INSUFFICIENT_USDC');
    with_('800', null); expect(await code()).toBe('FREELANCER_CANNOT_RECEIVE');
    expect(prepare).not.toHaveBeenCalled();
    load.mockImplementation(async (a) => account(a, '1000'));
  });

  it('locks once, and asks each side for its own wallet', async () => {
    const { job: j } = await job();
    expect((await post(j.id, 'approve', newAddress())).body.error.code).toBe('ACTION_NOT_ALLOWED');
    const { client } = onLedger(j);
    await view(j.id);
    expect((await post(j.id, 'lock', newAddress())).body.error.code).toBe('JOB_NOT_WAITING');
    for (const [action, right, wrong] of [['approve', client, j.freelancer], ['dispute', client, j.freelancer], ['reclaim', client, j.freelancer], ['deliver', j.freelancer, client], ['refund', j.freelancer, client]]) {
      expect((await post(j.id, action, wrong)).body.error.code).toBe('WRONG_WALLET');
      expect((await post(j.id, action, right)).status).toBe(200);
    }
    expect((await post(j.id, 'claim', newAddress())).status).toBe(200);
    expect((await post(j.id, 'resolve', REFEREE)).body.error.code).toBe('VALIDATION_FAILED');
  });

  it('does nothing with a job whose lock is not what was agreed', async () => {
    const { job: j } = await job();
    const { client } = onLedger(j, { amount: 1n });
    await view(j.id);
    expect((await post(j.id, 'lock', newAddress())).body.error.code).toBe('JOB_NOT_WAITING');
    expect((await post(j.id, 'approve', client)).body.error.code).toBe('ACTION_NOT_ALLOWED');
  });
});

describe('reading the contract', () => {
  const [client, freelancer, referee] = [newAddress(), newAddress(), newAddress()];
  const stored = (over: Record<string, xdr.ScVal> = {}) => {
    const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
    const i128 = (n: number) => nativeToScVal(BigInt(n), { type: 'i128' });
    const unit = (s: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(s)]);
    const fields: Record<string, xdr.ScVal> = {
      amount: i128(5), client: new Address(client).toScVal(), client_due: i128(0), deliver_by: u64(20), delivered_at: u64(15), disputed_at: xdr.ScVal.scvVoid(),
      freelancer: new Address(freelancer).toScVal(), freelancer_due: i128(0), locked_at: u64(10), outcome: unit('Open'), referee: new Address(referee).toScVal(),
      review_secs: u64(7), status: unit('Delivered'), to_freelancer: i128(0), ...over,
    };
    return xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
  };
  it('decodes a stored lock, and refuses states it does not know', () => {
    expect(decodeLock(stored())).toEqual({
      client, freelancer, referee, amount: 5n, locked_at: 10, deliver_by: 20, review_secs: 7, status: 'delivered', delivered_at: 15, disputed_at: undefined,
      outcome: undefined, to_freelancer: 0n, freelancer_due: 0n, client_due: 0n,
    });
    expect(() => decodeLock(stored({ status: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Paused')]) }))).toThrow('unexpected lock state');
    expect(() => decodeLock(stored({ outcome: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('toString')]) }))).toThrow('unexpected lock state');
  });
  it('allows a few minutes between preparing and locking', () => {
    const terms = { amount_usdc: '1', freelancer, referee, deliver_days: 1, review_secs: 7 };
    const lock = { amount: 10_000_000n, freelancer, referee, review_secs: 7, locked_at: 1000 } as Lock;
    expect(matchesTerms(terms, { ...lock, deliver_by: 1000 + DAY - 300 })).toBe(true);
    expect(matchesTerms(terms, { ...lock, deliver_by: 1000 + DAY - 601 })).toBe(false);
  });
  it('asks for all ids in one request, and matches answers to ids', async () => {
    const [first, missing] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    let calls = 0;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        calls++;
        const { id, params } = JSON.parse(body);
        const keys = (params.keys as string[]).map((k) => xdr.LedgerKey.fromXDR(k, 'base64'));
        const entries = keys.flatMap((key, i) => {
          if (key.type !== 'contractData') throw new Error('wrong key');
          const { contract, key: name, durability } = key.contractData;
          if (!name.toXDR('hex').includes(first.replaceAll('-', ''))) return [];
          const val = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key: name, durability, val: stored() }));
          return [{ key: params.keys[i], xdr: val.toXDR('base64'), lastModifiedLedgerSeq: 1 }];
        });
        res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, result: { latestLedger: 2, entries } }));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const real = new LockContract({ ...h.config, SOROBAN_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      const found = await real.read([{ id: missing, contract_id: LOCK }, { id: first, contract_id: LOCK }]);
      expect([...found.keys()]).toEqual([first]);
      expect(found.get(first)).toMatchObject({ client, status: 'delivered' });
      expect(calls).toBe(1);
    } finally { server.close(); }
  });
});
