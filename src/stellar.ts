import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  Account, Asset, Contract, Horizon, MuxedAccount, nativeToScVal, NotFoundError, Operation, rpc, scValToNative, StrKey, TransactionBuilder,
} from '@stellar/stellar-sdk';
import { Config, CONFIG } from './config';
import { ApiError } from './errors';

/** The most a payer can be charged in network fees: 0.001 XLM. The network usually takes far less. */
const MAX_FEE_STROOPS = '10000';
const SIGNING_WINDOW_SECS = 300;

/** Decimal string to integer stroops. No floats anywhere near money. */
export function toStroops(v: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(v);
  if (!m) throw new Error(`not a USDC amount: ${v}`);
  return BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0'));
}

export const fromStroops = (v: bigint): string => `${v / 10_000_000n}.${(v % 10_000_000n).toString().padStart(7, '0')}`;

export const isAccountAddress = (v: string): boolean => StrKey.isValidEd25519PublicKey(v);

export const muxedAddress = (base: string, id: string): string => new MuxedAccount(new Account(base, '0'), id).accountId();

export type Screening = 'allowed' | 'blocked';

@Injectable()
export class Stellar {
  private readonly log = new Logger('Stellar');
  private readonly horizon: Horizon.Server;
  private readonly soroban: rpc.Server;

  constructor(@Inject(CONFIG) private readonly config: Config) {
    const allowHttp = config.NODE_ENV !== 'production';
    this.horizon = new Horizon.Server(config.HORIZON_URL, { allowHttp });
    this.soroban = new rpc.Server(config.SOROBAN_RPC_URL, { allowHttp });
  }

  /** undefined when the account does not exist on the ledger. */
  async loadAccount(address: string): Promise<Horizon.AccountResponse | undefined> {
    try {
      return await twice(() => withTimeout(this.horizon.loadAccount(address), 6_000));
    } catch (err) {
      if (isNotFound(err)) return undefined;
      this.log.error(`Horizon account lookup failed: ${(err as Error).message}`);
      throw new ApiError(503, 'HORIZON_UNAVAILABLE', 'The Stellar network could not be reached. Try again in a moment.');
    }
  }

  /** Spendable USDC in stroops, or undefined when there is no usable trustline to the right issuer. */
  usdcBalance(account: Horizon.AccountResponse): bigint | undefined {
    for (const b of account.balances) {
      if (
        b.asset_type === 'credit_alphanum4' && b.asset_code === 'USDC' &&
        b.asset_issuer === this.config.USDC_ISSUER && b.is_authorized !== false
      ) {
        return toStroops(b.balance) - toStroops(b.selling_liabilities);
      }
    }
    return undefined;
  }

  /**
   * Asks the on-chain compliance contract about a payer. Fails closed: when the
   * contract can't be read, no transaction is built.
   */
  async screen(address: string): Promise<Screening> {
    try {
      const tx = new TransactionBuilder(new Account(address, '0'), { fee: '100', networkPassphrase: this.config.networkPassphrase })
        .addOperation(new Contract(this.config.COMPLIANCE_CONTRACT_ID).call('status', nativeToScVal(address, { type: 'address' })))
        .setTimeout(30)
        .build();
      const sim = await twice(() => withTimeout(this.soroban.simulateTransaction(tx), 6_000));
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error('error' in sim ? String(sim.error) : 'no result');
      return interpretStatus(scValToNative(sim.result.retval), this.config.COMPLIANCE_UNKNOWN_POLICY);
    } catch (err) {
      this.log.error(`Compliance check failed: ${(err as Error).message}`);
      throw new ApiError(503, 'COMPLIANCE_UNAVAILABLE', 'We could not run the required payer check. Try again in a moment.');
    }
  }

  /** An unsigned USDC payment. Stargate never signs it and holds no key that could. */
  buildPayment(payer: Horizon.AccountResponse, to: string, amount: string, expiresAt: Date): { xdr: string; maxTime: number } {
    const maxTime = Math.min(Math.floor(expiresAt.getTime() / 1000), Math.floor(Date.now() / 1000) + SIGNING_WINDOW_SECS);
    const xdr = new TransactionBuilder(payer, {
      fee: MAX_FEE_STROOPS,
      networkPassphrase: this.config.networkPassphrase,
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(Operation.payment({ destination: to, asset: new Asset('USDC', this.config.USDC_ISSUER), amount }))
      .build()
      .toXDR();
    return { xdr, maxTime };
  }
}

/** `raw` is the contract's AddressStatus enum: ['Blocked'], ['AllowedUntil', 123n], … */
export function interpretStatus(raw: unknown, unknownPolicy: 'allow' | 'deny', nowSecs = Math.floor(Date.now() / 1000)): Screening {
  const [tag, until] = Array.isArray(raw) ? raw : [raw];
  const fallback: Screening = unknownPolicy === 'allow' ? 'allowed' : 'blocked';
  switch (tag) {
    case 'Blocked': return 'blocked';
    case 'Allowed': return 'allowed';
    case 'AllowedUntil': return BigInt(until as bigint) > BigInt(nowSecs) ? 'allowed' : fallback;
    case 'Unknown': return fallback;
    default: throw new Error(`unexpected compliance status: ${String(tag)}`);
  }
}

const isNotFound = (err: unknown) =>
  err instanceof NotFoundError || (err as { response?: { status?: number } })?.response?.status === 404;

/** Reads only: one retry, so a single dropped request doesn't stop a payer. */
export async function twice<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (isNotFound(err)) throw err;
    return read();
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`timed out after ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
