import { Body, Controller, Get, HttpCode, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Auth, Me, Merchant } from './auth';
import { Config, CONFIG } from './config';
import { Db } from './db';
import { ApiError, notFound, Zod } from './errors';
import { Lock, LockContract, MAX_READ } from './lock';
import { Id } from './merchants';
import { fromStroops, isAccountAddress, Stellar, toStroops } from './stellar';

const DAY = 86_400;
const REVIEW_SECS = 7 * DAY;
const SYNC_MS = 10_000;
/** A page view re-reads the ledger, but not more often than this for one job. */
const FRESH_MS = 3_000;
/** The signing window (5 minutes) and slow signers: how far the locked deadline may be from the agreed one. */
const DEADLINE_SLACK_SECS = 600;

const AMOUNT = /^\d{1,11}(\.\d{1,7})?$/;
const Create = z.object({
  title: z.string().trim().min(1).max(120),
  amount_usdc: z.string().regex(AMOUNT, 'must be a decimal string with up to 7 places, like "800.00"')
    .refine((v) => !AMOUNT.test(v) || toStroops(v) > 0n, 'must be more than zero'),
  deliver_in_days: z.number().int().min(1).max(60).default(14),
});
const List = z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).default(25) });
const Prepare = z.object({
  action: z.enum(['lock', 'approve', 'dispute', 'reclaim', 'deliver', 'refund', 'claim', 'split', 'withdraw']),
  signer: z.string().max(100),
});
/** Whose signature the contract wants. Anyone may trigger the rest, since the money can only go one way. */
const SIGNER: Partial<Record<z.infer<typeof Prepare>['action'], 'client' | 'freelancer'>> = {
  approve: 'client', dispute: 'client', reclaim: 'client', deliver: 'freelancer', refund: 'freelancer',
};

export interface Job {
  id: string; title: string; amount_usdc: string; freelancer: string; referee: string; contract_id: string; deliver_days: number; review_secs: number;
  status: string; outcome: string | null; problem: string | null; client: string | null; synced_at: string | null;
}
const COLS = `id, title, amount_usdc, freelancer, referee, contract_id, deliver_days, review_secs, status, outcome, problem, client,
  locked_at, deliver_by, delivered_at, delivered_at + make_interval(secs => review_secs) AS review_ends,
  disputed_at, disputed_at + interval '30 days' AS referee_ends, to_freelancer, freelancer_due, client_due, synced_at, created_at`;
const RANK = `array_position(ARRAY['waiting','locked','delivered','disputed','settled'], `;

/** Is what sits on the ledger exactly what both sides agreed? */
export function matchesTerms(job: Pick<Job, 'amount_usdc' | 'freelancer' | 'referee' | 'deliver_days' | 'review_secs'>, lock: Lock): boolean {
  return lock.amount === toStroops(job.amount_usdc) && lock.freelancer === job.freelancer && lock.referee === job.referee
    && lock.review_secs === job.review_secs
    && Math.abs(lock.deliver_by - lock.locked_at - job.deliver_days * DAY) <= DEADLINE_SLACK_SECS;
}

