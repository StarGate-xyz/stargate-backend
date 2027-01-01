# Stargate API

Base path `/api/v1`. JSON, snake_case. Amounts are decimal **strings** with up to 7 places (`"12.5000000"` on output). Timestamps are ISO 8601 UTC.

Errors always look like `{ "error": { "code": "INVOICE_NOT_FOUND", "message": "Human sentence." } }`. Validation failures are `400 VALIDATION_FAILED`.

Any endpoint can also return:

| Code | When |
| --- | --- |
| `401 UNAUTHENTICATED` | No session or API key, or it is no longer valid |
| `403 SESSION_REQUIRED` | An API key was used outside the invoices and jobs endpoints |
| `403 ORIGIN_NOT_ALLOWED` | A browser request that didn't come from the web app |
| `404 …_NOT_FOUND` | It doesn't exist, or belongs to another merchant |
| `429 RATE_LIMITED` | Too many requests. Wait a minute |
| `503 BUSY`, `503 TOO_MANY_STREAMS` | Overloaded. Try again shortly |
| `500 INTERNAL` | Our fault |

`409 TOO_MANY_API_KEYS` (20) and `409 TOO_MANY_WEBHOOKS` (10) are the per-merchant limits.

## Authentication

- **Dashboard**: `sg_session` cookie (httpOnly, SameSite=Lax, Secure in production, 7 days), set by register, login and reset. The web app serves the API under its own origin (`/api/v1/*` is rewritten to this service), so the cookie is first-party. Mutating requests with a cookie must come from an allowed `Origin`.
- **Servers**: `Authorization: Bearer sk_test_…`. API keys work on the **invoices** and **jobs** endpoints only.

| Method and path | Auth | Body → result |
| --- | --- | --- |
| `POST /auth/register` | – | `{name, email, password}` (password 10–200 chars) → `201 {merchant, recovery_code}`. The recovery code is shown once. `409 EMAIL_TAKEN` |
| `POST /auth/login` | – | `{email, password}` → `200 {merchant}`. `401 INVALID_CREDENTIALS` |
| `POST /auth/reset` | – | `{email, recovery_code, new_password}` → `200 {merchant, recovery_code}` (new code; all other sessions end). `401 INVALID_RECOVERY_CODE` |
| `POST /auth/logout` | cookie | → `204` |
| `GET /merchants/me` | cookie | → `{merchant}` |
| `PATCH /merchants/me` | cookie | `{name?}` → `{merchant}` |
| `PUT /merchants/me/address` | cookie | `{stellar_address, password}` → `{merchant}`. The account must exist and hold a USDC trustline. `401 INVALID_CREDENTIALS`, `422 INVALID_ADDRESS`, `422 ACCOUNT_NOT_FOUND`, `422 NO_USDC_TRUSTLINE`, `503 HORIZON_UNAVAILABLE` |
| `POST /merchants/me/recovery-code` | cookie | `{password}` → `{recovery_code}`. Replaces the old code. `401 INVALID_CREDENTIALS` |
| `GET /merchants/me/stats` | cookie | → `{paid_usdc, paid_count, pending_count, attention_count, has_api_key, has_webhook}`. `attention_count` = payments that arrived but did not settle an invoice |

`merchant` = `{id, name, email, stellar_address: string|null, created_at}`

## Invoices (cookie or API key)

| Method and path | Body → result |
| --- | --- |
| `POST /invoices` | `{amount_usdc, description?, reference?, expires_in_minutes?}` (default 60, 5–43200; description ≤ 500, reference ≤ 100) → `201 {invoice}`. Optional `Idempotency-Key` header: a replay returns the original invoice; the same key with a different body is `409 IDEMPOTENCY_CONFLICT`. `409 PAYOUT_ADDRESS_REQUIRED` until the merchant has an address |
| `GET /invoices?status=&q=&attention=&cursor=&limit=` | → `{invoices, next_cursor: string|null}`. `q` matches reference, description or id prefix. `attention=true` keeps only invoices with a payment that arrived but didn't settle them. limit ≤ 100, default 25 |
| `GET /invoices/:id` | → `{invoice, payments}` |
| `POST /invoices/:id/cancel` | → `{invoice}` with `cancelling: true`. Checkout stops at once, and the status becomes `cancelled` when the reconciler confirms no payment was already on its way (usually 1 to 2 minutes, up to about 7 if a payer was signing). If one was, the invoice becomes `paid` instead. `409 INVOICE_NOT_PENDING` |

`invoice` = `{id, amount_usdc, description, reference, status, cancelling, muxed_address, destination, payment_url, expires_at, paid_at, payer, payment_tx_hash, created_at}`
`status` = `pending | paid | expired | cancelled`. An invoice past `expires_at` can stay `pending` for a short time, until the reconciler has confirmed no payment landed in time.
`payments` = `[{tx_hash, payer, amount_usdc, outcome, ledger_closed_at}]`, `outcome` = `matched | amount_mismatch | late | not_pending | sender_blocked`

## Checkout (public, no auth)

