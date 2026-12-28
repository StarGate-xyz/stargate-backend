import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Auth, Me, Merchant } from './auth';
import { Config, CONFIG } from './config';
import { decrypt, encrypt, randomToken, signatureHeader } from './crypto';
import { Db } from './db';
import { ApiError, notFound, Zod } from './errors';
import { Id } from './merchants';
import { checkWebhookUrl, sendWebhook } from './webhook-sender';

const Create = z.object({
  url: z.string().trim().max(2000),
  events: z.array(z.enum(['invoice.paid', 'invoice.expired', 'invoice.cancelled'])).min(1).max(3).transform((v) => [...new Set(v)]),
});
const COLS = 'id, url, events, created_at';
const DELIVERY = `d.id, d.event_type, d.invoice_id, d.status, d.attempts, d.response_code, d.last_error, d.next_attempt_at, d.delivered_at, d.created_at`;
const newSecret = () => `whsec_${randomToken()}`;

@Controller('webhooks')
@Auth()
export class WebhooksController {
  constructor(@Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  @Get()
  async list(@Me() me: Merchant) {
    return { webhooks: await this.db.query(`SELECT ${COLS} FROM webhooks WHERE merchant_id = $1 ORDER BY created_at DESC`, [me.id]) };
  }

  @Post()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async create(@Me() me: Merchant, @Body(new Zod(Create)) body: z.infer<typeof Create>) {
    const problem = await checkWebhookUrl(body.url, this.config.ALLOW_PRIVATE_WEBHOOKS);
    if (problem) throw new ApiError(422, 'WEBHOOK_URL_REJECTED', problem);
    const secret = newSecret();
    const webhook = await this.db.tx(async (c) => {
      await c.query('SELECT 1 FROM merchants WHERE id = $1 FOR UPDATE', [me.id]);
      const { rows } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM webhooks WHERE merchant_id = $1', [me.id]);
      if (rows[0]!.n >= 10) throw new ApiError(409, 'TOO_MANY_WEBHOOKS', 'Delete an endpoint first. The limit is 10.');
      const w = (await c.query(`INSERT INTO webhooks (merchant_id, url, events, secret_enc) VALUES ($1,$2,$3,$4) RETURNING ${COLS}`,
        [me.id, body.url, body.events, encrypt(secret, this.config.ENCRYPTION_KEY)])).rows[0];
      await c.query(`INSERT INTO audit_logs (merchant_id, action, detail) VALUES ($1, 'webhook.created', $2)`, [me.id, { id: w.id }]);
      return w;
    });
    return { webhook, secret };
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const rows = await this.db.query(
      `WITH w AS (DELETE FROM webhooks WHERE id = $1 AND merchant_id = $2 RETURNING id, merchant_id)
       INSERT INTO audit_logs (merchant_id, action, detail) SELECT merchant_id, 'webhook.deleted', jsonb_build_object('id', id) FROM w RETURNING id`, [id, me.id]);
    if (!rows.length) throw notFound('webhook');
  }

  @Post(':id/rotate-secret')
  @HttpCode(200)
  async rotate(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const secret = newSecret();
    const rows = await this.db.query(
      `WITH w AS (UPDATE webhooks SET previous_secret_enc = secret_enc, previous_secret_expires = now() + interval '24 hours', secret_enc = $3
         WHERE id = $1 AND merchant_id = $2 RETURNING id, merchant_id)
       INSERT INTO audit_logs (merchant_id, action, detail) SELECT merchant_id, 'webhook.secret_rotated', jsonb_build_object('id', id) FROM w RETURNING id`,
      [id, me.id, encrypt(secret, this.config.ENCRYPTION_KEY)]);
    if (!rows.length) throw notFound('webhook');
    return { secret };
  }

  @Post(':id/test')
  @HttpCode(202)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async test(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const payload = JSON.stringify({ type: 'webhook.test', created_at: new Date().toISOString(), data: { webhook_id: id } });
    const delivery = await this.db.one(
      `INSERT INTO webhook_deliveries AS d (webhook_id, event_type, payload)
       SELECT id, 'webhook.test', $3 FROM webhooks WHERE id = $1 AND merchant_id = $2 RETURNING ${DELIVERY}`, [id, me.id, payload]);
    if (!delivery) throw notFound('webhook');
    return { delivery };
  }

  @Get(':id/deliveries')
  async deliveries(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    if (!(await this.db.one('SELECT 1 FROM webhooks WHERE id = $1 AND merchant_id = $2', [id, me.id]))) throw notFound('webhook');
    return { deliveries: await this.db.query(
      `SELECT ${DELIVERY} FROM webhook_deliveries d WHERE d.webhook_id = $1 ORDER BY d.created_at DESC LIMIT 50`, [id]) };
  }

  @Post('deliveries/:id/retry')
  @HttpCode(202)
  async retry(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const delivery = await this.db.one(
      `UPDATE webhook_deliveries d SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
       FROM webhooks w WHERE d.id = $1 AND w.id = d.webhook_id AND w.merchant_id = $2 AND d.status = 'dead' RETURNING ${DELIVERY}`, [id, me.id]);
    if (delivery) return { delivery };
    const exists = await this.db.one(
      'SELECT 1 FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = $1 AND w.merchant_id = $2', [id, me.id]);
    if (!exists) throw notFound('delivery');
    throw new ApiError(409, 'DELIVERY_NOT_DEAD', 'Only a delivery that has given up can be retried.');
  }
}

/** Wait before attempts 2, 3, … About a day in total, then the delivery is dead. */
export const BACKOFF_SECS = [10, 30, 120, 600, 1800, 7200, 21_600, 43_200];
/** Longer than a request can take. If the process dies mid-send, the row comes due again after this. */
const LEASE_SECS = 60;
const POLL_MS = 1_000;
const BATCH = 10;

interface Job {
  id: string; payload: string; attempts: number; url: string; secret_enc: string; previous: string | null;
}

@Injectable()
export class WebhookWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('WebhookWorker');
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;
  private stopped = false;