@Injectable()
export class Jobs implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Jobs');
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    @Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config,
    @Inject(LockContract) private readonly lock: LockContract, @Inject(Stellar) private readonly stellar: Stellar,
  ) {}

  onModuleInit() {
    if (this.config.NODE_ENV !== 'test') this.schedule();
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.syncOpen().catch((err: Error) => this.log.error(`sync failed: ${err.message}`)).finally(() => this.schedule());
    }, SYNC_MS);
  }

  /** Re-reads the jobs that can still change, longest unread first. */
  async syncOpen() {
    const jobs = await this.db.query<Job>(
      `SELECT ${COLS} FROM jobs
       WHERE status IN ('locked','delivered','disputed') OR freelancer_due > 0 OR client_due > 0
          OR (status = 'waiting' AND problem IS NULL AND prepared_at > now() - interval '1 hour')
       ORDER BY synced_at NULLS FIRST LIMIT ${MAX_READ}`);
    await this.sync(jobs);
  }

  /** Copies the ledger's state into our rows. The only code that moves a job forward. */
  async sync(jobs: Job[]) {
    if (!jobs.length) return;
    const locks = await this.lock.read(jobs);
    for (const job of jobs) {
      const lock = locks.get(job.id);
      try {
        if (lock) await this.apply(job, lock);
        else await this.db.query('UPDATE jobs SET synced_at = now() WHERE id = $1', [job.id]);
      } catch (err) {
        // One bad job must not stop the others.
        this.log.error(`job ${job.id} not synced: ${(err as Error).message}`);
      }
    }
  }

  private async apply(job: Job, lock: Lock) {
    let problem: string | null = null;
    if (!matchesTerms(job, lock)) problem = 'terms_mismatch';
    // A client can call the contract without us, so whoever locked is screened before the job turns green.
    else if (job.status === 'waiting' && (await this.stellar.screen(lock.client)) === 'blocked') problem = 'client_blocked';
    if (problem) {
      const [flagged] = await this.db.query(`UPDATE jobs SET problem = $2, synced_at = now() WHERE id = $1 AND status = 'waiting' AND problem IS NULL RETURNING id`, [job.id, problem]);
      if (flagged) this.log.warn(`job ${job.id}: ${problem}`);
      return;
    }
    await this.db.query(
      `UPDATE jobs SET status = $2, outcome = $3, client = $4, locked_at = to_timestamp($5), deliver_by = to_timestamp($6),
         delivered_at = to_timestamp($7), disputed_at = to_timestamp($8), to_freelancer = $9, freelancer_due = $10, client_due = $11, synced_at = now()
       WHERE id = $1 AND problem IS NULL AND ${RANK}status) <= ${RANK}$2)`,
      [job.id, lock.status, lock.outcome ?? null, lock.client, lock.locked_at, lock.deliver_by, lock.delivered_at ?? null, lock.disputed_at ?? null,
        lock.status === 'settled' ? fromStroops(lock.to_freelancer) : null, fromStroops(lock.freelancer_due), fromStroops(lock.client_due)]);
  }

  async find(id: string, merchantId?: string): Promise<Job> {
    const read = () => this.db.one<Job>(`SELECT ${COLS} FROM jobs WHERE id = $1 AND ($2::uuid IS NULL OR merchant_id = $2)`, [id, merchantId ?? null]);
    const job = await read();
    if (!job) throw notFound('job');
    if (job.synced_at && Date.now() - Date.parse(job.synced_at) < FRESH_MS) return job;
    try {
      await this.sync([job]);
    } catch (err) {
      // `synced_at` tells the reader how old this is.
      this.log.warn(`job ${id} shown without a fresh read: ${(err as Error).message}`);
      return job;
    }
    return (await read())!;
  }

  present = <T extends { id: string }>(job: T) => ({ ...job, job_url: `${this.config.APP_URL}/job/${job.id}` });

  async create(me: Merchant, body: z.infer<typeof Create>) {
    if (!me.stellar_address) throw new ApiError(409, 'PAYOUT_ADDRESS_REQUIRED', 'Add a payout address before creating jobs.');
    if (toStroops(body.amount_usdc) > toStroops(this.config.LOCK_MAX_USDC)) {
      throw new ApiError(422, 'AMOUNT_TOO_LARGE', `One job can lock at most ${this.config.LOCK_MAX_USDC} USDC for now.`);
    }
    return this.present((await this.db.one<Job>(
      `INSERT INTO jobs (merchant_id, title, amount_usdc, freelancer, referee, contract_id, deliver_days, review_secs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLS}`,
      [me.id, body.title, body.amount_usdc, me.stellar_address, this.config.LOCK_REFEREE, this.config.LOCK_CONTRACT_ID, body.deliver_in_days, REVIEW_SECS]))!);
  }

  async list(merchantId: string, f: z.infer<typeof List>) {
    let after: [string, string] | undefined;
    if (f.cursor) {
      const [ts, id] = Buffer.from(f.cursor, 'base64url').toString().split('|');
      if (!ts || Number.isNaN(Date.parse(ts)) || !Id.safeParse(id).success) throw new ApiError(400, 'VALIDATION_FAILED', 'cursor: not a valid cursor');
      after = [ts, id!];
    }
    const rows = await this.db.query<Job & { ts: string }>(
      `SELECT ${COLS}, created_at::text AS ts FROM jobs
       WHERE merchant_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
       ORDER BY created_at DESC, id DESC LIMIT $4`, [merchantId, after?.[0] ?? null, after?.[1] ?? null, f.limit + 1]);
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      jobs: page.map(({ ts: _, ...row }) => this.present(row)),
      next_cursor: rows.length > f.limit && last ? Buffer.from(`${last.ts}|${last.id}`).toString('base64url') : null,
    };
  }

  async prepare(id: string, { action, signer }: z.infer<typeof Prepare>) {
    if (!isAccountAddress(signer)) throw new ApiError(422, 'INVALID_ADDRESS', 'That is not a Stellar account address.');
    const job = await this.find(id);
    if (action === 'lock') return this.prepareLock(job, signer);
    if (job.problem || job.status === 'waiting') throw new ApiError(409, 'ACTION_NOT_ALLOWED', 'Nothing is locked for this job yet.');
    const party = SIGNER[action];
    if (party && signer !== job[party]) {
      throw new ApiError(403, 'WRONG_WALLET', party === 'client' ? 'Use the wallet that locked the payment.' : 'Use the wallet this job pays out to.');
    }
    return { ...(await this.lock.prepare(job.contract_id, action, id, signer)), network_passphrase: this.config.networkPassphrase };
  }

  private async prepareLock(job: Job, client: string) {
    if (job.status !== 'waiting' || job.problem) throw new ApiError(409, 'JOB_NOT_WAITING', 'This job can no longer be locked.');
    if (client === job.freelancer || client === job.referee) throw new ApiError(422, 'WRONG_WALLET', 'The client needs a different wallet from the freelancer and the referee.');
    if ((await this.stellar.screen(client)) === 'blocked') throw new ApiError(403, 'PAYER_BLOCKED', 'This wallet cannot be used to pay for this job.');
    const [account, payee] = await Promise.all([this.stellar.loadAccount(client), this.stellar.loadAccount(job.freelancer)]);
    if (!account) throw new ApiError(422, 'PAYER_ACCOUNT_NOT_FOUND', 'This wallet has not been activated on the Stellar network yet.');
    const amount = toStroops(job.amount_usdc);
    const balance = this.stellar.usdcBalance(account);
    if (balance === undefined) throw new ApiError(422, 'PAYER_NO_USDC_TRUSTLINE', 'This wallet does not hold USDC.');
    if (balance < amount) throw new ApiError(422, 'PAYER_INSUFFICIENT_USDC', 'This wallet does not have enough USDC.');
    if (!payee || this.stellar.usdcBalance(payee) === undefined) {
      throw new ApiError(409, 'FREELANCER_CANNOT_RECEIVE', 'The freelancer’s wallet can’t receive USDC right now. Ask them to fix it before you lock anything.');
    }
    // Before the transaction is handed out, so the sync is already watching when it lands.
    await this.db.query('UPDATE jobs SET prepared_at = now() WHERE id = $1', [job.id]);
    const deliverBy = Math.floor(Date.now() / 1000) + job.deliver_days * DAY;
    const args = this.lock.lockArgs(job.id, { client, freelancer: job.freelancer, referee: job.referee, amount, deliverBy, reviewSecs: job.review_secs });
    return { ...(await this.lock.prepare(job.contract_id, 'lock', job.id, client, args)), network_passphrase: this.config.networkPassphrase };
  }
}

