import { applyDecorators, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Throttle, ThrottlerModuleOptions } from '@nestjs/throttler';
import type { Request } from 'express';
import { sha256 } from './crypto';

type Target = 'email' | 'session';
const KEY = 'guess-limit';
const targetOf = (ctx: ExecutionContext): Target | undefined => Reflect.getMetadata(KEY, ctx.getHandler());

/** Whose password is being guessed. */
function account(req: Request, ctx: ExecutionContext): string {
  const id = targetOf(ctx) === 'session' ? req.headers.cookie : (req.body as { email?: unknown } | undefined)?.email;
  return sha256(String(id).toLowerCase().trim());
}

/**
 * Three limits on password routes:
 *  - per IP, against one client trying many accounts (each try costs a slow hash)
 *  - per account and IP, against guessing one password
 *  - per account overall, against guessing from many IPs. High, because anyone can use
 *    it up and it must not become an easy way to lock a merchant out.
 */
export const throttlers: ThrottlerModuleOptions = [
  { name: 'default', ttl: 60_000, limit: 300 },
  {
    name: 'account-ip', ttl: 60_000, limit: 10, skipIf: (ctx) => !targetOf(ctx),
    getTracker: (req, ctx) => `${req.ip}|${account(req as Request, ctx)}`,
  },
  {
    name: 'account', ttl: 60_000, limit: 100, skipIf: (ctx) => !targetOf(ctx),
    getTracker: (req, ctx) => account(req as Request, ctx),
  },
];

export const GuessLimit = (target: Target) => applyDecorators(SetMetadata(KEY, target), Throttle({ default: { limit: 30, ttl: 60_000 } }));
