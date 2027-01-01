import { Body, Controller, Get, HttpCode, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Param, Post, Query } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Auth, Me, Merchant } from './auth';
import { Config, CONFIG } from './config';
import { Db } from './db';
import { ApiError, notFound, Zod } from './errors';
import { Lock, LockContract, MAX_READ, Terms } from './lock';
import { Id } from './merchants';
import { fromStroops, isAccountAddress, Stellar, toStroops } from './stellar';

const DAY = 86_400;
const REVIEW_SECS = 7 * DAY;
const SYNC_MS = 10_000;
/** A page view re-reads the ledger, but not more often than this for one job. */
const FRESH_MS = 3_000;

/** Older than this, a read of the ledger no longer proves that the money is there. */
const STALE_MS = 120_000;
/** A wallet that couldn't receive a share probably still can't a minute later. */
const RETRY_MS = { claim: 60_000, split: 60_000, withdraw: 3_600_000 };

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
  status: string; outcome: string | null; problem: string | null; client: string | null; deliver_by: string | null; synced_at: string | null;
}
const COLS = `id, title, amount_usdc, freelancer, referee, contract_id, deliver_days, review_secs, status, outcome, problem, client,
  locked_at, deliver_by, delivered_at, delivered_at + make_interval(secs => review_secs) AS review_ends,
  disputed_at, disputed_at + interval '30 days' AS referee_ends, to_freelancer, freelancer_due, client_due, synced_at, created_at`;
const RANK = `array_position(ARRAY['waiting','locked','delivered','disputed','settled'], `;

const termsOf = (j: Pick<Job, 'id' | 'freelancer' | 'referee' | 'amount_usdc' | 'deliver_days' | 'review_secs'>): Terms => ({
  id: j.id, freelancer: j.freelancer, referee: j.referee, amount: toStroops(j.amount_usdc), deliverySecs: j.deliver_days * DAY, reviewSecs: j.review_secs,
});

