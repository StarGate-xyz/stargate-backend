# Reconciler

`reconciler/` is a small Rust service that reads the Stellar ledger and turns payments into paid invoices. It is the only part of Stargate that marks an invoice paid, and the only part that finally expires or cancels one. It holds no keys.

## What it does

Every 2.5 seconds it reads the next page of Horizon's network-wide `/payments` feed after its stored cursor. For each successful payment (including path payments, by the amount the merchant *received*):

1. The asset must be USDC **from the configured issuer**. Anyone can issue a token called USDC.
2. The muxed id **and** the destination account must match an invoice. Anyone can put a merchant's muxed id on a payment to themselves.
3. If it would settle the invoice, the sender is checked with the compliance contract.
4. In one database transaction, the payment is recorded with an outcome and, if it matched, the invoice becomes `paid`. A trigger queues webhooks in the same transaction.

| Outcome | Meaning |
| --- | --- |
| `matched` | Settled the invoice |
| `amount_mismatch` | Not the exact amount. A second, correct payment can still settle the invoice |
| `late` | Closed on the ledger after the invoice expired |
| `not_pending` | The invoice was already paid, expired or cancelled |
| `sender_blocked` | The payer is refused by the compliance policy |

In every case the money is already in the merchant's own account. Stargate can't hold or return it, so the dashboard shows anything but `matched` as needing attention.

**Not matched:** USDC moved through the token's *contract* (a Soroban `transfer` call) instead of a normal Stellar payment. Stargate's checkout and wallets' ordinary send screens never do this. The merchant gets the money, but the invoice stays unpaid.

## Expiry and cancellation

Closing an invoice too early could lose a payment that already landed. About every 30 seconds the reconciler notes the newest ledger's close time, reads every payment up to it, and subtracts a 60-second margin, because the Horizon server answering one request can be a little behind the one answering the next. Only then does it close invoices whose deadline is older than that:

- **expired**: `expires_at` has passed.
- **cancelled**: the merchant asked for it, and any transaction the API had handed to a payer can no longer land.

If Horizon is down for an hour, nothing expires for an hour, and payments made in that time still count.

## When things fail

| Failure | What happens |
| --- | --- |
| Horizon errors or rate limits | Retries with backoff. The cursor doesn't move |
| Compliance check unavailable | Processing **stops at that payment** and retries. Nothing is settled unscreened, and nothing is skipped |
| Crash at any point | Restarts from the stored cursor. `payment_events.paging_token` is unique, so repeats change nothing |
| Two instances | The second waits on a Postgres advisory lock and takes over when the first goes. This needs a direct database connection, not a transaction-pooling proxy |
| Cursor doesn't fit the network | Logs `PAYMENTS ARE NOT BEING PROCESSED` and waits for an operator |

## Operating it

`GET /health` on `PORT` returns 200 while it is working or standing by. The API's `/health` shows `lag_seconds`: normally 1 to 2 minutes, most of it the safety margin. **Alert when it passes 5 minutes.**

**After a testnet reset** the stored cursor belongs to a ledger that no longer exists, and so do all pending invoices. Stop the service, run `DELETE FROM reconciler_state;`, and start it again. It begins at the newest payment. On mainnet never do this: set `RECONCILER_START_CURSOR` to a paging token from before the gap, so nothing is missed.

Configuration is documented in [`reconciler/.env.example`](../reconciler/.env.example).
