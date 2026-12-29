use std::str::FromStr;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use sqlx::{PgConnection, PgPool};
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::{compliance::Compliance, config::UnknownPolicy, horizon::Record};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Matched,
    AmountMismatch,
    Late,
    NotPending,
    SenderBlocked,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Matched => "matched",
            Self::AmountMismatch => "amount_mismatch",
            Self::Late => "late",
            Self::NotPending => "not_pending",
            Self::SenderBlocked => "sender_blocked",
        }
    }
}

/// A successful USDC payment to a muxed address, not yet tied to an invoice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payment {
    pub paging_token: String,
    pub tx_hash: String,
    pub from: String,
    pub to: String,
    pub muxed_id: i64,
    pub amount: Decimal,
    pub closed_at: DateTime<Utc>,
}

impl Payment {
    /// `Ok(None)` when the record cannot concern us. An error means it could, but Horizon
    /// sent something unreadable: better to stop than to skip somebody's payment.
    pub fn from_record(record: &Record, usdc_issuer: &str) -> Result<Option<Self>> {
        let carries_payment = matches!(
            record.kind.as_str(),
            "payment" | "path_payment_strict_send" | "path_payment_strict_receive"
        );
        if !carries_payment
            || record.transaction_successful != Some(true)
            || record.asset_code.as_deref() != Some("USDC")
            || record.asset_issuer.as_deref() != Some(usdc_issuer)
        {
            return Ok(None);
        }
        let muxed_id = match &record.to_muxed_id {
            None | Some(serde_json::Value::Null) => return Ok(None),
            Some(serde_json::Value::String(s)) => s.parse::<u64>().ok(),
            Some(other) => other.as_u64(),
        }
        .context("payment record has an unreadable to_muxed_id")?;
        // Our ids come from a BIGINT sequence, so anything larger is somebody else's.
        let Ok(muxed_id) = i64::try_from(muxed_id) else {
            return Ok(None);
        };
        let text = |field: &Option<String>, name: &str| {
            field
                .clone()
                .with_context(|| format!("payment record has no {name}"))
        };
        Ok(Some(Self {
            paging_token: record.paging_token.clone(),
            tx_hash: text(&record.transaction_hash, "transaction_hash")?,
            from: text(&record.from, "from")?,
            to: text(&record.to, "to")?,
            muxed_id,
            amount: Decimal::from_str(&text(&record.amount, "amount")?)
                .context("payment record has an unreadable amount")?,
            closed_at: record
                .created_at
                .context("payment record has no created_at")?,
        }))
    }
}

struct Invoice {
    id: Uuid,
    status: String,
    amount_usdc: Decimal,
    expires_at: DateTime<Utc>,
}

impl Invoice {
    /// `Matched` here still depends on the payer passing screening.
    fn judge(&self, payment: &Payment) -> Outcome {
        if self.status != "pending" {
            Outcome::NotPending
        } else if payment.closed_at > self.expires_at {
            Outcome::Late
        } else if payment.amount != self.amount_usdc {
            Outcome::AmountMismatch
        } else {
            Outcome::Matched
        }
    }
}

// `destination` is part of the lookup, not an afterthought: anyone can put a merchant's
// muxed id on a payment to their own account.
const FIND_INVOICE: &str = "SELECT id, status, amount_usdc, expires_at FROM invoices
     WHERE muxed_id = $1 AND destination = $2";
const FIND_INVOICE_LOCKED: &str = "SELECT id, status, amount_usdc, expires_at FROM invoices
     WHERE muxed_id = $1 AND destination = $2 FOR UPDATE";