@Injectable()
export class Jobs implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Jobs');
  private timer?: NodeJS.Timeout;
  private stopped = false;
  /** When we last tried to pay out a job, so one that keeps failing doesn't hold up the rest. */
  private readonly tried = new Map<string, number>();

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
      this.syncOpen().catch((err: Error) => this.log.error(`sync failed: ${err.message}`)).then(() => this.payOutSilent()).catch((err: Error) => this.log.error(`payouts failed: ${err.message}`)).finally(() => this.schedule());
    }, SYNC_MS);
  }

  /** Re-reads the jobs that can still change, longest unread first. */
  async syncOpen() {
    const jobs = await this.db.query<Job>(
      `SELECT ${COLS} FROM jobs
       WHERE status IN ('locked','delivered','disputed') OR freelancer_due > 0 OR client_due > 0
          OR problem IS NOT NULL OR (status = 'waiting' AND prepared_at > now() - interval '1 hour')
       ORDER BY synced_at NULLS FIRST LIMIT ${MAX_READ}`);
    await this.sync(jobs);
  }

  /**
   * Silence pays: finishes jobs whose review, or whose referee's time, ran out. One step per
   * round, because each uses the keeper account's next sequence number.
   */
  async payOutSilent(now = Date.now()) {
    if (!this.config.KEEPER_SECRET) return;
    const due = await this.db.query<Job & { step: 'claim' | 'split' | 'withdraw' }>(
      `SELECT ${COLS}, CASE status WHEN 'delivered' THEN 'claim' WHEN 'disputed' THEN 'split' ELSE 'withdraw' END AS step FROM jobs
       WHERE (status = 'delivered' AND delivered_at + make_interval(secs => review_secs) < to_timestamp($1))
          OR (status = 'disputed' AND disputed_at + interval '30 days' < to_timestamp($1))
          OR freelancer_due > 0 OR client_due > 0
       ORDER BY status = 'settled', delivered_at LIMIT 500`, [now / 1000]);
    for (const [key, at] of this.tried) if (at < now - RETRY_MS.withdraw) this.tried.delete(key);
    // Whoever waited longest since our last try goes first, so a few that keep failing can't block the rest.
    const last = (d: (typeof due)[number]) => this.tried.get(`${d.id} ${d.step}`) ?? 0;
    const next = due.filter((d) => now - last(d) >= RETRY_MS[d.step]).sort((a, b) => last(a) - last(b))[0];
    if (!next) return;
    this.tried.set(`${next.id} ${next.step}`, now);
    try {
      await this.lock.trigger(next.contract_id, next.step, termsOf(next), Keypair.fromSecret(this.config.KEEPER_SECRET));
      this.log.log(`${next.step} sent for job ${next.id}`);
    } catch (err) {
      this.log.warn(`${next.step} for job ${next.id} failed, will retry: ${(err as Error).message}`);
    }
  }

  /** Copies the ledger's state into our rows. The only code that moves a job forward. */
  async sync(jobs: Job[]) {
    if (!jobs.length) return;
    const locks = await this.lock.read(jobs.map((j) => ({ contract_id: j.contract_id, terms: termsOf(j) })));
    for (const job of jobs) {
      const lock = locks.get(job.id);
      try {
        if (lock) await this.apply(job, lock);
        else if (job.status === 'waiting') await this.db.query('UPDATE jobs SET synced_at = now() WHERE id = $1', [job.id]);
        // It was there before. `synced_at` stays old, so nobody is told this is current.
        else this.log.error(`job ${job.id} is ${job.status} but its lock can't be read`);
      } catch (err) {
        // One bad job must not stop the others.
        this.log.error(`job ${job.id} not synced: ${(err as Error).message}`);
      }
    }
  }

  private async apply(job: Job, lock: Lock) {
    // A client can call the contract without us, so whoever locked is screened before the job turns green.
    if (job.problem && lock.status !== 'settled') {
      await this.db.query('UPDATE jobs SET synced_at = now() WHERE id = $1', [job.id]);
      return;
    }
    if (job.status === 'waiting' && !job.problem && (await this.stellar.screen(lock.client)) === 'blocked') {
      const [flagged] = await this.db.query(`UPDATE jobs SET problem = 'client_blocked', client = $2, deliver_by = to_timestamp($3), synced_at = now()
         WHERE id = $1 AND status = 'waiting' AND problem IS NULL RETURNING id`, [job.id, lock.client, lock.deliver_by]);
      if (flagged) this.log.warn(`job ${job.id}: locked by a blocked client`);
      return;
    }
    await this.db.query(
      `UPDATE jobs SET status = $2, outcome = $3, client = $4, locked_at = to_timestamp($5), deliver_by = to_timestamp($6),
         delivered_at = to_timestamp($7), disputed_at = to_timestamp($8), to_freelancer = $9, freelancer_due = $10, client_due = $11, problem = NULL, synced_at = now()
       WHERE id = $1 AND ${RANK}status) <= ${RANK}$2)`,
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

  present = <T extends Job>(job: T) => ({
    ...job,
    // The one question this product answers, decided in one place.
    safe_to_start: job.status === 'locked' && !job.problem && job.deliver_by !== null && Date.parse(job.deliver_by) > Date.now()
      && job.synced_at !== null && Date.now() - Date.parse(job.synced_at) < STALE_MS,
    job_url: `${this.config.APP_URL}/course/${job.id}`,
  });

  async create(me: Merchant, body: z.infer<typeof Create>) {
    if (!me.stellar_address) throw new ApiError(409, 'PAYOUT_ADDRESS_REQUIRED', 'Add a payout address before creating courses.');
    if (toStroops(body.amount_usdc) > toStroops(this.config.LOCK_MAX_USDC)) {
      throw new ApiError(422, 'AMOUNT_TOO_LARGE', `One course can lock at most ${this.config.LOCK_MAX_USDC} USDC for now.`);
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
    // Money locked by a blocked wallet can only go back where it came from.
    const returning = job.problem !== null && (action === 'refund' || action === 'reclaim');
    if (!returning && (job.problem || job.status === 'waiting')) throw new ApiError(409, 'ACTION_NOT_ALLOWED', job.problem ? 'This payment can only be returned.' : 'Nothing is locked for this course yet.');
    const party = SIGNER[action];
    if (party && signer !== job[party]) {
      throw new ApiError(403, 'WRONG_WALLET', party === 'client' ? 'Use the wallet that locked the payment.' : 'Use the wallet this course pays out to.');
    }
    return { ...(await this.lock.prepare(job.contract_id, action, termsOf(job), signer)), network_passphrase: this.config.networkPassphrase };
  }

  private async prepareLock(job: Job, client: string) {
    if (job.status !== 'waiting' || job.problem) throw new ApiError(409, 'JOB_NOT_WAITING', 'This course can no longer be locked.');
    if (client === job.freelancer || client === job.referee) throw new ApiError(422, 'WRONG_WALLET', 'The student needs a different wallet from the tutor and the referee.');
    if ((await this.stellar.screen(client)) === 'blocked') throw new ApiError(403, 'PAYER_BLOCKED', 'This wallet cannot be used to pay for this course.');
    const [account, payee] = await Promise.all([this.stellar.loadAccount(client), this.stellar.loadAccount(job.freelancer)]);
    if (!account) throw new ApiError(422, 'PAYER_ACCOUNT_NOT_FOUND', 'This wallet has not been activated on the Stellar network yet.');
    const amount = toStroops(job.amount_usdc);
    const balance = this.stellar.usdcBalance(account);
    if (balance === undefined) throw new ApiError(422, 'PAYER_NO_USDC_TRUSTLINE', 'This wallet does not hold USDC.');
    if (balance < amount) throw new ApiError(422, 'PAYER_INSUFFICIENT_USDC', 'This wallet does not have enough USDC.');
    if (!payee || this.stellar.usdcBalance(payee) === undefined) {
      throw new ApiError(409, 'FREELANCER_CANNOT_RECEIVE', 'The tutor’s wallet can’t receive USDC right now. Ask them to fix it before you lock anything.');
    }
    // Before the transaction is handed out, so the sync is already watching when it lands.
    await this.db.query('UPDATE jobs SET prepared_at = now() WHERE id = $1', [job.id]);
    return { ...(await this.lock.prepare(job.contract_id, 'lock', termsOf(job), client)), network_passphrase: this.config.networkPassphrase };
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
