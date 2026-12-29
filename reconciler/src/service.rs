use std::{str::FromStr, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use sqlx::{
    postgres::{PgConnectOptions, PgPoolOptions},
    ConnectOptions, Connection, PgConnection, PgPool,
};
use tokio::time::{sleep, timeout, Instant};
use tracing::{error, info, warn};

use crate::{
    compliance::Compliance,
    config::Config,
    health::{Phase, Status},
    horizon::{Horizon, Problem},
    processor::{self, Payment},
};

/// Arbitrary, but must never change: it is what keeps two instances apart.
const LOCK_KEY: i32 = 0x5347_5243;
const LOCK_CHECK: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(3);
/// Horizon nodes behind one load balancer can be a few ledgers apart. Being further ahead
/// than this means the cursor belongs to a different (or reset) network.
const MAX_LEDGERS_AHEAD: i64 = 120;
/// Upper bound on how long a Retry-After header can keep us idle.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(3600);

/// Runs until something unrecoverable happens. Dropping the future at any point is safe:
/// all progress is made in database transactions.
pub async fn run(cfg: Config, status: Arc<Status>) -> Result<()> {
    let options = connect_options(&cfg)?;
    let lock = acquire_lock(&options, &status).await;
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .acquire_timeout(Duration::from_secs(10))
        .connect_lazy_with(options);
    tokio::select! {
        lost = watch_lock(lock) => Err(lost.context("lost the single-instance lock")),
        fatal = process_forever(&cfg, pool, status) => Err(fatal),
    }
}

fn connect_options(cfg: &Config) -> Result<PgConnectOptions> {
    Ok(PgConnectOptions::from_str(&cfg.database_url)
        .map_err(|_| anyhow::anyhow!("DATABASE_URL is not a valid postgres:// URL"))?
        .application_name("stargate-reconciler")
        .options([("lock_timeout", "10s"), ("statement_timeout", "30s")])
        .disable_statement_logging())
}

/// Waits for the session-level lock that lets only one instance process payments.
async fn acquire_lock(options: &PgConnectOptions, status: &Status) -> PgConnection {
    loop {
        let attempt = timeout(Duration::from_secs(10), async {
            let mut conn = PgConnection::connect_with(options).await?;
            let held: bool = sqlx::query_scalar(
                "SELECT pg_try_advisory_lock($1, hashtext(current_schema()::text))",
            )
            .bind(LOCK_KEY)
            .fetch_one(&mut conn)
            .await?;
            if !held {
                conn.close().await?;
                return Ok(None);
            }
            Ok::<_, sqlx::Error>(Some(conn))
        });
        match attempt.await {
            Ok(Ok(Some(conn))) => {
                info!("holding the single-instance lock");
                status.enter(Phase::Active);
                return conn;
            }
            Ok(Ok(None)) => {
                info!("another instance is active; standing by");
                status.enter(Phase::Standby);
            }
            Ok(Err(e)) => {
                status.enter(Phase::Starting);
                warn!(error = %e, "cannot reach the database");
            }
            Err(_) => {
                status.enter(Phase::Starting);
                warn!("timed out connecting to the database");
            }
        }
        sleep(RETRY).await;
    }
}

/// Resolves only when the connection holding the lock is gone, and the lock with it.
async fn watch_lock(mut conn: PgConnection) -> anyhow::Error {
    loop {
        sleep(LOCK_CHECK).await;
        match timeout(LOCK_CHECK, conn.ping()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return e.into(),
            Err(_) => return anyhow::anyhow!("lock connection stopped responding"),
        }
    }
}

async fn process_forever(cfg: &Config, pool: PgPool, status: Arc<Status>) -> anyhow::Error {
    let mut reconciler = match Reconciler::new(cfg.clone(), pool, status) {
        Ok(r) => r,
        Err(e) => return e,
    };
    reconciler.wait_for_schema().await;
    let mut failures = 0u32;
    loop {
        let pages_before = reconciler.pages;
        let error = match reconciler.cycle().await {
            Ok(()) => {
                failures = 0;
                sleep(cfg.poll_interval).await;
                continue;
            }
            Err(e) => e,
        };
        if reconciler.pages > pages_before {
            failures = 0;
        }
        let problem = error.downcast_ref::<Problem>();
        let mut delay = backoff(cfg, failures);
        match problem {
            Some(Problem::Fatal(_)) => return error,
            Some(Problem::Cursor(_)) => {
                delay = cfg.backoff_max;
                error!(error = format!("{error:#}"), "PAYMENTS ARE NOT BEING PROCESSED: the stored cursor needs an operator, see docs/RECONCILER.md");
            }
            Some(Problem::RetryAfter(wait)) => {
                delay = delay.max((*wait).min(MAX_RETRY_AFTER));
                warn!(error = format!("{error:#}"), retry_in = ?delay, "throttled");
            }
            None => {
                warn!(error = format!("{error:#}"), failures, retry_in = ?delay, "will retry")
            }
        }
        failures = failures.saturating_add(1);
        sleep(delay).await;
    }
}

/// Exponential, with the upper half randomised.
fn backoff(cfg: &Config, failures: u32) -> Duration {
    let full = cfg
        .backoff_base
        .saturating_mul(1 << failures.min(16))
        .min(cfg.backoff_max);
    full.mul_f64(0.5 + fastrand::f64() / 2.0)
}

pub struct Reconciler {
    cfg: Config,
    pool: PgPool,
    horizon: Horizon,
    compliance: Compliance,
    status: Arc<Status>,
    last_sweep: Option<Instant>,
    /// Pages that moved the cursor since start.
    pages: u64,
}

impl Reconciler {
    pub fn new(cfg: Config, pool: PgPool, status: Arc<Status>) -> Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            horizon: Horizon::new(
                http.clone(),
                cfg.horizon_url.clone(),
                cfg.horizon_requests_per_hour,
            ),
            compliance: Compliance::new(http, cfg.soroban_rpc_url.clone(), cfg.compliance_contract),
            cfg,
            pool,
            status,
            last_sweep: None,
            pages: 0,
        })
    }

    /// Migrations belong to the API. Until they have run there is nothing to do.
    async fn wait_for_schema(&self) {
        loop {
            let ready: Result<bool, _> = sqlx::query_scalar(
                "SELECT to_regclass('invoices') IS NOT NULL
                    AND to_regclass('payment_events') IS NOT NULL
                    AND to_regclass('reconciler_state') IS NOT NULL",
            )
            .fetch_one(&self.pool)
            .await;
            match ready {
                Ok(true) => return,
                Ok(false) => info!("waiting for the database migrations"),
                Err(e) => warn!(error = %e, "cannot reach the database"),
            }
            sleep(RETRY).await;
        }
    }

    /// One poll: read everything new and, when due, expire what is now provably unpaid.
    pub async fn cycle(&mut self) -> Result<()> {
        let sweep_due = self
            .last_sweep
            .is_none_or(|at| at.elapsed() >= self.cfg.sweep_interval);
        let started = Instant::now();
        // The order matters: take the ledger time first, then read all payments. Whatever
        // closed by that time has then been processed before anything is expired.
        let mut closed_at = None;
        if sweep_due {
            let stored = self.stored_cursor().await?;
            closed_at = Some(self.check_network(stored).await?);
        }
        let mut cursor = match self.stored_cursor().await? {
            Some(cursor) => cursor,
            None => self.first_boot().await?,
        };
        loop {
            let (next, full) = self.page(cursor).await?;
            if next != cursor {
                self.pages += 1;
            }
            cursor = next;
            self.status.progressed(cursor);
            if !full {
                break;
            }
        }
        if let Some(closed_at) = closed_at {
            self.sweep(closed_at - self.cfg.expiry_margin).await?;
            self.last_sweep = Some(started);
        }
        Ok(())
    }

    /// Confirms we are on the right network and that the cursor still makes sense there,
    /// then returns the close time of the newest ledger.
    async fn check_network(&self, cursor: Option<i64>) -> Result<DateTime<Utc>> {
        let ledger = self.horizon.latest_ledger().await?;
        let root = self.horizon.root().await?;
        if root.network_passphrase != self.cfg.network_passphrase {
            return Err(Problem::Fatal(format!(
                "HORIZON_URL serves the network {:?}, but NETWORK_PASSPHRASE is {:?}",
                root.network_passphrase, self.cfg.network_passphrase
            ))
            .into());
        }
        if let Some(cursor) = cursor.or(self.cfg.start_cursor) {
            // The upper 32 bits of a paging token are the ledger sequence.
            let at = cursor >> 32;
            let latest = root.history_latest_ledger.max(ledger.sequence);
            if at > latest + MAX_LEDGERS_AHEAD {
                return Err(Problem::Cursor(format!(
                    "cursor {cursor} is at ledger {at}, but the network is only at {latest}: \
                     was the network reset?"
                ))
                .into());
            }
            // Horizon answers such a cursor with its oldest payments, hiding the gap.
            if at + 1 < root.history_elder_ledger {
                return Err(Problem::Cursor(format!(
                    "cursor {cursor} is at ledger {at}, but this Horizon only has history from \
                     ledger {}: payments in between would be missed",
                    root.history_elder_ledger
                ))
                .into());
            }
        }
        Ok(ledger.closed_at)
    }

    async fn stored_cursor(&self) -> Result<Option<i64>> {
        let row: Option<String> =
            sqlx::query_scalar("SELECT cursor FROM reconciler_state WHERE id = 1")
                .fetch_optional(&self.pool)
                .await?;
        row.map(|raw| {
            raw.parse::<i64>().ok().filter(|c| *c >= 0).ok_or_else(|| {
                Problem::Cursor("the cursor in reconciler_state is not a paging token".into())
                    .into()
            })
        })
        .transpose()
    }

    async fn first_boot(&self) -> Result<i64> {
        let cursor = match self.cfg.start_cursor {
            Some(cursor) => cursor,
            None => {
                let token = match self.horizon.newest_payment().await? {
                    Some(record) => record.paging_token,
                    None => self.horizon.latest_ledger().await?.paging_token,
                };
                let pending: i64 =
                    sqlx::query_scalar("SELECT count(*) FROM invoices WHERE status = 'pending'")
                        .fetch_one(&self.pool)
                        .await?;
                if pending > 0 {
                    error!(
                        pending,
                        "starting from now with invoices already pending: payments made before \
                         this moment will not be seen. Set RECONCILER_START_CURSOR to cover them"
                    );
                }
                parse_token(&token)?
            }
        };
        sqlx::query("INSERT INTO reconciler_state (id, cursor) VALUES (1, $1)")
            .bind(cursor.to_string())
            .execute(&self.pool)
            .await?;
        info!(cursor, "first start");
        Ok(cursor)
    }

    /// Processes one page and moves the cursor past it. Returns the new cursor and whether
    /// the page was full, meaning more is waiting.
    async fn page(&self, cursor: i64) -> Result<(i64, bool)> {
        let limit = self.cfg.page_limit;
        let records = self.horizon.payments_after(cursor, limit).await?;
        let mut last = cursor;
        for record in &records {
            let token = parse_token(&record.paging_token)?;
            anyhow::ensure!(
                token > last,
                "Horizon sent payments out of order ({token} after {last})"
            );
            if let Some(payment) = Payment::from_record(record, &self.cfg.usdc_issuer)
                .with_context(|| format!("payment record {token}"))?
            {
                processor::process(
                    &self.pool,
                    &self.compliance,
                    self.cfg.unknown_policy,
                    &payment,
                )
                .await
                .with_context(|| format!("payment record {token}"))?;
            }
            last = token;
        }
        if last != cursor {
            // Conditional, so a stale instance can never move the cursor backwards.
            let moved = sqlx::query(
                "UPDATE reconciler_state SET cursor = $1, updated_at = now()
                 WHERE id = 1 AND cursor = $2",
            )
            .bind(last.to_string())
            .bind(cursor.to_string())
            .execute(&self.pool)
            .await?;
            anyhow::ensure!(
                moved.rows_affected() == 1,
                "the stored cursor was changed by someone else"
            );
        }
        Ok((last, records.len() >= limit))
    }

    async fn sweep(&self, cutoff: DateTime<Utc>) -> Result<()> {
        sqlx::query(
            "UPDATE reconciler_state
             SET caught_up_to = GREATEST(caught_up_to, $1), updated_at = now() WHERE id = 1",
        )
        .bind(cutoff)
        .execute(&self.pool)
        .await?;
        self.status.caught_up(cutoff);
        // Cancels first: an invoice that is both was cancelled by its merchant.
        let cancelled = processor::cancel_before(&self.pool, cutoff).await?;
        if cancelled > 0 {
            info!(cancelled, "finished cancelling invoices");
        }
        let expired = processor::expire_before(&self.pool, cutoff).await?;
        if expired > 0 {
            info!(expired, "expired unpaid invoices");
        }
        Ok(())
    }
}

fn parse_token(token: &str) -> Result<i64> {
    token
        .parse()
        .with_context(|| format!("Horizon sent the paging token {token:?}"))
}
