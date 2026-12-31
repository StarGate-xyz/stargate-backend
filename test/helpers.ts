import type { NestExpressApplication } from '@nestjs/platform-express';
import { Asset, Keypair } from '@stellar/stellar-sdk';
import { randomBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Client } from 'pg';
import { vi } from 'vitest';
import { createApp } from '../src/app';
import { Config, loadConfig } from '../src/config';
import { Db } from '../src/db';
import { migrate } from '../src/migrate';
import { Stellar } from '../src/stellar';

const ADMIN = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:54329/postgres';
export const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const LOCK = 'CASXZ65XF3ZW2PHOLSLUBRPYATYE54TMEXPU3XVKOQH5F6MHDZU47UIA';
export const REFEREE = Keypair.random().publicKey();
export const APP_URL = 'http://app.test';
export const PASSWORD = 'correct horse battery';
export const newAddress = () => Keypair.random().publicKey();

async function admin(sql: string) {
  const c = new Client({ connectionString: ADMIN });
  await c.connect();
  await c.query(sql).finally(() => c.end());
}

export function account(address: string, usdc: string | null, sequence = '41') {
  let seq = BigInt(sequence);
  return {
    accountId: () => address, sequenceNumber: () => seq.toString(), incrementSequenceNumber: () => { seq++; },
    balances: [
      { asset_type: 'native', balance: '10.0000000' },
      ...(usdc === null ? [] : [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, balance: usdc, selling_liabilities: '0.0000000', is_authorized: true }]),
    ],
  } as any;
}

export class Harness {
  app!: NestExpressApplication;
  db!: Db;
  base!: string;
  config!: Config;
  private name = `sg_test_${randomBytes(6).toString('hex')}`;

  async start(env: Record<string, string> = {}) {
    await admin(`CREATE DATABASE ${this.name}`);
    const url = new URL(ADMIN);
    url.pathname = `/${this.name}`;
    await migrate(url.toString(), join(__dirname, '../db/migrations'));
    this.config = loadConfig({
      NODE_ENV: 'test', DATABASE_URL: url.toString(), APP_URL, HORIZON_URL: 'http://127.0.0.1:1', SOROBAN_RPC_URL: 'http://127.0.0.1:1',
      USDC_ISSUER: ISSUER, COMPLIANCE_CONTRACT_ID: 'CDL7YB6VKSUX6IAIE2EXIBUIFZIVXEGWEBYZZ62IHPUHPNFAWFM4TOX2',
      LOCK_CONTRACT_ID: LOCK, LOCK_REFEREE: REFEREE,
      ENCRYPTION_KEY: 'ab'.repeat(32), TRUST_PROXY_HOPS: '1', ...env,
    });
    this.app = await createApp(this.config);
    await this.app.listen(0, '127.0.0.1');
    this.base = `http://127.0.0.1:${(this.app.getHttpServer().address() as AddressInfo).port}`;
    this.db = this.app.get(Db);
    const stellar = this.app.get(Stellar);
    vi.spyOn(stellar, 'loadAccount').mockImplementation(async (a) => account(a, '1000.0000000'));
    vi.spyOn(stellar, 'screen').mockResolvedValue('allowed');
    return this;
  }

  get stellar() { return this.app.get(Stellar); }

  async stop() {
    await this.app.close();
    await admin(`DROP DATABASE ${this.name} WITH (FORCE)`);
  }

  client() { return new TestClient(this.base); }

  async merchant(address: string | null = newAddress()) {
    const c = this.client();
    const email = `m${randomBytes(5).toString('hex')}@example.com`;
    const r = await c.post('/auth/register', { name: 'Kiosk', email, password: PASSWORD });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    if (address) {
      const s = await c.put('/merchants/me/address', { stellar_address: address, password: PASSWORD });
      if (s.status !== 200) throw new Error(JSON.stringify(s.body));
    }
    return Object.assign(c, { email, id: r.body.merchant.id as string, address, recovery: r.body.recovery_code as string });
  }

  /** What the reconciler does once it has read the ledger past a cancel request. */
  async finishCancel(invoiceId: string) {
    await this.db.query(`UPDATE invoices SET status = 'cancelled' WHERE id = $1 AND cancel_requested_at IS NOT NULL`, [invoiceId]);
  }

  /** What the reconciler does when a payment matches. */
  async settle(invoiceId: string, amount?: string) {
    const tx = randomBytes(32).toString('hex');
    await this.db.tx(async (c) => {
      await c.query(
        `INSERT INTO payment_events (paging_token, invoice_id, tx_hash, payer, amount_usdc, outcome, ledger_closed_at)
         SELECT $2, id, $3, $4, coalesce($5::numeric, amount_usdc), 'matched', now() FROM invoices WHERE id = $1`,
        [invoiceId, tx, tx, newAddress(), amount ?? null]);
      await c.query(`UPDATE invoices SET status = 'paid', paid_at = now(), payment_tx_hash = $2 WHERE id = $1`, [invoiceId, tx]);
    });
    return tx;
  }
}

/** Many requests, a few at a time. */
export async function burst<T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < n; i += 25) out.push(...(await Promise.all(Array.from({ length: Math.min(25, n - i) }, (_, k) => fn(i + k)))));
  return out;
}

export interface Reply { status: number; body: any; headers: Headers }

export class TestClient {
  cookie = '';
  ip = [10, ...randomBytes(3)].join('.');
  headers: Record<string, string> = { origin: APP_URL };
  constructor(readonly base: string) {}

  async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const res = await fetch(`${this.base}/api/v1${path}`, {
      method,
      headers: {
        'x-forwarded-for': this.ip, ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...this.headers, ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers };
  }

  get = (p: string, h?: Record<string, string>) => this.send('GET', p, undefined, h);
  post = (p: string, b?: unknown, h?: Record<string, string>) => this.send('POST', p, b, h);
  put = (p: string, b?: unknown) => this.send('PUT', p, b);
  patch = (p: string, b?: unknown) => this.send('PATCH', p, b);
  del = (p: string) => this.send('DELETE', p);
}

export const USDC = new Asset('USDC', ISSUER);
