import { Address, Contract, Keypair, nativeToScVal, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/errors';
import { Jobs } from '../src/jobs';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { decodeLock, Lock, LockContract, lockKey, Terms } from '../src/lock';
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
  read = vi.spyOn(lock, 'read').mockImplementation(async (jobs) => new Map(jobs.filter((j) => ledger.has(j.terms.id)).map((j) => [j.terms.id, ledger.get(j.terms.id)!])));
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
function onLedger(j: { id: string }, over: Partial<Lock> = {}): Lock {
  const lock: Lock = {
    client: newAddress(), locked_at: now(), deliver_by: now() + 14 * DAY,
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
    expect(j.job_url).toBe(`http://app.test/course/${j.id}`);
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
    expect(await view(j.id)).toMatchObject({ status: 'locked', client: lock.client, problem: null, safe_to_start: true });
    // Still locked, but the client may take it back at any moment.
    onLedger(j, { ...lock, deliver_by: now() - 1 });
    expect(await view(j.id)).toMatchObject({ status: 'locked', safe_to_start: false });
  });

  it('looks for exactly the agreed terms', async () => {
    const { job: j } = await job();
    await view(j.id);
    const [asked] = read.mock.calls.at(-1)! as [{ contract_id: string; terms: Terms }[]];
    expect(asked).toEqual([{ contract_id: LOCK, terms: { id: j.id, freelancer: j.freelancer, referee: REFEREE, amount: 8_000_000_000n, deliverySecs: 14 * DAY, reviewSecs: 7 * DAY } }]);
  });

  it('stays off for a blocked client who went around us, and waits when screening is down', async () => {
    const { job: j } = await job();
    onLedger(j);
    const screen = vi.spyOn(h.stellar, 'screen').mockRejectedValue(new ApiError(503, 'COMPLIANCE_UNAVAILABLE', 'x'));
    expect(await view(j.id)).toMatchObject({ status: 'waiting', problem: null });
    screen.mockResolvedValue('blocked');
    expect(await view(j.id)).toMatchObject({ status: 'waiting', problem: 'client_blocked', safe_to_start: false });
    screen.mockResolvedValue('allowed');
  });

  it('shows the last known state when the ledger cannot be read', async () => {
    const { job: j } = await job();
    onLedger(j);
    await view(j.id);
    // The lock vanished, as after a testnet reset. That must not look like a fresh check.
    ledger.delete(j.id);
    expect(await view(j.id)).toMatchObject({ status: 'locked', synced_at: null, safe_to_start: false });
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

describe('silence', () => {
  it('pays out by itself once the time is up, one job at a time, and retries later', async () => {
    const jobs = h.app.get(Jobs);
    const trigger = vi.spyOn(h.app.get(LockContract), 'trigger').mockResolvedValue(undefined);
    await h.db.query('DELETE FROM jobs');
    const t = Date.now();
    await jobs.payOutSilent(t + 365 * DAY * 1000);
    h.config.KEEPER_SECRET = Keypair.random().secret();
    try {
      const [a, b, c, owed] = [await job(), await job(), await job(), await job()];
      onLedger(a.job, { status: 'delivered', delivered_at: now() });
      onLedger(b.job, { status: 'disputed', delivered_at: now() + 1, disputed_at: now() + 1 });
      onLedger(c.job);
      onLedger(owed.job, { status: 'settled', outcome: 'refereed', to_freelancer: 1n, freelancer_due: 1n });
      for (const { job: j } of [a, b, c]) await view(j.id);
      const steps = () => trigger.mock.calls.map(([, step, terms]) => [step, terms.id]);
      await jobs.payOutSilent(t + 7 * DAY * 1000 - 60_000);
      expect(steps()).toEqual([]);
      const week = t + 7 * DAY * 1000 + 60_000;
      trigger.mockRejectedValueOnce(new Error('network'));
      await jobs.payOutSilent(week);
      await jobs.payOutSilent(week + 10_000);
      expect(steps()).toEqual([['claim', a.job.id]]);
      await jobs.payOutSilent(week + 60_000);
      expect(steps()).toHaveLength(2);
      trigger.mockClear();
      await view(owed.job.id);
      const month = t + 30 * DAY * 1000 + 60_000;
      for (let i = 0; i < 5; i++) await jobs.payOutSilent(month + i);
      expect(steps()).toEqual([['claim', a.job.id], ['split', b.job.id], ['withdraw', owed.job.id]]);
    } finally { h.config.KEEPER_SECRET = undefined; trigger.mockRestore(); }
  });
});

describe('preparing a step', () => {
  const post = (id: string, action: string, signer: string) => h.client().post(`/job/${id}/prepare`, { action, signer });

  it('hands the client a lock with the agreed terms', async () => {
    const { job: j } = await job();
    const client = newAddress();
    const r = await post(j.id, 'lock', client);
    expect(r).toMatchObject({ status: 200, body: { xdr: 'AAAA' } });
    expect(prepare).toHaveBeenCalledWith(LOCK, 'lock', { id: j.id, freelancer: j.freelancer, referee: REFEREE, amount: 8_000_000_000n, deliverySecs: 14 * DAY, reviewSecs: 7 * DAY }, client);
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

  it('does nothing with a job locked by a blocked client', async () => {
    const { job: j } = await job();
    const { client } = onLedger(j);
    const screen = vi.spyOn(h.stellar, 'screen').mockResolvedValue('blocked');
    await view(j.id);
    screen.mockResolvedValue('allowed');
    expect((await post(j.id, 'lock', newAddress())).body.error.code).toBe('JOB_NOT_WAITING');
    expect((await post(j.id, 'approve', client)).body.error.code).toBe('ACTION_NOT_ALLOWED');
    // It can only go back.
    expect((await post(j.id, 'refund', j.freelancer)).status).toBe(200);
    expect((await post(j.id, 'reclaim', newAddress())).body.error.code).toBe('WRONG_WALLET');
    expect((await post(j.id, 'reclaim', client)).status).toBe(200);
    onLedger(j, { client, status: 'settled', outcome: 'refunded' });
    expect(await view(j.id)).toMatchObject({ status: 'settled', outcome: 'refunded', problem: null, safe_to_start: false });
  });
});

describe('reading the contract', () => {
  const client = newAddress();
  const terms: Terms = {
    id: '11111111-1111-4111-8111-111111111111', freelancer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', referee: 'GBVO6AGTW3NOV5HMRS24YG6H2D5PZRPDSQYFVISZOOUIDSIFD3QBOJBF',
    amount: 8_000_000_000n, deliverySecs: 1_209_600, reviewSecs: 604_800,
  };
  const stored = (over: Record<string, xdr.ScVal> = {}) => {
    const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
    const i128 = (n: number) => nativeToScVal(BigInt(n), { type: 'i128' });
    const unit = (s: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(s)]);
    // The terms are stored too, but nothing reads them: the key already proves them.
    const fields: Record<string, xdr.ScVal> = {
      client: new Address(client).toScVal(), client_due: i128(0), deliver_by: u64(20), delivered_at: u64(15), disputed_at: xdr.ScVal.scvVoid(),
      freelancer_due: i128(0), locked_at: u64(10), outcome: unit('Open'), status: unit('Delivered'), to_freelancer: i128(0), ...over,
    };
    return xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
  };
  /** Answers the reads and the simulation behind one prepared step. */
  async function preparing(simulation: object, run: (c: LockContract) => Promise<void>, minResourceFee = '29482') {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        const { id, method, params } = JSON.parse(body);
        const result = method === 'getLedgerEntries' ? { latestLedger: 2, entries: [{ key: params.keys[0], lastModifiedLedgerSeq: 1, xdr: ACCOUNT }] }
          : { latestLedger: 2, events: [], minResourceFee, ...simulation };
        res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try { await run(new LockContract({ ...h.config, SOROBAN_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })); } finally { server.close(); }
  }
  // Account 7 with sequence number 41, as the ledger stores it.
  const signer = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
  const ACCOUNT = Buffer.concat([
    Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(32, 7), Buffer.from('000000003b9aca00', 'hex'), Buffer.from('0000000000000029', 'hex'),
    Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4), Buffer.from('01000000', 'hex'), Buffer.alloc(4), Buffer.alloc(4),
  ]).toString('base64');
  const estimate = (fee: string) => new SorobanDataBuilder().setResources(1_000_000, 0, 812).setResourceFee(fee).build().toXDR('base64');
  const answer = [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR('base64') }];

  it('allows for more writing than the simulation says, because it can say too little', async () =>
    preparing({ transactionData: estimate('29482'), results: answer }, async (c) => {
      const { xdr: ready } = await c.prepare(LOCK, 'approve', terms, signer);
      const tx = TransactionBuilder.fromXDR(ready, h.config.networkPassphrase) as Transaction;
      const data = tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } };
      const { resources, resourceFee } = data.v1.tx.ext.sorobanData;
      expect([resources.writeBytes, resources.instructions, resourceFee]).toEqual([1_836, 1_100_000, 129_482n]);
      expect(Number(tx.fee)).toBeGreaterThanOrEqual(129_482);
      expect(tx.source).toBe(signer);
    }));

  it('tells a missing wallet from a server that is down', async () => {
    const answer = async (status: number, body: object) => {
      const server = createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)).on('end', () => { res.statusCode = status; res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(b).id, ...body })); }); });
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
      const c = new LockContract({ ...h.config, SOROBAN_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      return c.prepare(LOCK, 'approve', terms, signer).finally(() => server.close());
    };
    await expect(answer(200, { result: { latestLedger: 2, entries: [] } })).rejects.toMatchObject({ code: 'PAYER_ACCOUNT_NOT_FOUND' });
    await expect(answer(500, {})).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });

  it('turns the contract’s refusals into plain words, and stops at a high fee', async () => {
    await preparing({ error: 'HostError: Error(Contract, #6)' }, (c) => expect(c.prepare(LOCK, 'lock', terms, signer)).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED', message: 'Something is already locked for this course.' }));
    await preparing({ error: 'HostError: Error(WasmVm, InvalidAction)' }, (c) => expect(c.prepare(LOCK, 'lock', terms, signer)).rejects.toMatchObject({ code: 'ACTION_FAILED' }));
    await preparing({ transactionData: estimate('10000001'), results: answer }, (c) => expect(c.prepare(LOCK, 'approve', terms, signer)).rejects.toMatchObject({ code: 'FEE_TOO_HIGH' }), '10000001');
  });

  it('decodes a stored lock, and refuses states it does not know', () => {
    expect(decodeLock(stored())).toEqual({
      client, locked_at: 10, deliver_by: 20, status: 'delivered', delivered_at: 15, disputed_at: undefined,
      outcome: undefined, to_freelancer: 0n, freelancer_due: 0n, client_due: 0n,
    });
    expect(() => decodeLock(stored({ status: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Paused')]) }))).toThrow('unexpected lock state');
    expect(() => decodeLock(stored({ outcome: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('toString')]) }))).toThrow('unexpected lock state');
  });
  it('works out the same key as the contract', () => {
    // The answer of `key(terms)` from the contract on testnet.
    expect(lockKey(terms).toString('hex')).toBe('6dab1413d7232872222acc5987e062ccb66460f5d1970df4a566802d5b2e02ff');
  });
  const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
  /** The contract's own entry, with the token it was deployed for. */
  const instance = (token: string) => xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(), contract: new Contract(LOCK).address().toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent,
    val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
      storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Token')]), val: new Address(token).toScVal() })],
    })),
  })).toXDR('base64');

  it('asks for all ids in one request, and matches answers to ids', async () => {
    const missing = { ...terms, amount: 1n, id: '22222222-2222-4222-8222-222222222222' };
    let calls = 0;
    let token = USDC;
    let behind = false;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        const { id, method, params } = JSON.parse(body);
        const reply = (result: object) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        if (method === 'getHealth') return behind ? res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'latency too high' } })) : reply({ status: 'healthy' });
        if (params.keys[0] === new Contract(LOCK).getFootprint().toXDR('base64')) return reply({ latestLedger: 2, entries: [{ key: params.keys[0], xdr: instance(token), lastModifiedLedgerSeq: 1 }] });
        calls++;
        const keys = (params.keys as string[]).map((k) => xdr.LedgerKey.fromXDR(k, 'base64'));
        const entries = keys.flatMap((key, i) => {
          if (key.type !== 'contractData') throw new Error('wrong key');
          const { contract, key: name, durability } = key.contractData;
          if (!name.toXDR('hex').includes(lockKey(terms).toString('hex'))) return [];
          const val = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key: name, durability, val: stored() }));
          return [{ key: params.keys[i], xdr: val.toXDR('base64'), lastModifiedLedgerSeq: 1 }];
        });
        reply({ latestLedger: 2, entries });
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const real = new LockContract({ ...h.config, SOROBAN_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      const found = await real.read([{ terms: missing, contract_id: LOCK }, { terms, contract_id: LOCK }]);
      expect([...found.keys()]).toEqual([terms.id]);
      expect(found.get(terms.id)).toMatchObject({ client, status: 'delivered' });
      expect(calls).toBe(1);
      // A server that fell behind the network, or a contract holding some other token, proves nothing.
      behind = true;
      await expect(real.read([{ terms, contract_id: LOCK }])).rejects.toThrow();
      behind = false;
      token = LOCK;
      const config = { ...h.config, SOROBAN_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      await expect(new LockContract(config).read([{ terms, contract_id: LOCK }])).rejects.toThrow('does not hold the configured USDC');
    } finally { server.close(); }
  });
});