@Controller('jobs')
@Auth('session-or-key')
export class JobsController {
  constructor(@Inject(Jobs) private readonly jobs: Jobs) {}

  @Post()
  async create(@Me() me: Merchant, @Body(new Zod(Create)) body: z.infer<typeof Create>) {
    return { job: await this.jobs.create(me, body) };
  }

  @Get()
  list(@Me() me: Merchant, @Query(new Zod(List)) q: z.infer<typeof List>) {
    return this.jobs.list(me.id, q);
  }

  @Get(':id')
  async get(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    return { job: this.jobs.present(await this.jobs.find(id, me.id)) };
  }
}

/** What both sides see through the link. The id is the only key to it, as with a checkout. */
@Controller('job/:id')
export class JobLinkController {
  constructor(@Inject(Jobs) private readonly jobs: Jobs, @Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  @Get()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async view(@Param('id', new Zod(Id)) id: string) {
    const job = this.jobs.present(await this.jobs.find(id));
    const from = await this.db.one<{ name: string }>('SELECT m.name FROM merchants m JOIN jobs j ON j.merchant_id = m.id WHERE j.id = $1', [id]);
    const { STELLAR_NETWORK: name, networkPassphrase: passphrase, HORIZON_URL: horizon_url, USDC_ISSUER: usdc_issuer } = this.config;
    return { job: { ...job, freelancer_name: from!.name }, network: { name, passphrase, horizon_url, usdc_issuer } };
  }

  @Post('prepare')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  prepare(@Param('id', new Zod(Id)) id: string, @Body(new Zod(Prepare)) body: z.infer<typeof Prepare>) {
    return this.jobs.prepare(id, body);
  }
}
