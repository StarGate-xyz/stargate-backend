# stargate-backend

**Don't teach until it's green.** Stargate lets a student lock the full fee for a course before the first lesson. The tutor's page goes from grey "Don't teach yet" to green "$200 is locked for you. Start teaching." Approval pays in seconds. If the student goes silent for 7 days after the last lesson, the tutor is paid anyway. If the lessons aren't finished in time, the student takes the money back. The money waits in a [Soroban contract](https://github.com/StarGate-xyz/stargate-contracts#payment-lock) with no admin, no pause and no upgrade.

**Who it's for:** independent tutors who teach online, and the students or parents who pay them. Paying upfront means trusting a stranger with the fee. Paying afterwards means the tutor carries that risk. Here neither side holds the money while the lessons run.

In the contract and the API, a course is called a `job`, the tutor is `freelancer` and the student is `client`. Those names are part of the deployed contract, and of the hash each payment is stored under, so they stay.

## Try it: one command

You need Node 22+ and git. No wallet, no database and no money.

```bash
git clone https://github.com/StarGate-xyz/stargate-backend && cd stargate-backend
npm ci && npm run demo
```

This starts a private Postgres, the API and the web app, and prints a link. Sign up, press "Make a practice wallet", and play both sides of a course with free testnet USDC. The first start takes a few minutes because it builds the web app. Everything it writes is in `.demo/`.

To check the same thing without a browser: `BASE_URL=<that link> node scripts/live-job.mjs`.

## On testnet

| What | Where |
| --- | --- |
| Lock contract | [`CCO2IEA6…MIAA3CG32`](https://stellar.expert/explorer/testnet/contract/CCO2IEA63JKH5RN6FUWK7VOEHJSEEEAVASA7DU2D66X2DYMMIAA3CG32) |
| A student locks 5 USDC | [`2fcfca1e…`](https://stellar.expert/explorer/testnet/tx/2fcfca1e079021f2c08f6b921ff6d516cf14a4db70c101007721e8499bd69c1e) |
| The tutor finishes the lessons | [`b6a04a49…`](https://stellar.expert/explorer/testnet/tx/b6a04a49fdd19cd94059f440b4a7d00abfb80adb188610972507936917e6e7ff) |
| The student approves, the tutor is paid | [`e3e182b9…`](https://stellar.expert/explorer/testnet/tx/e3e182b9df9d7150cad2ee2edc6e6f5c24ab516587f3a7d62e00f1adfc485025) |

## Why the green light can be trusted

- A lock is stored under the SHA-256 of its exact terms: price, tutor, referee, deadlines and course id. The API works out that key itself and reads the ledger there. If anything differs, there is nothing to find and the light stays grey.
- The API never signs for anyone. It prepares an unsigned transaction, and the web page checks it byte for byte before a wallet sees it.
- A course's terms can't change and its status can't go backwards. The database enforces both.
- A wallet blocked by the compliance contract can't turn the light green, even if it calls the lock contract directly.

## What is not done

- **Not audited. Testnet only.**
- No tutor or student uses it yet.
- Students need a Stellar wallet. A parent or guardian should pay for anyone under 18.
- It can't tell whether a lesson happened, and it doesn't check who tutors are.
- One fee covers the whole course: up to 1,000 USDC and 60 days.
- The project first targeted freelancers. It moved to tutors on 1 January 2027. The contract is the same one. Paying by card isn't built.
- On testnet the referee is the project's own key. Real money needs an independent one.
- "Paid anyway" needs someone to trigger it. Set `KEEPER_SECRET` and the API does it. Otherwise either side presses "Pay out now".
- The compliance and invoice contracts date from 8 December 2026. The lock contract, API, reconciler and web app were all written from 28 December 2026 on.
- Built with an AI coding assistant (Claude Code). Commits say so.

| Repo | Role |
| --- | --- |
| [stargate-contracts](https://github.com/StarGate-xyz/stargate-contracts) | Soroban contracts: payment lock, compliance oracle, invoice record |
| **stargate-backend** (this repo) | NestJS API, one-command demo, and the Rust reconciler for plain invoices |
| [stargate-frontend](https://github.com/StarGate-xyz/stargate-frontend) | Web app: courses, dashboard and hosted checkout |

## Plain invoices

For students who are already trusted, Stargate also sends ordinary invoices, paid straight from wallet to wallet:

1. A merchant creates an invoice. It gets its own **muxed Stellar address (`M…`)** on the merchant's account, so a payment identifies its invoice without a memo.
2. The payer opens the checkout and connects a wallet. The API screens the payer with the [compliance contract](https://github.com/StarGate-xyz/stargate-contracts) over Soroban RPC, and only then returns an **unsigned** transaction.
3. The payer signs in their own wallet, and the browser submits it to Horizon. The USDC goes straight to the merchant.
4. The **reconciler** sees the payment on the ledger, checks the issuer, destination, exact amount, time and sender, and marks the invoice paid.
5. In the same database transaction, a webhook is queued and the open checkout is notified.

Three rules are enforced by the database, whichever service is writing ([`001_init.sql`](db/migrations/001_init.sql)):

- An invoice can't become paid without a matched ledger payment on record.
- Paid, expired and cancelled are final.
- An invoice's amount and address can't change.

Postgres is the only dependency. Courses need no reconciler, because the lock contract is their record. It also runs the webhook queue (`SKIP LOCKED`) and live updates (`LISTEN`/`NOTIFY`).

| Path | What it is |
| --- | --- |
| [`docs/API.md`](docs/API.md) | HTTP API, webhook format and signatures |
| [`docs/RECONCILER.md`](docs/RECONCILER.md) | How payments are matched and what happens when things fail |
| `src/` | API and webhook worker (NestJS) |
| `reconciler/` | Reconciler (Rust) |
| `db/migrations/` | Schema |

## Run the parts yourself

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