/// Records one payment and settles its invoice if it qualifies. Returns `None` when there
/// was nothing to do: not one of our invoices, or already recorded.
pub async fn process(
    pool: &PgPool,
    compliance: &Compliance,
    policy: UnknownPolicy,
    payment: &Payment,
) -> Result<Option<Outcome>> {
    let mut conn = pool.acquire().await?;
    let Some(invoice) = find(&mut conn, FIND_INVOICE, payment).await? else {
        debug!(muxed_id = payment.muxed_id, tx_hash = %payment.tx_hash, "not one of our invoices");
        return Ok(None);
    };
    if already_recorded(&mut conn, payment).await? {
        return Ok(None);
    }
    // NUMERIC(18,7) stops short of what the ledger can carry. Failing on such a record
    // would block every payment behind it, and no invoice can be that large.
    if payment.amount >= Decimal::from(100_000_000_000_i64) {
        error!(invoice_id = %invoice.id, tx_hash = %payment.tx_hash, amount = %payment.amount,
            "payment is too large to record; skipped");
        return Ok(None);
    }
    // Hold neither a connection nor a row lock during the network call.
    drop(conn);
    let refused = if invoice.judge(payment) == Outcome::Matched {
        let status = compliance
            .status(&payment.from)
            .await
            .context("could not screen the payer")?;
        Some(status.is_refused(policy, payment.closed_at))
    } else {
        None
    };

    let mut tx = pool.begin().await?;
    let invoice = find(&mut tx, FIND_INVOICE_LOCKED, payment)
        .await?
        .context("invoice disappeared while its payment was being processed")?;
    if already_recorded(&mut tx, payment).await? {
        return Ok(None);
    }
    let outcome = match (invoice.judge(payment), refused) {
        (Outcome::Matched, Some(false)) => Outcome::Matched,
        (Outcome::Matched, Some(true)) => Outcome::SenderBlocked,
        (Outcome::Matched, None) => bail!("invoice changed while its payment was being processed"),
        (other, _) => other,
    };
    sqlx::query(
        "INSERT INTO payment_events
           (paging_token, invoice_id, tx_hash, payer, amount_usdc, outcome, ledger_closed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(&payment.paging_token)
    .bind(invoice.id)
    .bind(&payment.tx_hash)
    .bind(&payment.from)
    .bind(payment.amount)
    .bind(outcome.as_str())
    .bind(payment.closed_at)
    .execute(&mut *tx)
    .await?;
    if outcome == Outcome::Matched {
        let updated = sqlx::query(
            "UPDATE invoices SET status = 'paid', paid_at = $2, payer = $3, payment_tx_hash = $4
             WHERE id = $1 AND status = 'pending'",
        )
        .bind(invoice.id)
        .bind(payment.closed_at)
        .bind(&payment.from)
        .bind(&payment.tx_hash)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            bail!("invoice {} was not updated", invoice.id);
        }
    }
    tx.commit().await?;

    if outcome == Outcome::Matched {
        info!(invoice_id = %invoice.id, tx_hash = %payment.tx_hash, amount = %payment.amount, "invoice paid");
    } else {
        warn!(invoice_id = %invoice.id, tx_hash = %payment.tx_hash, amount = %payment.amount,
            outcome = outcome.as_str(), "payment did not settle its invoice");
        // Should be impossible. If it happens, EXPIRY_SAFETY_MARGIN_SECS is too small.
        if invoice.status == "expired" && payment.closed_at <= invoice.expires_at {
            error!(invoice_id = %invoice.id, tx_hash = %payment.tx_hash,
                "an on-time payment was found after its invoice expired");
        }
    }
    Ok(Some(outcome))
}

async fn find(
    conn: &mut PgConnection,
    sql: &'static str,
    payment: &Payment,
) -> Result<Option<Invoice>> {
    let row: Option<(Uuid, String, Decimal, DateTime<Utc>)> = sqlx::query_as(sql)
        .bind(payment.muxed_id)
        .bind(&payment.to)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|(id, status, amount_usdc, expires_at)| Invoice {
        id,
        status,
        amount_usdc,
        expires_at,
    }))
}

async fn already_recorded(conn: &mut PgConnection, payment: &Payment) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM payment_events WHERE paging_token = $1)")
            .bind(&payment.paging_token)
            .fetch_one(conn)
            .await?,
    )
}

