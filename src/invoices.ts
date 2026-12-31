import { Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Auth, Me, Merchant } from './auth';
import { Config, CONFIG } from './config';
import { sha256 } from './crypto';
import { Db, isUniqueViolation } from './db';
import { ApiError, notFound, Zod } from './errors';
import { Id } from './merchants';
import { muxedAddress, toStroops } from './stellar';

const AMOUNT = /^\d{1,11}(\.\d{1,7})?$/;
const Create = z.object({
  amount_usdc: z.string().regex(AMOUNT, 'must be a decimal string with up to 7 places, like "12.50"')
    .refine((v) => !AMOUNT.test(v) || toStroops(v) > 0n, 'must be more than zero'),
  description: z.string().trim().max(500).optional(),
  reference: z.string().trim().max(100).optional(),
  expires_in_minutes: z.number().int().min(5).max(43_200).default(60),
});
type Create = z.infer<typeof Create>;
const List = z.object({
  status: z.enum(['pending', 'paid', 'expired', 'cancelled']).optional(),
  q: z.string().trim().max(100).optional(),
  /** Only invoices with a payment that arrived but didn't settle them. */
  attention: z.literal('true').optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const COLS = `id, amount_usdc, description, reference, status, (status = 'pending' AND cancel_requested_at IS NOT NULL) AS cancelling, muxed_address, destination,
  expires_at, paid_at, payer, payment_tx_hash, created_at`;

@Injectable()
export class Invoices {
  constructor(@Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  present = <T extends { id: string }>(row: T) => ({ ...row, payment_url: `${this.config.APP_URL}/pay/${row.id}` });

  async create(me: Merchant, body: Create, key?: string) {
    if (key !== undefined && !/^[\x21-\x7e]{1,200}$/.test(key)) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Idempotency-Key must be 1 to 200 visible ASCII characters.');
    }
    const requestHash = sha256(JSON.stringify([body.amount_usdc, body.description, body.reference, body.expires_in_minutes]));
    if (key) {
      const earlier = await this.replay(me.id, key, requestHash);
      if (earlier) return earlier;
    }
    if (!me.stellar_address) throw new ApiError(409, 'PAYOUT_ADDRESS_REQUIRED', 'Add a payout address before creating invoices.');
    const base = me.stellar_address;
    try {
      return await this.db.tx(async (c) => {
        const muxedId = (await c.query<{ id: string }>(`SELECT nextval('invoice_muxed_id_seq') AS id`)).rows[0]!.id;
        const row = (await c.query<{ id: string }>(
          `INSERT INTO invoices (merchant_id, amount_usdc, description, reference, muxed_id, destination, muxed_address, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(mins => $8)) RETURNING ${COLS}`,
          [me.id, body.amount_usdc, body.description || null, body.reference || null, muxedId, base, muxedAddress(base, muxedId), body.expires_in_minutes])).rows[0]!;
        if (key) {
          await c.query('INSERT INTO idempotency_keys (merchant_id, key, request_hash, invoice_id) VALUES ($1,$2,$3,$4)', [me.id, key, requestHash, row.id]);
        }
        return this.present(row);
      });
    } catch (err) {
      // Two requests raced on the same key. The loser rolled back; hand it the winner's invoice.
      const winner = key && isUniqueViolation(err) ? await this.replay(me.id, key, requestHash) : undefined;
      if (winner) return winner;
      throw err;
    }
  }

  private async replay(merchantId: string, key: string, requestHash: string) {
    const row = await this.db.one<{ invoice_id: string; request_hash: string }>(
      'SELECT invoice_id, request_hash FROM idempotency_keys WHERE merchant_id = $1 AND key = $2', [merchantId, key]);
    if (!row) return undefined;
    if (row.request_hash !== requestHash) {
      throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was already used for a different request.');
    }
    return this.get(merchantId, row.invoice_id);
  }

  async get(merchantId: string, id: string) {
    const row = await this.db.one<{ id: string }>(`SELECT ${COLS} FROM invoices WHERE id = $1 AND merchant_id = $2`, [id, merchantId]);
    if (!row) throw notFound('invoice');
    return this.present(row);
  }

  async list(merchantId: string, f: z.infer<typeof List>) {
    let after: [string, string] | undefined;
    if (f.cursor) {
      const [ts, id] = Buffer.from(f.cursor, 'base64url').toString().split('|');
      if (!ts || Number.isNaN(Date.parse(ts)) || !Id.safeParse(id).success) throw new ApiError(400, 'VALIDATION_FAILED', 'cursor: not a valid cursor');
      after = [ts, id!];
    }
    const like = f.q ? f.q.replace(/[\\%_]/g, '\\$&') : null;
    const rows = await this.db.query<{ id: string; ts: string }>(
      `SELECT ${COLS}, created_at::text AS ts FROM invoices
       WHERE merchant_id = $1 AND ($2::text IS NULL OR status = $2)
         AND ($3::text IS NULL OR reference ILIKE '%' || $3 || '%' OR description ILIKE '%' || $3 || '%' OR id::text ILIKE $3 || '%')
         AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
         AND ($7::boolean IS NOT TRUE OR EXISTS (SELECT 1 FROM payment_events p WHERE p.invoice_id = invoices.id AND p.outcome <> 'matched'))
       ORDER BY created_at DESC, id DESC LIMIT $6`,
      [merchantId, f.status ?? null, like, after?.[0] ?? null, after?.[1] ?? null, f.limit + 1, f.attention === 'true']);
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      invoices: page.map(({ ts: _, ...row }) => this.present(row)),
      next_cursor: rows.length > f.limit && last ? Buffer.from(`${last.ts}|${last.id}`).toString('base64url') : null,
    };
  }
}

@Controller('invoices')
@Auth('session-or-key')
export class InvoicesController {
  constructor(@Inject(Db) private readonly db: Db, @Inject(Invoices) private readonly invoices: Invoices) {}

  @Post()
  async create(@Me() me: Merchant, @Body(new Zod(Create)) body: Create, @Headers('idempotency-key') key?: string) {
    return { invoice: await this.invoices.create(me, body, key) };
  }

  @Get()
  list(@Me() me: Merchant, @Query(new Zod(List)) q: z.infer<typeof List>) {
    return this.invoices.list(me.id, q);
  }

  @Get(':id')
  async get(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const invoice = await this.invoices.get(me.id, id);
    const payments = await this.db.query(
      'SELECT tx_hash, payer, amount_usdc, outcome, ledger_closed_at FROM payment_events WHERE invoice_id = $1 ORDER BY id', [id]);
    return { invoice, payments };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const row = await this.db.one<{ id: string }>(
      // The reconciler finishes the cancel, once it knows no payment got there first.
      `UPDATE invoices SET cancel_requested_at = coalesce(cancel_requested_at, now()) WHERE id = $1 AND merchant_id = $2 AND status = 'pending' RETURNING ${COLS}`, [id, me.id]);
    if (row) return { invoice: this.invoices.present(row) };
    await this.invoices.get(me.id, id);
    throw new ApiError(409, 'INVOICE_NOT_PENDING', 'Only a pending invoice can be cancelled.');
  }
}
