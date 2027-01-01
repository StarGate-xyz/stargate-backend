import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Account, Address, Asset, Contract, Keypair, nativeToScVal, rpc, scValToNative, SorobanDataBuilder, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { Config, CONFIG } from './config';
import { ApiError } from './errors';
import { twice, withTimeout } from './stellar';

const SIGNING_WINDOW_SECS = 300;
/** The most a signer can be charged for one step: 1 XLM. It is usually a small fraction of that. */
const MAX_FEE_STROOPS = 10_000_000n;
/** What we bid to get into a ledger. The lowest bid can be left out for minutes when the network is busy. */
const INCLUSION_FEE_STROOPS = '10000';
/** Pays for the margin below: 0.01 XLM. */
const MARGIN_FEE_STROOPS = 100_000n;
/** RPC servers accept up to 200 keys in one read. */
export const MAX_READ = 200;

export type LockStatus = 'locked' | 'delivered' | 'disputed' | 'settled';
/** What the contract holds under one key. The terms aren't read back: the key is their hash. Amounts in stroops, times in unix seconds. */
export interface Lock {
  client: string; locked_at: number; deliver_by: number;
  status: LockStatus; delivered_at?: number; disputed_at?: number;
  outcome?: string; to_freelancer: bigint; freelancer_due: bigint; client_due: bigint;
}

/** Contract errors a person can cause by being early, late or second. See `LockError`. */
const REFUSALS: Record<number, string> = {
  2: 'This amount is more than one payment can lock.',
  6: 'Something is already locked for this course.',
  7: 'Nothing is locked for this course yet.',
  8: 'The course has moved on, so this can’t be done any more.',
  9: 'The time for this has passed.',
  10: 'It’s too early for this.',
  12: 'There is nothing left to pay out, or the wallet still can’t receive USDC.',
};

const OUTCOMES: Record<string, string | undefined> = {
  Open: undefined, Approved: 'approved', Silence: 'silence', Refunded: 'refunded', NotDelivered: 'not_delivered', Refereed: 'refereed', RefereeSilent: 'referee_silent',
};

const optional = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));

/** Reads one stored lock. Throws on anything unexpected, so a contract we don't understand is never shown as money. */
export function decodeLock(value: xdr.ScVal): Lock {
  const raw = scValToNative(value) as Record<string, unknown>;
  const tag = (v: unknown) => String(Array.isArray(v) ? v[0] : v);
  const status = tag(raw.status).toLowerCase();
  const outcome = tag(raw.outcome);
  if (!['locked', 'delivered', 'disputed', 'settled'].includes(status) || !Object.hasOwn(OUTCOMES, outcome)) throw new Error(`unexpected lock state: ${status}, ${outcome}`);
  return {
    client: String(raw.client), locked_at: Number(raw.locked_at), deliver_by: Number(raw.deliver_by),
    status: status as LockStatus, delivered_at: optional(raw.delivered_at), disputed_at: optional(raw.disputed_at),
    outcome: OUTCOMES[outcome], to_freelancer: BigInt(raw.to_freelancer as bigint), freelancer_due: BigInt(raw.freelancer_due as bigint), client_due: BigInt(raw.client_due as bigint),
  };
}

/** What both sides agreed. `id` is the job's. */
export interface Terms { id: string; freelancer: string; referee: string; amount: bigint; deliverySecs: number; reviewSecs: number }