/// Finishes cancellations that nothing can overtake any more: every payment up to `cutoff`
/// has been processed, and so has the last moment a transaction we handed out could land.
pub async fn cancel_before(pool: &PgPool, cutoff: DateTime<Utc>) -> Result<u64> {
    close_in_batches(
        pool,
        "UPDATE invoices SET status = 'cancelled' WHERE id IN (
           SELECT id FROM invoices WHERE status = 'pending' AND cancel_requested_at < $1
             AND coalesce(prepared_until, '-infinity') < $1
           ORDER BY cancel_requested_at LIMIT $2 FOR UPDATE SKIP LOCKED)",
        cutoff,
    )
    .await
}

/// Expires pending invoices whose deadline is before `cutoff`. Only safe once every payment
/// up to `cutoff` has been processed.
pub async fn expire_before(pool: &PgPool, cutoff: DateTime<Utc>) -> Result<u64> {
    close_in_batches(
        pool,
        "UPDATE invoices SET status = 'expired' WHERE id IN (
           SELECT id FROM invoices WHERE status = 'pending' AND expires_at < $1
           ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED)",
        cutoff,
    )
    .await
}

async fn close_in_batches(pool: &PgPool, sql: &'static str, cutoff: DateTime<Utc>) -> Result<u64> {
    const BATCH: u64 = 500;
    let mut total = 0;
    loop {
        let closed = sqlx::query(sql)
            .bind(cutoff)
            .bind(BATCH as i64)
            .execute(pool)
            .await?
            .rows_affected();
        total += closed;
        if closed < BATCH {
            return Ok(total);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ISSUER: &str = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

    fn parse(patch: serde_json::Value) -> Result<Option<Payment>> {
        let mut record = json!({
            "paging_token": "27890362274054145", "type": "payment",
            "transaction_successful": true, "transaction_hash": "ab",
            "created_at": "2026-12-28T21:11:56Z", "asset_code": "USDC", "asset_issuer": ISSUER,
            "from": "GA", "to": "GB", "to_muxed_id": "1000", "amount": "12.5000000"
        });
        for (key, value) in patch.as_object().unwrap() {
            record[key] = value.clone();
        }
        Payment::from_record(&serde_json::from_value(record).unwrap(), ISSUER)
    }

    #[test]
    fn accepts_the_three_payment_kinds() {
        for kind in [
            "payment",
            "path_payment_strict_send",
            "path_payment_strict_receive",
        ] {
            let payment = parse(json!({ "type": kind })).unwrap().unwrap();
            assert_eq!(payment.muxed_id, 1000);
            assert_eq!(payment.amount, Decimal::new(125, 1));
        }
    }

    #[test]
    fn ignores_what_cannot_be_ours() {
        for patch in [
            json!({"type": "create_account"}),
            json!({"type": "invoke_host_function"}),
            json!({"transaction_successful": false}),
            json!({"transaction_successful": null}),
            json!({"asset_code": "USDCx"}),
            json!({"asset_code": null, "asset_issuer": null}),
            json!({"asset_issuer": "GC2MZMKN5644TG4AEL2EDZTWZVKS3QTSSBKGBGTKJE3HXKOSU6APXUKT"}),
            json!({"to_muxed_id": null}),
            json!({"to_muxed_id": "9223372036854775808"}),
            json!({"to_muxed_id": "18446744073709551615"}),
        ] {
            assert_eq!(parse(patch.clone()).unwrap(), None, "{patch}");
        }
        let max = parse(json!({"to_muxed_id": "9223372036854775807"})).unwrap();
        assert_eq!(max.unwrap().muxed_id, i64::MAX);
    }

    #[test]
    fn unreadable_relevant_records_are_errors() {
        for patch in [
            json!({"amount": "abc"}),
            json!({"amount": null}),
            json!({"from": null}),
            json!({"to_muxed_id": "x"}),
        ] {
            assert!(parse(patch.clone()).is_err(), "{patch}");
        }
    }
}
