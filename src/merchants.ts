import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { Auth, Me, Merchant, MERCHANT_COLS } from './auth';
import { Config, CONFIG } from './config';
import { normalizeRecovery, randomToken, recoveryCode, sha256, verifyPassword } from './crypto';
import { Db } from './db';
import { ApiError, notFound, Zod } from './errors';
import { GuessLimit } from './limits';
import { isAccountAddress, Stellar } from './stellar';

export const Id = z.uuid();
const Update = z.object({ name: z.string().trim().min(1).max(100).optional() });
const Address = z.object({ stellar_address: z.string().trim().max(100), password: z.string().min(1).max(200) });
const Password = z.object({ password: z.string().min(1).max(200) });
const NewKey = z.object({ name: z.string().trim().min(1).max(100) });
const KEY_COLS = 'id, name, prefix, last_used_at, created_at';

@Controller('merchants/me')
@Auth()
export class MerchantsController {
  constructor(@Inject(Db) private readonly db: Db, @Inject(Stellar) private readonly stellar: Stellar) {}

  @Get()
  me(@Me() merchant: Merchant) {
    return { merchant };
  }

  @Patch()
  async update(@Me() me: Merchant, @Body(new Zod(Update)) body: z.infer<typeof Update>) {
    return { merchant: await this.db.one<Merchant>(
      `UPDATE merchants m SET name = coalesce($2, name), updated_at = now() WHERE m.id = $1 RETURNING ${MERCHANT_COLS}`, [me.id, body.name ?? null]) };
  }

  /** Where the money goes. Needs the password again, so a stolen session can't redirect payments. */
  @Put('address')
  @GuessLimit('session')
  async setAddress(@Me() me: Merchant, @Body(new Zod(Address)) body: z.infer<typeof Address>) {
    await this.confirmPassword(me, body.password);
    if (!isAccountAddress(body.stellar_address)) {
      throw new ApiError(422, 'INVALID_ADDRESS', 'Enter a Stellar account address that starts with G.');
    }
    const account = await this.stellar.loadAccount(body.stellar_address);
    if (!account) throw new ApiError(422, 'ACCOUNT_NOT_FOUND', 'That account is not active on the Stellar network. Fund it with XLM first.');
    if (this.stellar.usdcBalance(account) === undefined) {
      throw new ApiError(422, 'NO_USDC_TRUSTLINE', 'That account cannot receive USDC yet. Add a USDC trustline in your wallet first.');
    }
    const merchant = await this.db.tx(async (c) => {
      const m = (await c.query<Merchant>(
        `UPDATE merchants m SET stellar_address = $2, updated_at = now() WHERE m.id = $1 RETURNING ${MERCHANT_COLS}`, [me.id, body.stellar_address])).rows[0];
      await c.query(`INSERT INTO audit_logs (merchant_id, action, detail) VALUES ($1, 'address.changed', $2)`,
        [me.id, { from: me.stellar_address, to: body.stellar_address }]);
      return m;
    });
    return { merchant };
  }

  /** For a merchant who lost their code, or suspects someone else has it. */
  @Post('recovery-code')
  @HttpCode(200)
  @GuessLimit('session')
  async newRecoveryCode(@Me() me: Merchant, @Body(new Zod(Password)) body: z.infer<typeof Password>) {
    await this.confirmPassword(me, body.password);
    const code = recoveryCode();
    await this.db.query(
      `WITH m AS (UPDATE merchants SET recovery_hash = $2, updated_at = now() WHERE id = $1 RETURNING id)
       INSERT INTO audit_logs (merchant_id, action) SELECT id, 'recovery_code.replaced' FROM m`, [me.id, sha256(normalizeRecovery(code))]);
    return { recovery_code: code };
  }

  private async confirmPassword(me: Merchant, password: string) {
    const row = await this.db.one<{ password_hash: string }>('SELECT password_hash FROM merchants WHERE id = $1', [me.id]);
    if (await verifyPassword(password, row!.password_hash)) return;
    await this.db.query(`INSERT INTO audit_logs (merchant_id, action) VALUES ($1, 'password.check_failed')`, [me.id]);
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'That password is incorrect.');
  }

  @Get('stats')
  stats(@Me() me: Merchant) {
    return this.db.one(
      `SELECT coalesce(sum(amount_usdc) FILTER (WHERE status = 'paid'), 0)::numeric(18,7)::text AS paid_usdc,
              count(*) FILTER (WHERE status = 'paid')::int AS paid_count,
              count(*) FILTER (WHERE status = 'pending')::int AS pending_count,
              (SELECT count(*)::int FROM payment_events p JOIN invoices i ON i.id = p.invoice_id
                WHERE i.merchant_id = $1 AND p.outcome <> 'matched') AS attention_count,
              EXISTS (SELECT 1 FROM api_keys WHERE merchant_id = $1 AND revoked_at IS NULL) AS has_api_key,
              EXISTS (SELECT 1 FROM webhooks WHERE merchant_id = $1) AS has_webhook
       FROM invoices WHERE merchant_id = $1`, [me.id]);
  }
}

@Controller('api-keys')
@Auth()
export class ApiKeysController {
  constructor(@Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  @Get()
  async list(@Me() me: Merchant) {
    return { api_keys: await this.db.query(
      `SELECT ${KEY_COLS} FROM api_keys WHERE merchant_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`, [me.id]) };
  }

  @Post()
  async create(@Me() me: Merchant, @Body(new Zod(NewKey)) body: z.infer<typeof NewKey>) {
    const secret = `sk_${this.config.STELLAR_NETWORK === 'public' ? 'live' : 'test'}_${randomToken()}`;
    const api_key = await this.db.tx(async (c) => {
      await c.query('SELECT 1 FROM merchants WHERE id = $1 FOR UPDATE', [me.id]);
      const { rows } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM api_keys WHERE merchant_id = $1 AND revoked_at IS NULL', [me.id]);
      if (rows[0]!.n >= 20) throw new ApiError(409, 'TOO_MANY_API_KEYS', 'Revoke a key first. The limit is 20.');
      const key = (await c.query(`INSERT INTO api_keys (merchant_id, name, prefix, key_hash) VALUES ($1,$2,$3,$4) RETURNING ${KEY_COLS}`,
        [me.id, body.name, secret.slice(0, 12), sha256(secret)])).rows[0];
      await c.query(`INSERT INTO audit_logs (merchant_id, action, detail) VALUES ($1, 'api_key.created', $2)`, [me.id, { id: key.id }]);
      return key;
    });
    return { api_key, secret };
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(@Me() me: Merchant, @Param('id', new Zod(Id)) id: string) {
    const rows = await this.db.query(
      `WITH k AS (UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND merchant_id = $2 AND revoked_at IS NULL RETURNING id, merchant_id)
       INSERT INTO audit_logs (merchant_id, action, detail) SELECT merchant_id, 'api_key.revoked', jsonb_build_object('id', id) FROM k RETURNING id`, [id, me.id]);
    if (!rows.length) throw notFound('API key');
  }
}