function termsValue(t: Terms): xdr.ScVal {
  const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
  // The contract stores struct fields sorted by name, and the key is a hash of exactly these bytes.
  const fields: [string, xdr.ScVal][] = [
    ['amount', nativeToScVal(t.amount, { type: 'i128' })],
    ['delivery_secs', u64(t.deliverySecs)],
    ['freelancer', new Address(t.freelancer).toScVal()],
    ['id', xdr.ScVal.scvBytes(Buffer.from(t.id.replaceAll('-', ''), 'hex'))],
    ['referee', new Address(t.referee).toScVal()],
    ['review_secs', u64(t.reviewSecs)],
  ];
  return xdr.ScVal.scvMap(fields.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
}

/** Where the contract keeps a lock with these terms. A lock found here has these terms and no others. */
export const lockKey = (t: Terms): Buffer => createHash('sha256').update(termsValue(t).toXDR()).digest();

@Injectable()
export class LockContract {
  private readonly log = new Logger('LockContract');
  private readonly rpc: rpc.Server;
  /** Contracts seen to hold our USDC. That is fixed when a contract is deployed. */
  private readonly holdsUsdc = new Set<string>();

  constructor(@Inject(CONFIG) private readonly config: Config) {
    this.rpc = new rpc.Server(config.SOROBAN_RPC_URL, { allowHttp: config.NODE_ENV !== 'production' });
  }

  /** The token isn't part of a job's terms, so a contract that holds another one must never turn a light green. */
  private async requireUsdc(contractIds: Iterable<string>) {
    for (const id of new Set(contractIds)) {
      if (this.holdsUsdc.has(id)) continue;
      const { entries: [found] } = await twice(() => withTimeout(this.rpc.getLedgerEntries(new Contract(id).getFootprint()), 8_000));
      if (found?.val.type !== 'contractData' || found.val.contractData.val.type !== 'scvContractInstance') throw new Error(`no contract at ${id}`);
      const token = found.val.contractData.val.instance.storage?.find((e) => String(scValToNative(e.key)) === 'Token');
      const usdc = new Asset('USDC', this.config.USDC_ISSUER).contractId(this.config.networkPassphrase);
      if (!token || scValToNative(token.val) !== usdc) throw new Error(`${id} does not hold the configured USDC`);
      this.holdsUsdc.add(id);
    }
  }

  /** Reads many locks in one request. Jobs with nothing locked are absent from the result. */
  async read(jobs: { contract_id: string; terms: Terms }[]): Promise<Map<string, Lock>> {
    const keys = new Map(jobs.slice(0, MAX_READ).map((j) => {
      const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Contract(j.contract_id).address().toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Lock'), xdr.ScVal.scvBytes(lockKey(j.terms))]),
        durability: xdr.ContractDataDurability.persistent,
      }));
      return [key.toXDR('base64'), { id: j.terms.id, key }];
    }));
    const found = new Map<string, Lock>();
    if (!keys.size) return found;
    const [{ entries }] = await Promise.all([
      twice(() => withTimeout(this.rpc.getLedgerEntries(...[...keys.values()].map((k) => k.key)), 8_000)),
      // Fails when the server has fallen behind the network: an old answer must not pass for a new one.
      twice(() => withTimeout(this.rpc.getHealth(), 8_000)),
      this.requireUsdc(jobs.map((j) => j.contract_id)),
    ]);
    for (const e of entries) {
      const id = keys.get(e.key.toXDR('base64'))?.id;
      if (!id || e.val.type !== 'contractData') continue;
      // One lock we can't read must not hide the others.
      try { found.set(id, decodeLock(e.val.contractData.val)); } catch (err) { this.log.error(`lock of job ${id}: ${(err as Error).message}`); }
    }
    return found;
  }

  /** The SDK's own `getAccount` reports every failure as "not found", even when the server is down. */
  private async account(address: string): Promise<Account> {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }));
    const { entries: [found] } = await twice(() => withTimeout(this.rpc.getLedgerEntries(key), 6_000));
    if (found?.val.type !== 'account') throw new ApiError(422, 'PAYER_ACCOUNT_NOT_FOUND', 'This wallet has not been activated on the Stellar network yet.');
    return new Account(address, String(found.val.account.seqNum));
  }

  /** Signs and sends a step that needs nobody's permission. The sync sees the result on the ledger. */
  async trigger(contractId: string, method: 'claim' | 'split' | 'withdraw', terms: Terms, keeper: Keypair): Promise<void> {
    const { xdr: ready } = await this.prepare(contractId, method, terms, keeper.publicKey());
    const tx = TransactionBuilder.fromXDR(ready, this.config.networkPassphrase);
    tx.sign(keeper);
    const sent = await withTimeout(this.rpc.sendTransaction(tx), 8_000);
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') throw new Error(`${method} not accepted: ${sent.status}`);
  }

  /**
   * One unsigned contract call, checked by simulating it first. The signer is also the
   * transaction source, so signing the transaction is the only approval it needs.
   */
  async prepare(contractId: string, method: string, terms: Terms, signer: string): Promise<{ xdr: string }> {
    const args = method === 'lock' ? [new Address(signer).toScVal(), termsValue(terms)] : [xdr.ScVal.scvBytes(lockKey(terms))];
    let tx, sim;
    try {
      const source = await this.account(signer);
      tx = new TransactionBuilder(source, { fee: INCLUSION_FEE_STROOPS, networkPassphrase: this.config.networkPassphrase })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(SIGNING_WINDOW_SECS)
        .build();
      sim = await twice(() => withTimeout(this.rpc.simulateTransaction(tx!), 8_000));
    } catch (err) {
      if (err instanceof ApiError) throw err;
      this.log.error(`${method} could not be prepared: ${(err as Error).message}`);
      throw new ApiError(503, 'LEDGER_UNAVAILABLE', 'The Stellar network could not be reached. Try again in a moment.');
    }
    if (rpc.Api.isSimulationError(sim)) {
      const code = Number(/Error\(Contract, #(\d+)\)/.exec(sim.error)?.[1]);
      if (REFUSALS[code]) throw new ApiError(409, 'ACTION_NOT_ALLOWED', REFUSALS[code]);
      this.log.error(`${method} simulation failed: ${sim.error.slice(0, 500)}`);
      throw new ApiError(422, 'ACTION_FAILED', 'The Stellar network refused this step. Nothing was sent.');
    }
    /*
     * When a share can't be delivered, the simulation leaves the contract's own balance entry
     * (224 bytes) out of its write estimate, and the network then refuses the whole call. State
     * can also change between now and the signature. So allow for more; unused fees come back.
     */
    const { instructions, diskReadBytes, writeBytes } = sim.transactionData.build().resources;
    sim.transactionData = new SorobanDataBuilder(sim.transactionData.build())
      .setResources(Math.ceil(instructions * 1.1), diskReadBytes, writeBytes + 1_024)
      .setResourceFee(sim.transactionData.build().resourceFee + MARGIN_FEE_STROOPS);
    const ready = rpc.assembleTransaction(tx, sim).build();
    if (BigInt(ready.fee) > MAX_FEE_STROOPS) {
      this.log.error(`${method} would cost ${ready.fee} stroops`);
      throw new ApiError(503, 'FEE_TOO_HIGH', 'Network fees are unusually high right now. Try again later.');
    }
    return { xdr: ready.toXDR() };
  }
}
