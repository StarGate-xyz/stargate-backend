# stargate-backend

The engine of **Stargate**, a non-custodial USDC payment processor on Stellar. It turns "a payment landed on the ledger" into "invoice #1042 is paid and the merchant was notified", without ever holding a key that can move customer funds.

| Repo | Role |
| --- | --- |
| [stargate-contracts](https://github.com/StarGate-xyz/stargate-contracts) | Soroban contracts: compliance oracle, invoice record |
| **stargate-backend** (this repo) | NestJS API and Rust reconciler that reads the Stellar ledger |
| [stargate-frontend](https://github.com/StarGate-xyz/stargate-frontend) | Merchant dashboard and hosted checkout |

**Status:** testnet only. Not audited. Don't point it at mainnet money yet.

## How a payment works

1. A merchant creates an invoice. It gets its own **muxed Stellar address (`M…`)** on the merchant's account, so a payment identifies its invoice without a memo.
2. The payer opens the checkout and connects a wallet. The API screens the payer with the [compliance contract](https://github.com/StarGate-xyz/stargate-contracts) over Soroban RPC, and only then returns an **unsigned** transaction.
3. The payer signs in their own wallet, and the browser submits it to Horizon. The USDC goes straight to the merchant.
4. The **reconciler** sees the payment on the ledger, checks the issuer, destination, exact amount, time and sender, and marks the invoice paid.
5. In the same database transaction, a webhook is queued and the open checkout is notified.

Three rules are enforced by the database, whichever service is writing ([`001_init.sql`](db/migrations/001_init.sql)):

- An invoice can't become paid without a matched ledger payment on record.
- Paid, expired and cancelled are final.
- An invoice's amount and address can't change.

Postgres is the only dependency. It also runs the webhook queue (`SKIP LOCKED`) and live updates (`LISTEN`/`NOTIFY`).

| Path | What it is |
| --- | --- |
| [`docs/API.md`](docs/API.md) | HTTP API, webhook format and signatures |
| [`docs/RECONCILER.md`](docs/RECONCILER.md) | How payments are matched and what happens when things fail |
| `src/` | API and webhook worker (NestJS) |
| `reconciler/` | Reconciler (Rust) |
| `db/migrations/` | Schema |

## Run it locally

You need Node 22+, PostgreSQL 15+ and Rust (`rustup` picks the version).

```bash
createdb stargate
cp .env.example .env        # set ENCRYPTION_KEY: openssl rand -hex 32
npm ci && npm run build
node --env-file=.env dist/migrate.js
npm run dev                 # API on :3001

cd reconciler
cp .env.example .env && set -a && . ./.env && set +a
cargo run --release
```

## Test it

```bash
TEST_DATABASE_URL=postgres://localhost:5432/postgres npm test   # each file creates and drops its own database
npm run lint && npm run typecheck
cd reconciler && cargo test
```

A full run on Stellar testnet with a **real payment**, from sign-up to webhook:

```bash
ALLOW_PRIVATE_WEBHOOKS=true npm run dev      # and the reconciler, in another terminal
BASE_URL=http://localhost:3001 APP_ORIGIN=http://localhost:3000 WEBHOOK_SINK=1 node scripts/e2e-testnet.mjs
```

## Known limits

- Rate limits are kept in memory, so run one API instance or put a shared limiter in front.
- There is no email. Accounts are recovered with a one-time code shown at sign-up, and email addresses aren't verified.
- A payment with the wrong amount, or one that arrives late, still reaches the merchant's wallet, because Stargate never holds it. The dashboard flags it, and any refund is up to the merchant.
- A payer who sends directly to the address, not through the checkout, is screened after the fact. A blocked sender's payment doesn't settle the invoice.

## Contributing / security

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
