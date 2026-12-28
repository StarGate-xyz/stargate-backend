// Runs the whole product against a live Stargate deployment on Stellar testnet, with a
// real payment: register, set an address, create an invoice, pay it from a fresh wallet,
// wait for the reconciler to confirm it.
//
//   BASE_URL=https://your-web-app node scripts/e2e-testnet.mjs
//
// APP_ORIGIN defaults to BASE_URL. Set it when calling the API directly.
// WEBHOOK_SINK=1 also checks a signed webhook, for an API on this machine that runs
// with ALLOW_PRIVATE_WEBHOOKS=true.
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
const ORIGIN = process.env.APP_ORIGIN ?? BASE;
const HORIZON = 'https://horizon-testnet.stellar.org';
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const horizon = new Horizon.Server(HORIZON);
const started = Date.now();
const step = (msg) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${msg}`);
const check = (ok, msg) => { if (!ok) throw new Error(`FAILED: ${msg}`); step(`ok  ${msg}`); };

let cookie = '';
async function api(method, path, body, headers = {}) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { origin: ORIGIN, ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }), ...headers },
    body: body && JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { throw new Error(`${method} ${path}: ${res.status}, not JSON: ${text.slice(0, 200)}`); }
  return { status: res.status, body: json };
}
async function must(...args) {
  const r = await api(...args);
  if (r.status >= 300) throw new Error(`${args[0]} ${args[1]}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

/** New testnet account with a USDC trustline and, optionally, USDC bought on the testnet DEX. */
async function wallet(usdc) {
  const kp = Keypair.random();
  const funded = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);
  const b = new TransactionBuilder(await horizon.loadAccount(kp.publicKey()), { fee: String(BASE_FEE * 100), networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: USDC }));
  if (usdc) b.addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '500', destination: kp.publicKey(), destAsset: USDC, destAmount: usdc }));
  const tx = b.setTimeout(60).build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
  return kp;
}

const [merchant, payer] = await Promise.all([wallet(), wallet('5')]);
step(`merchant ${merchant.publicKey()}`);
step(`payer    ${payer.publicKey()}`);

const email = `e2e-${randomBytes(5).toString('hex')}@example.com`;
const password = randomBytes(12).toString('hex');
await must('POST', '/auth/register', { name: 'E2E test shop', email, password });
await must('POST', '/auth/logout');
check((await api('GET', '/merchants/me')).status === 401, 'signed out means signed out');
await must('POST', '/auth/login', { email, password });
await must('PUT', '/merchants/me/address', { stellar_address: merchant.publicKey(), password });

const hooks = [];
let sink, secret;
if (process.env.WEBHOOK_SINK) {
  sink = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => { hooks.push([req.headers['x-stargate-signature'], b]); res.end(); });
  });
  await new Promise((ok) => sink.listen(0, '127.0.0.1', ok));
  ({ secret } = await must('POST', '/webhooks', { url: `http://127.0.0.1:${sink.address().port}`, events: ['invoice.paid'] }));
}

const { invoice } = await must('POST', '/invoices', { amount_usdc: '1.2345678', reference: 'e2e', expires_in_minutes: 10 });
step(`invoice  ${invoice.payment_url}`);

const prepare = (g) => api('POST', `/checkout/${invoice.id}/prepare`, { payer: g });
check((await prepare(merchant.publicKey())).body.error?.code === 'PAYER_INSUFFICIENT_USDC', 'a wallet without USDC is told so');

const { xdr, network_passphrase } = (await prepare(payer.publicKey())).body;
const tx = new Transaction(xdr, network_passphrase);
check(tx.signatures.length === 0 && tx.operations.length === 1 && tx.operations[0].destination === invoice.muxed_address && tx.operations[0].amount === invoice.amount_usdc,
  'the prepared transaction is unsigned and pays exactly this invoice');

const stream = await fetch(`${BASE}/api/v1/checkout/${invoice.id}/events`, { signal: AbortSignal.timeout(90_000) });
let events = '';
const streaming = (async () => { for await (const c of stream.body) events += Buffer.from(c).toString(); })().catch((e) => { events += `\n[stream ended: ${e.message}]`; });

tx.sign(payer);
const paidAt = Date.now();
const { hash } = await horizon.submitTransaction(tx);
step(`paid on ledger, tx ${hash}`);

let view;
do {
  if (Date.now() - paidAt > 90_000) throw new Error('FAILED: not confirmed within 90 s');
  await new Promise((r) => setTimeout(r, 1000));
  view = (await must('GET', `/checkout/${invoice.id}`)).invoice;
} while (view.status === 'pending');
check(view.status === 'paid' && view.payment_tx_hash === hash, `the reconciler confirmed it ${((Date.now() - paidAt) / 1000).toFixed(1)} s after submission`);

await Promise.race([streaming, new Promise((r) => setTimeout(r, 5000))]);
check(events.includes('"paid"'), 'the open checkout page was told');
const detail = await must('GET', `/invoices/${invoice.id}`);
check(detail.payments.length === 1 && detail.payments[0].outcome === 'matched' && detail.invoice.payer === payer.publicKey(), 'the merchant sees one matched payment');
check((await prepare(payer.publicKey())).body.error?.code === 'INVOICE_NOT_PAYABLE', 'it cannot be paid again');
const held = (await horizon.loadAccount(merchant.publicKey())).balances.find((b) => b.asset_code === 'USDC').balance;
check(held === '1.2345678', `the merchant's own wallet holds ${held} USDC`);

if (sink) {
  for (let i = 0; i < 10 && !hooks.length; i++) await new Promise((r) => setTimeout(r, 1000));
  check(hooks.length === 1, 'one webhook arrived');
  const [sig, body] = hooks[0];
  const p = Object.fromEntries(sig.split(',').map((x) => x.split('=')));
  check(p.v1 === createHmac('sha256', secret).update(`${p.t}.${body}`).digest('hex') && JSON.parse(body).data.tx_hash === hash, 'its signature and content are right');
  sink.close();
}
step('PASS');
process.exit(0);
