# Build status

Working notes for resuming the build. Delete this file at launch.

Done: database schema and invoice rules (`db/migrations/001_init.sql`), API contract (`docs/API.md`), package dependencies.

Not started: the API code, reconciler, frontend, integration test, deployment.

Decisions:

- No Redis. Postgres does the webhook queue (`FOR UPDATE SKIP LOCKED`) and checkout updates (`LISTEN invoice_status`).
- No treasury contract. Payments go straight to the merchant, so there is nothing to settle.
- Sessions are opaque tokens, stored hashed. No JWT. Account recovery uses a one-time code, because there is no email provider.
- The reconciler (Rust, `reconciler/`) polls the global Horizon payments feed with one cursor. It is also the only thing that expires invoices, and only once it has caught up past their expiry.
- Payer screening calls `status()`, not `is_allowed()`: `is_allowed()` is false for every address nobody has listed, which would reject every new payer. Blocked addresses are always refused; unknown ones follow `COMPLIANCE_UNKNOWN_POLICY`. If the check is unavailable, refuse.
- Deferred: widget, teams, KYC, disputes, recurring payments, writing to the on-chain invoice contract.

Checked 2026-12-28: both testnet contracts respond, and the testnet DEX swaps XLM for Circle USDC, so an end-to-end test needs no faucet.
