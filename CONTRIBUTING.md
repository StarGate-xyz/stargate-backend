# Contributing to stargate-backend

## Claiming an issue

1. Pick an open issue that has no assignee.
2. Comment on it saying you'd like to take it. A maintainer will assign you, usually within 48 hours.
3. If you go a week with no update, the issue may be reassigned. Say so if you need more time.

## Making a change

1. Fork, then branch from `main`.
2. Keep each pull request to a single issue, and link it (`Closes #N`).
3. Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(api): …`, `fix(reconciler): …`, `docs: …`.

## Checks that must pass

```bash
npm run lint && npm run typecheck && npm test && npm run build
cd reconciler && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

## Rules

- Only the reconciler marks an invoice paid, and only from a ledger payment. Never add another path.
- Screen the payer before building a transaction. If screening is unavailable, refuse.
- Money is `NUMERIC(18,7)`, decimal strings or integer stroops. Never floats.
- Contract IDs, issuers and URLs come from the environment.
- Every query for a merchant's data filters on `merchant_id`, and has a test that another merchant can't see it.
- A migration that has been merged never changes. Add a new one.
- Every new behaviour comes with a test, including at least one failure path.

## Security

Don't open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).
