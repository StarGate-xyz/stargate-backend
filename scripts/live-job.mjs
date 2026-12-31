// Runs a whole job against a live Stargate deployment on Stellar testnet, with real
// testnet USDC: create the job, lock the price, see the light turn green, deliver,
// approve, and check what the freelancer's own wallet holds.
//
//   BASE_URL=https://your-web-app node scripts/live-job.mjs
//
// APP_ORIGIN defaults to BASE_URL. Set it when calling the API directly.
import { randomBytes } from 'node:crypto';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
const ORIGIN = process.env.APP_ORIGIN ?? BASE;
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const started = Date.now();
const say = (msg) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s  ${msg}`);
const check = (ok, msg) => { if (!ok) throw new Error(`FAILED: ${msg}`); say(`ok  ${msg}`); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let cookie = '';
async function api(method, path, body) {
  const res = await fetch(`${BASE}/api/v1${path}`, { method, headers: { origin: ORIGIN, ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  const text = await res.text();
  try { return { status: res.status, body: text ? JSON.parse(text) : undefined }; } catch { throw new Error(`${method} ${path}: ${res.status}, not JSON: ${text.slice(0, 200)}`); }
}
async function must(...args) {
  let r = await api(...args);
  // The API says so when Stellar's servers don't answer. Nothing happened, so ask again.
  for (let i = 0; i < 4 && r.status === 503; i++) { say(`busy, asking again: ${args[1]}`); await sleep(3000); r = await api(...args); }
  if (r.status >= 300) throw new Error(`${args[0]} ${args[1]}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
/** New testnet account that accepts USDC, with some bought on the testnet exchange. */
async function wallet(usdc, tries = 4) {
  try {
    const kp = Keypair.random();
    const funded = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
    if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);
    const b = new TransactionBuilder(await horizon.loadAccount(kp.publicKey()), { fee: '100000', networkPassphrase: Networks.TESTNET }).addOperation(Operation.changeTrust({ asset: USDC }));
    if (usdc) b.addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '5000', destination: kp.publicKey(), destAsset: USDC, destAmount: usdc }));
    const tx = b.setTimeout(60).build();
    tx.sign(kp);
    await horizon.submitTransaction(tx);
    return kp;
  } catch (err) {
    if (!tries) throw err;
    say(`retrying wallet setup: ${err.message}`);
    await sleep(2000);
    return wallet(usdc, tries - 1);
  }
}
const view = async (id) => (await must('GET', `/job/${id}`)).job;
async function take(id, action, signer, until) {
  const { xdr, network_passphrase } = await must('POST', `/job/${id}/prepare`, { action, signer: signer.publicKey() });
  const tx = TransactionBuilder.fromXDR(xdr, network_passphrase);
  check(tx.signatures.length === 0 && tx.source === signer.publicKey(), `${action}: the prepared transaction is unsigned`);
  tx.sign(signer);
  const at = Date.now();
  const { hash } = await horizon.submitTransaction(tx);
  let job;
  do { if (Date.now() - at > 60_000) throw new Error(`FAILED: ${action} not seen within 60 s`); await sleep(1000); job = await view(id); } while (job.status !== until);
  check(true, `${action}: the job is "${until}" ${((Date.now() - at) / 1000).toFixed(1)} s after sending. https://stellar.expert/explorer/testnet/tx/${hash}`);
  return job;
}

const [freelancer, client] = await Promise.all([wallet(), wallet('5')]);
const password = randomBytes(12).toString('hex');
await must('POST', '/auth/register', { name: 'Ada', email: `job-${randomBytes(5).toString('hex')}@example.com`, password });
await must('PUT', '/merchants/me/address', { stellar_address: freelancer.publicKey(), password });
const { job } = await must('POST', '/jobs', { title: 'Logo and brand guide', amount_usdc: '5', deliver_in_days: 14 });
say(`job     ${job.job_url}`);
check((await view(job.id)).status === 'waiting', 'the light is grey');
check((await api('POST', `/job/${job.id}/prepare`, { action: 'lock', signer: freelancer.publicKey() })).body.error.code === 'WRONG_WALLET', 'the freelancer cannot lock their own job');
const locked = await take(job.id, 'lock', client, 'locked');
check(locked.client === client.publicKey() && locked.problem === null, 'the light is green');
check((await api('POST', `/job/${job.id}/prepare`, { action: 'reclaim', signer: client.publicKey() })).body.error.code === 'ACTION_NOT_ALLOWED', 'the client cannot take it back early');
await take(job.id, 'deliver', freelancer, 'delivered');
check((await api('POST', `/job/${job.id}/prepare`, { action: 'approve', signer: freelancer.publicKey() })).body.error.code === 'WRONG_WALLET', 'the freelancer cannot approve their own work');
const paid = await take(job.id, 'approve', client, 'settled');
check(paid.outcome === 'approved' && paid.to_freelancer === '5.0000000', 'the job says the freelancer was paid in full');
const held = (await horizon.loadAccount(freelancer.publicKey())).balances.find((b) => b.asset_code === 'USDC').balance;
check(held === '5.0000000', `the freelancer's own wallet holds ${held} USDC`);
say('PASS');
