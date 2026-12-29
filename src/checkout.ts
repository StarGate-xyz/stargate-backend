import { Body, Controller, Get, HttpCode, Inject, Injectable, Ip, Logger, OnModuleDestroy, OnModuleInit, Param, Post, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { EventEmitter } from 'node:events';
import { Client } from 'pg';
import { z } from 'zod';
import { Config, CONFIG } from './config';
import { Db } from './db';
import { ApiError, notFound, Zod } from './errors';
import { Id } from './merchants';
import { isAccountAddress, Stellar, toStroops } from './stellar';

const Prepare = z.object({ payer: z.string().max(100) });
const HEARTBEAT_MS = 15_000;
const MAX_STREAMS = 2_000;
const MAX_STREAMS_PER_IP = 20;
const STREAM_LIFETIME_MS = 15 * 60_000;
const notPayable = () => new ApiError(409, 'INVOICE_NOT_PAYABLE', 'This invoice can no longer be paid.');

/** One LISTEN connection, fanned out to every open checkout. */
@Injectable()
export class StatusFeed extends EventEmitter implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('StatusFeed');
  private client?: Client;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(@Inject(Db) private readonly db: Db) {
    super();
    this.setMaxListeners(0);
  }

  onModuleInit() { void this.connect(); }

  private async connect() {
    const client = new Client({ connectionString: this.db.url });
    this.client = client;
    let lost = false;
    const retry = (err?: Error) => {
      if (lost || this.stopped) return;
      lost = true;
      this.log.warn(`listener lost, reconnecting: ${err?.message ?? 'connection ended'}`);
      void client.end().catch(() => undefined);
      this.timer = setTimeout(() => void this.connect(), 2_000);
    };
    client.on('error', retry);
    client.on('end', () => retry());
    client.on('notification', (n) => {
      try {
        const { id, status } = JSON.parse(n.payload ?? '') as { id: string; status: string };
        this.emit(`invoice:${id}`, status);
      } catch {
        this.log.warn('ignored a malformed notification');
      }
    });
    try {
      await client.connect();
      await client.query('LISTEN invoice_status');
    } catch (err) {
      retry(err as Error);
    }
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.emit('shutdown');
    await this.client?.end().catch(() => undefined);
  }
}

@Controller('checkout/:id')
export class CheckoutController {
  private streams = 0;
  private readonly perIp = new Map<string, number>();

  constructor(
    @Inject(Db) private readonly db: Db, @Inject(CONFIG) private readonly config: Config,
    @Inject(Stellar) private readonly stellar: Stellar, @Inject(StatusFeed) private readonly feed: StatusFeed,
  ) {}

  @Get()
  async view(@Param('id', new Zod(Id)) id: string) {
    const invoice = await this.db.one(
      `SELECT i.id, m.name AS merchant_name, i.amount_usdc, i.description, i.status, (i.status = 'pending' AND i.cancel_requested_at IS NOT NULL) AS cancelling, i.muxed_address, i.expires_at, i.paid_at, i.payment_tx_hash
       FROM invoices i JOIN merchants m ON m.id = i.merchant_id WHERE i.id = $1`, [id]);
    if (!invoice) throw notFound('invoice');
    const { STELLAR_NETWORK: name, networkPassphrase: passphrase, HORIZON_URL: horizon_url, USDC_ISSUER: usdc_issuer } = this.config;
    return { invoice, network: { name, passphrase, horizon_url, usdc_issuer } };
  }

  @Post('prepare')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async prepare(@Param('id', new Zod(Id)) id: string, @Body(new Zod(Prepare)) { payer }: z.infer<typeof Prepare>) {
    if (!isAccountAddress(payer)) throw new ApiError(422, 'INVALID_ADDRESS', 'That is not a Stellar account address.');
    const invoice = await this.db.one<{ status: string; amount_usdc: string; muxed_address: string; expires_at: string; cancel_requested_at: string | null }>(
      'SELECT cancel_requested_at, status, amount_usdc, muxed_address, expires_at FROM invoices WHERE id = $1', [id]);
    if (!invoice) throw notFound('invoice');
    const expiresAt = new Date(invoice.expires_at);
    // Leave enough time to sign, or the payment would land after expiry.
    if (invoice.status !== 'pending' || invoice.cancel_requested_at || expiresAt.getTime() < Date.now() + 15_000) {
      throw notPayable();
    }
    // Screening comes first: a blocked address never receives a transaction to sign.
    if ((await this.stellar.screen(payer)) === 'blocked') {
      throw new ApiError(403, 'PAYER_BLOCKED', 'This wallet cannot be used to pay this invoice.');
    }
    const account = await this.stellar.loadAccount(payer);
    if (!account) throw new ApiError(422, 'PAYER_ACCOUNT_NOT_FOUND', 'This wallet has not been activated on the Stellar network yet.');
    const balance = this.stellar.usdcBalance(account);
    if (balance === undefined) throw new ApiError(422, 'PAYER_NO_USDC_TRUSTLINE', 'This wallet does not hold USDC.');
    if (balance < toStroops(invoice.amount_usdc)) throw new ApiError(422, 'PAYER_INSUFFICIENT_USDC', 'This wallet does not have enough USDC.');
    const { xdr, maxTime } = this.stellar.buildPayment(account, invoice.muxed_address, invoice.amount_usdc, expiresAt);
    // Recorded before the transaction is handed out, so a cancel waits for it. Refused if a cancel came first.
    const open = await this.db.one(
      `UPDATE invoices SET prepared_until = greatest(prepared_until, to_timestamp($2))
       WHERE id = $1 AND status = 'pending' AND cancel_requested_at IS NULL RETURNING id`, [id, maxTime]);
    if (!open) throw notPayable();
    return { xdr, network_passphrase: this.config.networkPassphrase };
  }

  @Get('events')
  async events(@Param('id', new Zod(Id)) id: string, @Ip() ip: string, @Res() res: Response) {
    if (this.streams >= MAX_STREAMS || (this.perIp.get(ip) ?? 0) >= MAX_STREAMS_PER_IP) throw new ApiError(503, 'TOO_MANY_STREAMS', 'Too many open connections. Try again shortly.');
    const read = async () => (await this.db.one<{ status: string }>('SELECT status FROM invoices WHERE id = $1', [id]))?.status;
    if (!(await read())) throw notFound('invoice');

    if (res.destroyed) return; // the browser left while we were reading
    this.streams++;
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    let last: string | undefined;
    const topic = `invoice:${id}`;
    const close = () => {
      clearInterval(beat);
      clearTimeout(life);
      this.feed.off(topic, send);
      this.feed.off('shutdown', close);
      if (!res.writableEnded) res.end();
    };
    const send = (status: string | undefined) => {
      if (!status || status === last || res.writableEnded) return;
      last = status;
      res.write(`event: status\ndata: ${JSON.stringify({ status })}\n\n`);
      if (status !== 'pending') close();
    };
    // The re-read covers a notification lost while the listener was reconnecting.
    const beat = setInterval(() => {
      res.write(': keep-alive\n\n');
      read().then(send, () => undefined);
    }, HEARTBEAT_MS);
    const life = setTimeout(() => close(), STREAM_LIFETIME_MS);
    res.on('close', () => {
      this.streams--;
      const left = this.perIp.get(ip)! - 1;
      if (left) this.perIp.set(ip, left);
      else this.perIp.delete(ip);
      close();
    });

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    this.feed.on(topic, send);
    this.feed.on('shutdown', close);
    // Read again after subscribing, so a change in between isn't missed.
    send(await read().catch(() => undefined));
  }
}
