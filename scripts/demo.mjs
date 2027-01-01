// Starts all of Stargate on this machine with one command: npm run demo
// It brings its own Postgres and generates its own secrets. Money is testnet USDC.
//
// The web app comes from WEB_DIR, or ../stargate-frontend, or a fresh clone in .demo/web.
// Everything it writes is in .demo. Delete that folder to start over. Ctrl+C stops it all.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = join(ROOT, '.demo');
const REPO = 'https://github.com/StarGate-xyz/stargate-frontend';
const say = (msg) => console.log(`\n▸ ${msg}`);
mkdirSync(HOME, { recursive: true });

const children = [];
let stopping = false;
let database;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill('SIGTERM');
  await database?.stop().catch(() => undefined);
  process.exit(code);
}
process.on('SIGINT', () => void stop(0));
process.on('SIGTERM', () => void stop(0));

/** Runs to the end, showing output only when it fails. */
const run = (cmd, args, cwd, env = {}) => new Promise((ok, fail) => {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
  child.on('error', fail);
  child.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${cmd} ${args.join(' ')} failed:\n${out.slice(-3000)}`))));
});
function serve(name, args, cwd, env) {
  const child = spawn('node', args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'inherit'] });
  children.push(child);
  child.on('exit', (code) => { if (!stopping) { console.error(`The ${name} stopped (${code}).`); void stop(1); } });
}
/** The first free port from `from` on. */
const freePort = (from) => new Promise((ok) => {
  const probe = createServer().once('error', () => ok(freePort(from + 1))).listen(from, () => probe.close(() => ok(from)));
});
async function answers(url) {
  for (let i = 0; i < 60; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${url} did not answer.`);
}

try {
  // Kept between runs: they open the database, and unlock what is encrypted in it.
  const secrets = join(HOME, 'secrets.json');
  if (!existsSync(secrets)) writeFileSync(secrets, JSON.stringify({ db: randomBytes(16).toString('hex'), encryption: randomBytes(32).toString('hex') }), { mode: 0o600 });
  const { db, encryption } = JSON.parse(readFileSync(secrets, 'utf8'));
  const [dbPort, apiPort, webPort] = [await freePort(54400), await freePort(3401), await freePort(3400)];

  say('Starting a private Postgres');
  database = new EmbeddedPostgres({ databaseDir: join(HOME, 'db'), user: 'postgres', password: db, port: dbPort, persistent: true, onLog: () => {}, onError: () => {} });
  const fresh = !existsSync(join(HOME, 'db', 'PG_VERSION'));
  if (fresh) await database.initialise();
  await database.start();
  // Checked every time: an earlier run may have stopped halfway.
  const admin = database.getPgClient();
  await admin.connect();
  const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'stargate'");
  await admin.end();
  if (!rowCount) await database.createDatabase('stargate');

  let web = process.env.WEB_DIR ?? resolve(ROOT, '../stargate-frontend');
  if (!existsSync(join(web, 'package.json'))) {
    web = join(HOME, 'web');
    if (!existsSync(join(web, 'package.json'))) { say('Fetching the web app'); await run('git', ['clone', '--depth', '1', REPO, web], HOME); }
  }
  say('Building (a few minutes the first time)');
  const API = `http://localhost:${apiPort}`;
  const APP = `http://localhost:${webPort}`;
  await Promise.all([
    run('npm', ['run', 'build'], ROOT),
    (async () => {
      if (!existsSync(join(web, 'node_modules'))) await run('npm', ['ci'], web);
      await run('npm', ['run', 'build'], web, { API_URL: API, APP_URL: APP });
    })(),
  ]);

  const env = {
    // Public testnet settings, the same ones as .env.example.
    ...Object.fromEntries(readFileSync(join(ROOT, '.env.example'), 'utf8').split('\n').filter((l) => /^[A-Z_]+=./.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])),
    PORT: String(apiPort), APP_URL: APP, ENCRYPTION_KEY: encryption, DATABASE_URL: `postgres://postgres:${db}@localhost:${dbPort}/stargate`,
  };
  await run('node', ['dist/migrate.js'], ROOT, env);
  serve('API', ['dist/main.js'], ROOT, env);
  serve('web app', ['.next/standalone/server.js'], web, { PORT: String(webPort), APP_URL: APP, HOSTNAME: '0.0.0.0' });
  await Promise.all([answers(`${API}/health`), answers(APP)]);
  console.log(`
  Stargate is running:  ${APP}

  Try a whole course in two minutes, with free test money:
    1. Sign up, and make a practice wallet when asked.
    2. Create a course for $5. The light is grey: "Don't teach yet".
    3. Be the student: open the course link in another window and lock the price.
    4. The first window turns green. Press "I've taught every lesson".
    5. Approve in the other window. The money lands in the first wallet.

  Ctrl+C stops everything.`);
} catch (err) {
  console.error(`\n${err.message}`);
  await stop(1);
}
