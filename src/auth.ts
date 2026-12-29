import {
  applyDecorators, Body, CanActivate, Controller, createParamDecorator, ExecutionContext, HttpCode, Inject, Injectable, Post, Req, Res, SetMetadata, UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Throttle } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { Config, CONFIG } from './config';
import { hashPassword, normalizeRecovery, randomToken, recoveryCode, sha256, verifyPassword } from './crypto';
import type { PoolClient } from 'pg';
import { Db, isUniqueViolation } from './db';
import { ApiError, Zod } from './errors';
import { GuessLimit } from './limits';

export const COOKIE = 'sg_session';
const SESSION_DAYS = 7;

export interface Merchant { id: string; name: string; email: string; stellar_address: string | null; created_at: string }
export const MERCHANT_COLS = 'm.id, m.name, m.email, m.stellar_address, m.created_at';

type AuthedRequest = Request & { merchant?: Merchant };
type Mode = 'session' | 'session-or-key';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector, @Inject(Db) private readonly db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const mode = this.reflector.get<Mode>('auth', ctx.getHandler()) ?? this.reflector.get<Mode>('auth', ctx.getClass());
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (bearer) {
      if (mode !== 'session-or-key') throw new ApiError(403, 'SESSION_REQUIRED', 'API keys only work on the invoices endpoints.');
      req.merchant = await this.db.one<Merchant>(
        `WITH k AS (UPDATE api_keys SET last_used_at = now() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING merchant_id)
         SELECT ${MERCHANT_COLS} FROM merchants m JOIN k ON k.merchant_id = m.id`, [sha256(bearer)]);
    } else {
      const token = (req.cookies as Record<string, unknown>)?.[COOKIE];
      if (typeof token === 'string' && token) {
        req.merchant = await this.db.one<Merchant>(
          `SELECT ${MERCHANT_COLS} FROM sessions s JOIN merchants m ON m.id = s.merchant_id
           WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token)]);
      }
    }
    if (!req.merchant) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    return true;
  }
}

export const Auth = (mode: Mode = 'session') => applyDecorators(SetMetadata('auth', mode), UseGuards(AuthGuard));
export const Me = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().merchant!);

const email = z.email().max(254).transform((v) => v.toLowerCase());
const password = z.string().min(10, 'must be at least 10 characters').max(200);
const Register = z.object({ name: z.string().trim().min(1).max(100), email, password });
const Login = z.object({ email, password: z.string().min(1).max(200) });
const Reset = z.object({ email, recovery_code: z.string().min(1).max(100), new_password: password });

@Controller('auth')
export class AuthController {
  // Checked when the account doesn't exist, so timing doesn't reveal which emails are registered.
  private readonly decoy = hashPassword(randomToken());

  constructor(@Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  @Post('register')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async register(@Body(new Zod(Register)) body: z.infer<typeof Register>, @Res({ passthrough: true }) res: Response) {
    const code = recoveryCode();
    try {
      const hash = await hashPassword(body.password);
      const [merchant, token] = await this.db.tx(async (c) => {
        const m = (await c.query<Merchant>(
          `INSERT INTO merchants AS m (name, email, password_hash, recovery_hash) VALUES ($1,$2,$3,$4) RETURNING ${MERCHANT_COLS}`,
          [body.name, body.email, hash, sha256(normalizeRecovery(code))])).rows[0]!;
        return [m, await this.newSession(c, m.id)] as const;
      });
      this.setCookie(res, token);
      return { merchant, recovery_code: code };
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.');
      throw err;
    }
  }

  @Post('login')
  @HttpCode(200)
  @GuessLimit('email')
  async login(@Body(new Zod(Login)) body: z.infer<typeof Login>, @Res({ passthrough: true }) res: Response) {
    const row = await this.db.one<Merchant & { password_hash: string }>(
      `SELECT ${MERCHANT_COLS}, m.password_hash FROM merchants m WHERE m.email = $1`, [body.email]);
    const ok = await verifyPassword(body.password, row?.password_hash ?? (await this.decoy));
    if (!row || !ok) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    const { password_hash: _, ...merchant } = row;
    this.setCookie(res, await this.db.tx((c) => this.newSession(c, merchant.id)));
    return { merchant };
  }

  @Post('reset')
  @HttpCode(200)
  @GuessLimit('email')
  async reset(@Body(new Zod(Reset)) body: z.infer<typeof Reset>, @Res({ passthrough: true }) res: Response) {
    const code = recoveryCode();
    const hash = await hashPassword(body.new_password);
    const [merchant, token] = await this.db.tx(async (c) => {
      const m = (await c.query<Merchant>(
        `UPDATE merchants m SET password_hash = $1, recovery_hash = $2, updated_at = now()
         WHERE m.email = $3 AND m.recovery_hash = $4 RETURNING ${MERCHANT_COLS}`,
        [hash, sha256(normalizeRecovery(code)), body.email, sha256(normalizeRecovery(body.recovery_code))])).rows[0];
      if (!m) throw new ApiError(401, 'INVALID_RECOVERY_CODE', 'Email or recovery code is incorrect.');
      await c.query('DELETE FROM sessions WHERE merchant_id = $1', [m.id]);
      await c.query(`INSERT INTO audit_logs (merchant_id, action) VALUES ($1, 'password.reset')`, [m.id]);
      return [m, await this.newSession(c, m.id)] as const;
    });
    this.setCookie(res, token);
    return { merchant, recovery_code: code };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies as Record<string, unknown>)?.[COOKIE];
    if (typeof token === 'string') await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
    res.clearCookie(COOKIE, this.cookie());
  }

  private cookie(): CookieOptions {
    return { httpOnly: true, sameSite: 'lax', secure: this.config.NODE_ENV === 'production', path: '/' };
  }

  /** Part of the caller's transaction: a new recovery code must never be saved without also being shown. */
  private async newSession(c: PoolClient, merchantId: string): Promise<string> {
    const token = randomToken();
    await c.query('DELETE FROM sessions WHERE merchant_id = $1 AND expires_at < now()', [merchantId]);
    await c.query(`INSERT INTO sessions (token_hash, merchant_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
      [sha256(token), merchantId, SESSION_DAYS]);
    return token;
  }

  private setCookie(res: Response, token: string) {
    res.cookie(COOKIE, token, { ...this.cookie(), maxAge: SESSION_DAYS * 86_400_000 });
  }
}
