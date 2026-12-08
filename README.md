# stargate-backend

The engine of **Stargate**, a non-custodial USDC payment processor on Stellar. It turns "a payment landed on the ledger" into "invoice #1042 is paid, the merchant was notified exactly once, and settlement is queued", without ever holding a key that can move customer funds.

| Repo | Role |
| --- | --- |
| [stargate-contracts](https://github.com/StarGate-xyz/stargate-contracts) | Soroban contracts: compliance oracle, invoice escrow, 2-of-3 treasury |
| **stargate-backend** (this repo) | NestJS API and Rust reconciler that reads the Stellar ledger |
| [stargate-frontend](https://github.com/StarGate-xyz/stargate-frontend) | Merchant dashboard, hosted checkout, embeddable widget |

## Status

**Not started. No application code yet.** The design below is the plan, not a description of working software.

## Planned design

- **API** (NestJS, PostgreSQL, Redis): merchants create invoices. Each invoice gets its own **muxed Stellar address (`M…`)**, so an inbound payment identifies its invoice without a memo.
- **Payment preparation**: before building a transaction, the API screens the payer with the [compliance contract](https://github.com/StarGate-xyz/stargate-contracts) over **Soroban RPC**. Only then does it return **unsigned XDR**, which the payer signs in their own wallet and submits to **Horizon**.
- **Reconciler** (Rust): streams Horizon payments, checks the USDC issuer and the exact amount, and marks the invoice paid in one database transaction. It is the only component allowed to mark anything paid.
- **Webhooks**: HMAC-SHA256 signed, delivered at least once, with retries.

## Contributing / security

Contribution guidelines will land with the first code. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
