import { Inject, Injectable, Logger } from '@nestjs/common';
import { Address, BASE_FEE, Contract, nativeToScVal, rpc, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { Config, CONFIG } from './config';
import { ApiError } from './errors';
import { twice, withTimeout } from './stellar';

const SIGNING_WINDOW_SECS = 300;
/** The most a signer can be charged for one step: 1 XLM. It is usually a small fraction of that. */
const MAX_FEE_STROOPS = 10_000_000n;
/** RPC servers accept up to 200 keys in one read. */
export const MAX_READ = 200;

export type LockStatus = 'locked' | 'delivered' | 'disputed' | 'settled';
/** What the contract holds for one id. Amounts in stroops, times in unix seconds. */
export interface Lock {
  client: string; freelancer: string; referee: string; amount: bigint;
  locked_at: number; deliver_by: number; review_secs: number;
  status: LockStatus; delivered_at?: number; disputed_at?: number;
  outcome?: string; to_freelancer: bigint; freelancer_due: bigint; client_due: bigint;
}

/** Contract errors a person can cause by being early, late or second. See `LockError`. */
const REFUSALS: Record<number, string> = {
  2: 'This amount is more than one payment can lock.',
  6: 'Something is already locked for this job.',
  7: 'Nothing is locked for this job yet.',
  8: 'The job has moved on, so this can’t be done any more.',
  9: 'The time for this has passed.',
  10: 'It’s too early for this.',
  12: 'There is nothing left to pay out, or the wallet still can’t receive USDC.',
};

const OUTCOMES: Record<string, string | undefined> = {
  Open: undefined, Approved: 'approved', Silence: 'silence', Refunded: 'refunded', NotDelivered: 'not_delivered', Refereed: 'refereed', RefereeSilent: 'referee_silent',
};

const idBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
const optional = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));

/** Reads one stored lock. Throws on anything unexpected, so a contract we don't understand is never shown as money. */
export function decodeLock(value: xdr.ScVal): Lock {
  const raw = scValToNative(value) as Record<string, unknown>;
  const tag = (v: unknown) => String(Array.isArray(v) ? v[0] : v);
  const status = tag(raw.status).toLowerCase();
  const outcome = tag(raw.outcome);
  if (!['locked', 'delivered', 'disputed', 'settled'].includes(status) || !Object.hasOwn(OUTCOMES, outcome)) throw new Error(`unexpected lock state: ${status}, ${outcome}`);
  return {
    client: String(raw.client), freelancer: String(raw.freelancer), referee: String(raw.referee), amount: BigInt(raw.amount as bigint),
    locked_at: Number(raw.locked_at), deliver_by: Number(raw.deliver_by), review_secs: Number(raw.review_secs),
    status: status as LockStatus, delivered_at: optional(raw.delivered_at), disputed_at: optional(raw.disputed_at),
    outcome: OUTCOMES[outcome], to_freelancer: BigInt(raw.to_freelancer as bigint), freelancer_due: BigInt(raw.freelancer_due as bigint), client_due: BigInt(raw.client_due as bigint),
  };
}

export interface LockTerms { client: string; freelancer: string; referee: string; amount: bigint; deliverBy: number; reviewSecs: number }

@Injectable()
export class LockContract {
  private readonly log = new Logger('LockContract');
  private readonly rpc: rpc.Server;

  constructor(@Inject(CONFIG) private readonly config: Config) {
    this.rpc = new rpc.Server(config.SOROBAN_RPC_URL, { allowHttp: config.NODE_ENV !== 'production' });
  }

  /** Reads many locks in one request. Ids with nothing locked are absent from the result. */
  async read(jobs: { id: string; contract_id: string }[]): Promise<Map<string, Lock>> {
    const keys = new Map(jobs.slice(0, MAX_READ).map((j) => {
      const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Contract(j.contract_id).address().toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Lock'), xdr.ScVal.scvBytes(idBytes(j.id))]),
        durability: xdr.ContractDataDurability.persistent,
      }));
      return [key.toXDR('base64'), { id: j.id, key }];
    }));
    const found = new Map<string, Lock>();
    if (!keys.size) return found;
    const { entries } = await twice(() => withTimeout(this.rpc.getLedgerEntries(...[...keys.values()].map((k) => k.key)), 8_000));
    for (const e of entries) {
      const id = keys.get(e.key.toXDR('base64'))?.id;
      if (id && e.val.type === 'contractData') found.set(id, decodeLock(e.val.contractData.val));
    }
    return found;
  }

  lockArgs(id: string, t: LockTerms): xdr.ScVal[] {
    const who = (a: string) => new Address(a).toScVal();
    const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
    return [xdr.ScVal.scvBytes(idBytes(id)), who(t.client), who(t.freelancer), who(t.referee), nativeToScVal(t.amount, { type: 'i128' }), u64(t.deliverBy), u64(t.reviewSecs)];
  }

  /**
   * One unsigned contract call, checked by simulating it first. The signer is also the
   * transaction source, so signing the transaction is the only approval it needs.
   */
  async prepare(contractId: string, method: string, id: string, signer: string, args: xdr.ScVal[] = [xdr.ScVal.scvBytes(idBytes(id))]): Promise<{ xdr: string }> {
    let tx, sim;
    try {
      const source = await twice(() => withTimeout(this.rpc.getAccount(signer), 6_000));
      tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.config.networkPassphrase })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(SIGNING_WINDOW_SECS)
        .build();
      sim = await twice(() => withTimeout(this.rpc.simulateTransaction(tx!), 8_000));
    } catch (err) {
      const message = (err as Error).message ?? '';
      if (/account not found/i.test(message)) throw new ApiError(422, 'PAYER_ACCOUNT_NOT_FOUND', 'This wallet has not been activated on the Stellar network yet.');
      this.log.error(`${method} could not be prepared: ${message}`);
      throw new ApiError(503, 'LEDGER_UNAVAILABLE', 'The Stellar network could not be reached. Try again in a moment.');
    }
    if (rpc.Api.isSimulationError(sim)) {
      const code = Number(/Error\(Contract, #(\d+)\)/.exec(sim.error)?.[1]);
      if (REFUSALS[code]) throw new ApiError(409, 'ACTION_NOT_ALLOWED', REFUSALS[code]);
      this.log.error(`${method} simulation failed: ${sim.error.slice(0, 500)}`);
      throw new ApiError(422, 'ACTION_FAILED', 'The Stellar network refused this step. Nothing was sent.');
    }
    const ready = rpc.assembleTransaction(tx, sim).build();
    if (BigInt(ready.fee) > MAX_FEE_STROOPS) {
      this.log.error(`${method} would cost ${ready.fee} stroops`);
      throw new ApiError(503, 'FEE_TOO_HIGH', 'Network fees are unusually high right now. Try again later.');
    }
    return { xdr: ready.toXDR() };
  }
}