  constructor(@Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  onModuleInit() { if (this.config.NODE_ENV !== 'test') this.schedule(0); }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().then(
        (n) => this.schedule(n === BATCH ? 0 : POLL_MS),
        (err: Error) => { this.log.error(`queue read failed: ${err.message}`); this.schedule(5_000); });
    }, ms);
  }

  /** Claims due deliveries and sends them. Safe to run in several processes at once. */
  async tick(): Promise<number> {
    const jobs = await this.db.query<Job>(
      `WITH due AS (
         SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
       UPDATE webhook_deliveries d SET attempts = d.attempts + 1, next_attempt_at = now() + interval '${LEASE_SECS} seconds'
       FROM due, webhooks w WHERE d.id = due.id AND w.id = d.webhook_id
       RETURNING d.id, d.payload, d.attempts, w.url, w.secret_enc,
         CASE WHEN w.previous_secret_expires > now() THEN w.previous_secret_enc END AS previous`);
    await Promise.all(jobs.map((j) => this.deliver(j).catch((err: Error) => this.log.error(`delivery ${j.id}: ${err.message}`))));
    return jobs.length;
  }

  private async deliver(job: Job) {
    const secrets = [job.secret_enc, job.previous].filter((s): s is string => !!s).map((s) => decrypt(s, this.config.ENCRYPTION_KEY));
    const result = await sendWebhook(job.url, {
      'Content-Type': 'application/json',
      'User-Agent': 'Stargate-Webhooks/1',
      'X-Stargate-Delivery': job.id,
      'X-Stargate-Signature': signatureHeader(secrets, Math.floor(Date.now() / 1000), job.payload),
    }, job.payload, this.config.ALLOW_PRIVATE_WEBHOOKS);

    const wait = BACKOFF_SECS[job.attempts - 1];
    const status = result.ok ? 'delivered' : wait === undefined ? 'dead' : 'pending';
    // Up to 20% extra, so an endpoint that comes back isn't hit by everything at once.
    const delay = Math.round((wait ?? 0) * (1 + Math.random() * 0.2));
    await this.db.query(
      `UPDATE webhook_deliveries SET status = $2, response_code = $3, last_error = $4,
         delivered_at = CASE WHEN $2 = 'delivered' THEN now() END, next_attempt_at = now() + make_interval(secs => $5)
       WHERE id = $1 AND attempts = $6`,
      [job.id, status, result.code ?? null, result.error ?? null, delay, job.attempts]);
    if (!result.ok) this.log.warn(`delivery ${job.id} attempt ${job.attempts} ${status}: ${result.error}`);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
