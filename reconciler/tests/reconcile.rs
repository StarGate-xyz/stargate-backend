mod support;

use std::{
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use chrono::{DateTime, Utc};
use serde_json::json;
use stargate_reconciler::{config::UnknownPolicy, health::Status, horizon::Problem, service};
use support::*;

#[tokio::test]
async fn exact_payment_settles_the_invoice_and_replay_changes_nothing() {
    let w = World::new().await;
    let id = w.invoice(1000, "12.5", 500).await;
    w.pay(payment(101, 1, 1000, "12.5000000"));
    w.cycle().await.unwrap();

    let (paid_at, payer, hash): (DateTime<Utc>, String, String) =
        sqlx::query_as("SELECT paid_at, payer, payment_tx_hash FROM invoices WHERE id = $1")
            .bind(id)
            .fetch_one(&w.pool)
            .await
            .unwrap();
    assert_eq!(w.status(id).await, "paid");
    assert_eq!((paid_at, payer.as_str()), (at(101), PAYER));
    assert_eq!(hash, format!("{:064x}", token(101, 1)));
    assert_eq!(w.cursor().await, token(101, 1));

    // Rewind and read the same payment again.
    sqlx::query("UPDATE reconciler_state SET cursor = $1")
        .bind(token(100, 1).to_string())
        .execute(&w.pool)
        .await
        .unwrap();
    w.cycle().await.unwrap();
    assert_eq!(w.outcomes(id).await, ["matched"]);
    assert_eq!(w.webhooks(id).await, ["invoice.paid"]);
    assert_eq!(
        w.chain(|c| c.rpc_requests),
        1,
        "a replay is not screened again"
    );
}

#[tokio::test]
async fn payments_that_are_not_ours_leave_no_trace() {
    let w = World::new().await;
    let id = w.invoice(1000, "10", 500).await;
    let ours = |index| payment(101, index, 1000, "10.0000000");
    w.pay(with(ours(1), json!({"asset_issuer": ATTACKER})));
    w.pay(with(ours(2), json!({"asset_code": "USDCX"})));
    w.pay(with(
        ours(3),
        json!({"asset_type": "native", "asset_code": null, "asset_issuer": null}),
    ));
    // The attacker pays themselves, using the merchant's invoice id.
    w.pay(with(ours(4), json!({"to": ATTACKER})));
    w.pay(with(ours(5), json!({"transaction_successful": false})));
    w.pay(with(
        ours(6),
        json!({"to_muxed_id": null, "to_muxed": null}),
    ));
    w.pay(with(ours(7), json!({"to_muxed_id": u64::MAX.to_string()})));
    // 1000 when truncated to 63 bits.
    w.pay(with(
        ours(8),
        json!({"to_muxed_id": ((1u64 << 63) + 1000).to_string()}),
    ));
    w.pay(payment(101, 9, 424242, "10.0000000"));
    w.pay(json!({"paging_token": token(101, 10).to_string(), "type": "invoke_host_function"}));
    w.cycle().await.unwrap();
    assert_eq!(w.status(id).await, "pending");
    assert!(w.outcomes(id).await.is_empty());
    assert_eq!(w.cursor().await, token(101, 10));
    assert_eq!(w.chain(|c| c.rpc_requests), 0);
}

#[tokio::test]
async fn amounts_must_match_to_the_last_digit() {
    let w = World::new().await;
    let id = w.invoice(1000, "10", 500).await;
    w.pay(payment(101, 1, 1000, "9.9999999"));
    w.pay(payment(101, 2, 1000, "10.0000001"));
    // The largest amount the ledger can carry does not fit the column. It must not jam us.
    w.pay(payment(101, 3, 1000, "922337203685.4775807"));
    w.cycle().await.unwrap();
    assert_eq!(w.status(id).await, "pending");
    assert_eq!(w.outcomes(id).await, ["amount_mismatch", "amount_mismatch"]);
    assert_eq!(w.chain(|c| c.rpc_requests), 0);

    w.pay(payment(102, 1, 1000, "10.0000000"));
    w.cycle().await.unwrap();
    assert_eq!(w.status(id).await, "paid");
}

#[tokio::test]
async fn deadline_is_judged_by_ledger_time_not_processing_time() {
    let w = World::new().await;
    let on_time = w.invoice(1000, "10", 110).await;
    let late = w.invoice(1001, "10", 110).await;
    w.pay(payment(110, 1, 1000, "10.0000000"));
    w.pay(payment(111, 1, 1001, "10.0000000"));
    // Both are only processed long after the deadline, as after an outage.
    w.chain(|c| c.latest = 5000);
    w.cycle().await.unwrap();
    assert_eq!(w.status(on_time).await, "paid");
    assert_eq!(w.outcomes(late).await, ["late"]);
    assert_eq!(w.status(late).await, "expired");
    assert_eq!(w.webhooks(late).await, ["invoice.expired"]);
}

#[tokio::test]
async fn only_the_first_payment_counts() {
    let w = World::new().await;
    let paid_twice = w.invoice(1000, "10", 500).await;
    let cancelled = w.invoice(1001, "10", 500).await;
    sqlx::query("UPDATE invoices SET status = 'cancelled' WHERE id = $1")
        .bind(cancelled)
        .execute(&w.pool)
        .await
        .unwrap();
    w.pay(payment(101, 1, 1000, "10.0000000"));
    w.pay(payment(101, 2, 1000, "10.0000000"));
    w.pay(payment(101, 3, 1001, "10.0000000"));
    w.cycle().await.unwrap();
    assert_eq!(w.outcomes(paid_twice).await, ["matched", "not_pending"]);
    assert_eq!(w.webhooks(paid_twice).await, ["invoice.paid"]);
    assert_eq!(w.outcomes(cancelled).await, ["not_pending"]);
    assert_eq!(w.status(cancelled).await, "cancelled");
}

#[tokio::test]
async fn path_payments_count_what_the_merchant_received() {
    let w = World::new().await;
    let send = w.invoice(1000, "10", 500).await;
    let receive = w.invoice(1001, "20", 500).await;
    let wrong_way = w.invoice(1002, "30", 500).await;
    let source = json!({"source_amount": "99.0000000", "source_asset_type": "native"});
    w.pay(with(
        with(payment(101, 1, 1000, "10.0000000"), source.clone()),
        json!({"type": "path_payment_strict_send"}),
    ));
    w.pay(with(
        with(payment(101, 2, 1001, "20.0000000"), source),
        json!({"type": "path_payment_strict_receive"}),
    ));
    // Sends USDC, but the merchant receives something else.
    w.pay(with(
        payment(101, 3, 1002, "30.0000000"),
        json!({"type": "path_payment_strict_send", "asset_code": "JUNK", "asset_issuer": ATTACKER,
               "source_amount": "30.0000000", "source_asset_code": "USDC",
               "source_asset_issuer": ISSUER}),
    ));
    w.cycle().await.unwrap();
    assert_eq!(w.status(send).await, "paid");
    assert_eq!(w.status(receive).await, "paid");
    assert!(w.outcomes(wrong_way).await.is_empty());
}

#[tokio::test]
async fn sender_screening_follows_the_contract_and_the_policy() {
    let mut w = World::new().await;
    // (contract answer, settles under allow, settles under deny). Payment is at ledger 101+.
    let now = at(101).timestamp() as u64;
    let cases = [
        (symbols("Blocked", None), false, false),
        (symbols("Unknown", None), true, false),
        (symbols("Allowed", None), true, true),
        (symbols("AllowedUntil", Some(now + 1000)), true, true),
        (symbols("AllowedUntil", Some(now - 1)), true, false),
    ];
    let mut ledger = 100;
    for policy in [UnknownPolicy::Allow, UnknownPolicy::Deny] {
        w.cfg.unknown_policy = policy;
        for (answer, allow, deny) in &cases {
            ledger += 1;
            let id = w.invoice(ledger, "10", 500).await;
            w.chain(|c| c.statuses.insert(PAYER.into(), answer.clone()));
            w.pay(payment(ledger, 1, ledger as u64, "10.0000000"));
            w.cycle().await.unwrap();
            let settles = if policy == UnknownPolicy::Allow {
                *allow
            } else {
                *deny
            };
            let want = if settles {
                ("paid", "matched")
            } else {
                ("pending", "sender_blocked")
            };
            assert_eq!(w.status(id).await, want.0, "{policy:?} {answer:?}");
            assert_eq!(w.outcomes(id).await, [want.1], "{policy:?} {answer:?}");
        }
    }
}

#[tokio::test]
async fn screening_outage_holds_everything_back_then_recovers() {
    let w = World::new().await;
    let first = w.invoice(1000, "10", 110).await;
    let second = w.invoice(1001, "10", 110).await;
    w.pay(payment(101, 1, 1000, "9.0000000"));
    w.pay(payment(101, 2, 1000, "10.0000000"));
    w.chain(|c| {
        c.rpc_down = true;
        c.latest = 5000;
    });
    let service = tokio::spawn(service::run(w.cfg.clone(), Arc::new(Status::default())));
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(w.chain(|c| c.rpc_requests) > 1, "it keeps trying");
    assert_eq!(w.cursor().await, token(100, 1), "cursor must not move");
    assert_eq!(w.outcomes(first).await, ["amount_mismatch"]);
    // Neither may expire: one is paid, and nothing after it has been looked at.
    assert_eq!(w.status(first).await, "pending");
    assert_eq!(w.status(second).await, "pending");
    assert_eq!(w.caught_up_to().await, None);

    w.chain(|c| c.rpc_down = false);
    w.eventually_status(first, "paid").await;
    w.eventually_status(second, "expired").await;
    assert_eq!(w.outcomes(first).await, ["amount_mismatch", "matched"]);
    assert_eq!(w.webhooks(first).await, ["invoice.paid"]);
    service.abort();
}

#[tokio::test]
async fn a_cancel_waits_until_no_payment_can_overtake_it() {
    let mut w = World::new().await;
    w.cfg.sweep_interval = std::time::Duration::ZERO;
    let ask = |id, requested: i64, prepared: Option<i64>| {
        sqlx::query(
            "UPDATE invoices SET cancel_requested_at = $2, prepared_until = $3 WHERE id = $1",
        )
        .bind(id)
        .bind(at(requested))
        .bind(prepared.map(at))
        .execute(&w.pool)
    };
    let already_paid = w.invoice(1000, "10", 5000).await;
    let nobody_paying = w.invoice(1001, "10", 5000).await;
    let being_signed = w.invoice(1002, "10", 5000).await;
    let signed_in_time = w.invoice(1003, "10", 5000).await;
    let not_cancelled = w.invoice(1004, "10", 5000).await;
    ask(already_paid, 200, None).await.unwrap();
    ask(nobody_paying, 200, None).await.unwrap();
    ask(being_signed, 200, Some(400)).await.unwrap();
    ask(signed_in_time, 200, Some(400)).await.unwrap();
    // On the ledger before the merchant asked, but not read yet.
    w.pay(payment(199, 1, 1000, "10.0000000"));

    // The ledger has reached the request, but not by the safety margin.
    w.chain(|c| c.latest = 210);
    w.cycle().await.unwrap();
    assert_eq!(w.status(already_paid).await, "paid");
    assert_eq!(w.status(nobody_paying).await, "pending");

    w.chain(|c| c.latest = 300);
    w.cycle().await.unwrap();
    assert_eq!(w.status(nobody_paying).await, "cancelled");
    assert_eq!(w.webhooks(nobody_paying).await, ["invoice.cancelled"]);
    assert_eq!(w.status(being_signed).await, "pending");

    // One of the two signed before the transaction's deadline.
    w.pay(payment(390, 1, 1003, "10.0000000"));
    w.chain(|c| c.latest = 500);
    w.cycle().await.unwrap();
    assert_eq!(w.status(signed_in_time).await, "paid");
    assert_eq!(w.status(being_signed).await, "cancelled");
    assert_eq!(w.status(already_paid).await, "paid");
    assert_eq!(w.webhooks(already_paid).await, ["invoice.paid"]);
    assert_eq!(w.status(not_cancelled).await, "pending");
}

#[tokio::test]
async fn crash_between_pages_resumes_without_loss_or_repeats() {
    let mut w = World::new().await;
    w.cfg.page_limit = 2;
    let mut ids = vec![];
    for n in 0..5 {
        ids.push(w.invoice(1000 + n, "10", 110).await);
        w.pay(payment(101 + n, 1, 1000 + n as u64, "10.0000000"));
    }
    let unpaid = w.invoice(2000, "10", 110).await;
    let cancelling = w.invoice(2001, "10", 9000).await;
    sqlx::query("UPDATE invoices SET cancel_requested_at = $2 WHERE id = $1")
        .bind(cancelling)
        .bind(at(110))
        .execute(&w.pool)
        .await
        .unwrap();
    w.chain(|c| {
        c.latest = 5000;
        c.payments_served_before_failure = Some(1);
    });
    assert!(w.cycle().await.is_err());
    assert_eq!(w.cursor().await, token(102, 1), "first page is kept");
    assert_eq!(w.status(ids[1]).await, "paid");
    // Well past every deadline, but the rest of the feed is unread, so nothing may expire.
    assert_eq!(w.caught_up_to().await, None);
    for id in [ids[2], ids[4], unpaid, cancelling] {
        assert_eq!(w.status(id).await, "pending");
    }

    w.chain(|c| c.payments_served_before_failure = None);
    w.cycle().await.unwrap();
    for id in ids {
        assert_eq!(w.status(id).await, "paid");
        assert_eq!(w.outcomes(id).await, ["matched"]);
        assert_eq!(w.webhooks(id).await, ["invoice.paid"]);
    }
    assert_eq!(w.status(unpaid).await, "expired");
    assert_eq!(w.status(cancelling).await, "cancelled");
    assert_eq!(w.caught_up_to().await, Some(at(5000 - 60)));
}

#[tokio::test]
async fn expiry_keeps_a_safety_margin_and_a_full_last_page_is_followed_up() {
    let mut w = World::new().await;
    w.cfg.page_limit = 1;
    let old = w.invoice(1000, "10", 139).await;
    let boundary = w.invoice(1001, "10", 140).await;
    let many = w.invoice(1002, "10", 100).await;
    w.pay(payment(150, 1, 5, "1.0000000"));
    w.chain(|c| c.latest = 200);
    w.cycle().await.unwrap();
    assert_eq!(
        w.chain(|c| c.payment_requests),
        2,
        "a full page is never the last one"
    );
    assert_eq!(w.status(old).await, "expired");
    assert_eq!(w.status(many).await, "expired");
    assert_eq!(w.status(boundary).await, "pending");
}

#[tokio::test]
async fn first_boot_starts_now_or_where_told() {
    let w = World::before_first_boot().await;
    let missed = w.invoice(1000, "10", 500).await;
    w.pay(payment(101, 1, 1000, "10.0000000"));
    w.cycle().await.unwrap();
    assert_eq!(w.cursor().await, token(101, 1));
    assert_eq!(w.status(missed).await, "pending");

    let mut w = World::before_first_boot().await;
    w.cfg.start_cursor = Some(token(100, 0));
    let covered = w.invoice(1000, "10", 500).await;
    w.pay(payment(101, 1, 1000, "10.0000000"));
    w.cycle().await.unwrap();
    assert_eq!(w.status(covered).await, "paid");

    let w = World::before_first_boot().await;
    w.chain(|c| c.payments.clear());
    w.cycle().await.unwrap();
    assert_eq!(w.cursor().await, token(100, 0));
}

fn problem(error: &anyhow::Error) -> &Problem {
    error.downcast_ref().expect("a Problem")
}

#[tokio::test]
async fn unusable_cursors_stop_everything_loudly() {
    let w = World::new().await;
    let id = w.invoice(1000, "10", 50).await;

    // The network was reset: our cursor is far in its future.
    w.chain(|c| c.payments.clear());
    sqlx::query("UPDATE reconciler_state SET cursor = $1")
        .bind(token(9000, 1).to_string())
        .execute(&w.pool)
        .await
        .unwrap();
    let error = w.cycle().await.unwrap_err();
    assert!(matches!(problem(&error), Problem::Cursor(_)), "{error:#}");

    // Horizon no longer has the history right after our cursor.
    sqlx::query("UPDATE reconciler_state SET cursor = $1")
        .bind(token(20, 1).to_string())
        .execute(&w.pool)
        .await
        .unwrap();
    w.chain(|c| c.elder = 60);
    let error = w.cycle().await.unwrap_err();
    assert!(matches!(problem(&error), Problem::Cursor(_)), "{error:#}");

    // Horizon rejects it outright.
    w.chain(|c| {
        c.elder = 1;
        c.payments_served_before_failure = Some(0);
        c.payments_failure = (400, None);
    });
    let error = w.cycle().await.unwrap_err();
    assert!(matches!(problem(&error), Problem::Cursor(_)), "{error:#}");

    sqlx::query("UPDATE reconciler_state SET cursor = 'now'")
        .execute(&w.pool)
        .await
        .unwrap();
    let error = w.cycle().await.unwrap_err();
    assert!(matches!(problem(&error), Problem::Cursor(_)), "{error:#}");

    assert_eq!(w.status(id).await, "pending", "nothing expires meanwhile");
}

#[tokio::test]
async fn wrong_network_is_fatal() {
    let w = World::new().await;
    w.chain(|c| c.passphrase = "Public Global Stellar Network ; September 2015".into());
    let run = service::run(w.cfg.clone(), Arc::new(Status::default()));
    let error = tokio::time::timeout(Duration::from_secs(10), run)
        .await
        .unwrap()
        .unwrap_err();
    assert!(matches!(problem(&error), Problem::Fatal(_)), "{error:#}");
}

#[tokio::test]
async fn retry_after_is_honoured() {
    let w = World::new().await;
    let id = w.invoice(1000, "10", 500).await;
    w.pay(payment(101, 1, 1000, "10.0000000"));
    w.chain(|c| {
        c.payments_served_before_failure = Some(0);
        c.payments_failure = (429, Some(2));
    });
    let service = tokio::spawn(service::run(w.cfg.clone(), Arc::new(Status::default())));
    tokio::time::sleep(Duration::from_millis(700)).await;
    w.chain(|c| c.payments_served_before_failure = None);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(w.chain(|c| c.payment_requests), 0, "still waiting it out");
    w.eventually_status(id, "paid").await;
    service.abort();
}

#[tokio::test]
async fn one_instance_at_a_time_with_takeover() {
    let w = World::new().await;
    let active = Arc::new(Status::default());
    let first = tokio::spawn(service::run(w.cfg.clone(), active.clone()));
    let id = w.invoice(1000, "10", 500).await;
    w.pay(payment(101, 1, 1000, "10.0000000"));
    w.eventually_status(id, "paid").await;

    let standby = Arc::new(Status::default());
    let second = tokio::spawn(service::run(w.cfg.clone(), standby.clone()));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(active.report().1["phase"], "active");
    assert_eq!(standby.report().1["phase"], "standby");
    assert!(standby.report().0);

    // Kill the connection that holds the lock: the first instance must give up.
    let killed: bool = sqlx::query_scalar(
        "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'
         AND objid::bigint = (hashtext($1)::bigint & 4294967295) AND granted",
    )
    .bind(&w.schema)
    .fetch_one(&w.pool)
    .await
    .unwrap();
    assert!(killed);
    let error = tokio::time::timeout(Duration::from_secs(15), first)
        .await
        .expect("the first instance stops")
        .unwrap()
        .unwrap_err();
    assert!(format!("{error:#}").contains("lock"), "{error:#}");

    let next = w.invoice(1001, "10", 500).await;
    w.pay(payment(102, 1, 1001, "10.0000000"));
    w.eventually_status(next, "paid").await;
    assert_eq!(standby.report().1["phase"], "active");
    second.abort();
}

#[tokio::test]
async fn binary_waits_for_migrations_serves_health_and_stops_on_sigterm() {
    let w = World::new().await;
    // Hide a table, as if the API had not migrated yet.
    sqlx::query("ALTER TABLE payment_events RENAME TO hidden")
        .execute(&w.pool)
        .await
        .unwrap();
    let id = w.invoice(1000, "10", 500).await;
    w.pay(payment(101, 1, 1000, "10.0000000"));
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let child = Command::new(env!("CARGO_BIN_EXE_stargate-reconciler"))
        .env_clear()
        .env("DATABASE_URL", &w.cfg.database_url)
        .env("HORIZON_URL", w.cfg.horizon_url.as_str())
        .env("SOROBAN_RPC_URL", w.cfg.soroban_rpc_url.as_str())
        .env("NETWORK_PASSPHRASE", PASSPHRASE)
        .env("USDC_ISSUER", ISSUER)
        .env("COMPLIANCE_CONTRACT_ID", CONTRACT)
        .env("POLL_INTERVAL_MS", "250")
        .env("PORT", port.to_string())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let url = format!("http://127.0.0.1:{port}/health");
    let health = || async {
        reqwest::get(&url)
            .await
            .ok()?
            .json::<serde_json::Value>()
            .await
            .ok()
    };
    let mut tries = 0;
    while health().await.is_none_or(|h| h["phase"] != "active") {
        tries += 1;
        assert!(tries < 200, "never became active");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(w.status(id).await, "pending");
    sqlx::query("ALTER TABLE hidden RENAME TO payment_events")
        .execute(&w.pool)
        .await
        .unwrap();
    w.eventually_status(id, "paid").await;

    let response = reqwest::get(&url).await.unwrap();
    assert_eq!(response.status(), 200);

    let pid = child.id().to_string();
    assert!(Command::new("kill").arg(&pid).status().unwrap().success());
    let output = tokio::task::spawn_blocking(move || child.wait_with_output().unwrap())
        .await
        .unwrap();
    assert!(output.status.success());
    let logs = String::from_utf8(output.stdout).unwrap();
    assert!(
        logs.contains("waiting for the database migrations"),
        "{logs}"
    );
    assert!(logs.contains("SIGTERM"), "{logs}");
    assert!(!logs.contains("postgres://"), "{logs}");
}

#[test]
fn binary_refuses_to_start_without_configuration() {
    let output = Command::new(env!("CARGO_BIN_EXE_stargate-reconciler"))
        .env_clear()
        .output()
        .unwrap();
    assert!(!output.status.success());
    let logs = String::from_utf8(output.stdout).unwrap();
    assert!(logs.contains("DATABASE_URL is required"), "{logs}");
}