| Method and path | Result |
| --- | --- |
| `GET /checkout/:id` | `{invoice: {id, merchant_name, amount_usdc, description, status, cancelling, muxed_address, expires_at, paid_at, payment_tx_hash}, network: {name: "testnet"|"public", passphrase, horizon_url, usdc_issuer}}` |
| `POST /checkout/:id/prepare` | `{payer: "G…"}` → `{xdr, network_passphrase}`: an **unsigned** transaction. The payer is screened before anything is built. `409 INVOICE_NOT_PAYABLE`, `403 PAYER_BLOCKED`, `422 INVALID_ADDRESS`, `422 PAYER_ACCOUNT_NOT_FOUND`, `422 PAYER_NO_USDC_TRUSTLINE`, `422 PAYER_INSUFFICIENT_USDC`, `503 COMPLIANCE_UNAVAILABLE`, `503 HORIZON_UNAVAILABLE` |
| `GET /checkout/:id/events` | Server-sent events. `event: status`, data `{"status":"paid"}`, sent on connect and on each change. A comment line every 15 s. The stream closes after a final status, or after 15 minutes (`EventSource` reconnects by itself). At most 20 per IP |

The payer signs in their own wallet and the browser submits straight to Horizon. No endpoint can mark an invoice paid.

## Jobs (cookie or API key)

The web app calls a job a **course**. In the contract and the API, a course is called a `job`, the tutor is `freelancer` and the student is `client`. Those names are part of the deployed contract, and of the hash each payment is stored under, so they stay.

A job's price is locked in the [lock contract](https://github.com/StarGate-xyz/stargate-contracts#payment-lock) before work starts. The contract is the record; these endpoints read it.

| Method and path | Result |
| --- | --- |
| `POST /jobs` | `{title, amount_usdc, deliver_in_days? (1–60, default 14)}` → `201 {job}`. Pays the merchant's payout address at the time of creation. `409 PAYOUT_ADDRESS_REQUIRED`, `422 AMOUNT_TOO_LARGE` |
| | Creating a job moves no money, so `Idempotency-Key` is not supported here: a repeated request makes a second, separate job |
| `GET /jobs?cursor=&limit=` | `{jobs, next_cursor}`, newest first |
| `GET /jobs/:id` | `{job}` |

`job.status` is `waiting`, `locked`, `delivered`, `disputed` or `settled`. **Only start work while `job.safe_to_start` is true**: the agreed money is locked, there is still time to deliver, and the ledger was read in the last two minutes. `job.outcome` says how a settled job ended: `approved`, `silence`, `refunded`, `not_delivered`, `refereed` or `referee_silent`. `job.problem` is `client_blocked` when a blocked wallet locked the money; the job then stays `waiting`, and only `refund` and `reclaim` work. `job.synced_at` is when the ledger was last read.

### Job link (public, no auth)

| Method and path | Result |
| --- | --- |
| `GET /job/:id` | `{job, network}`. `job` also has `freelancer_name` |
| `POST /job/:id/prepare` | `{action, signer: "G…"}` → `{xdr, network_passphrase}`: an **unsigned** transaction. Actions: `lock`, `approve`, `dispute`, `reclaim` (client), `deliver`, `refund` (freelancer), `claim`, `split`, `withdraw` (anyone, once allowed). `403 WRONG_WALLET`, `403 PAYER_BLOCKED`, `409 JOB_NOT_WAITING`, `409 ACTION_NOT_ALLOWED`, `409 FREELANCER_CANNOT_RECEIVE`, `422 PAYER_NO_USDC_TRUSTLINE`, `422 PAYER_INSUFFICIENT_USDC`, `503 LEDGER_UNAVAILABLE`, `503 FEE_TOO_HIGH` |

## API keys (cookie)

`GET /api-keys` → `{api_keys: [{id, name, prefix, last_used_at, created_at}]}` · `POST /api-keys` `{name}` → `201 {api_key, secret}` (shown once) · `DELETE /api-keys/:id` → `204`

## Webhooks (cookie)

| Method and path | Result |
| --- | --- |
| `GET /webhooks` | `{webhooks: [{id, url, events, created_at}]}` |
| `POST /webhooks` | `{url, events}` → `201 {webhook, secret}` (secret shown once). `422 WEBHOOK_URL_REJECTED` for private or unresolvable hosts, or non-https |
| `DELETE /webhooks/:id` | `204` |
| `POST /webhooks/:id/rotate-secret` | `{secret}`. The old secret keeps signing too for 24 h. `409 ROTATION_IN_PROGRESS` during that time; if a secret has leaked, delete the endpoint and add it again |
| `POST /webhooks/:id/test` | `202 {delivery}`, queues a `webhook.test` event |
| `GET /webhooks/:id/deliveries` | `{deliveries: [{id, event_type, invoice_id, status, attempts, response_code, last_error, next_attempt_at, delivered_at, created_at}]}`, latest 50. `status` = `pending | delivered | dead` |
| `POST /webhooks/deliveries/:id/retry` | `202 {delivery}`. Only for `dead`, otherwise `409 DELIVERY_NOT_DEAD` |

`events`: any of `invoice.paid`, `invoice.expired`, `invoice.cancelled`.

Delivery is **at least once**: make handlers idempotent on `data.invoice_id` + `type`. Body:

```json
{"type":"invoice.paid","created_at":"…","data":{"invoice_id":"…","status":"paid","amount_usdc":"12.5000000","reference":"order-1042","payer":"G…","tx_hash":"…"}}
```

Header `X-Stargate-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]`, where each `v1` is HMAC-SHA256 of `<t>.<raw body>` using a secret (two during a rotation). Also `X-Stargate-Delivery: <delivery id>`. Any 2xx counts as delivered; redirects do not. Failed deliveries are retried with backoff for about a day.

## Health

`GET /health` → `200 {status:"ok", database:"ok", reconciler:{caught_up_to, lag_seconds}}`, or 503 if the database is down.
