//! A throwaway database schema plus a fake Horizon and Soroban RPC on localhost.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, TimeZone, Utc};
use serde_json::{json, Value};
use sqlx::{Executor, PgPool};
use stargate_reconciler::{config::Config, health::Status, service::Reconciler};
use stellar_xdr::{
    HostFunction, Limits, OperationBody, ReadXdr, ScAddress, ScSymbol, ScVal, TransactionEnvelope,
    WriteXdr,
};
use uuid::Uuid;

pub const ISSUER: &str = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
pub const CONTRACT: &str = "CDL7YB6VKSUX6IAIE2EXIBUIFZIVXEGWEBYZZ62IHPUHPNFAWFM4TOX2";
pub const PASSPHRASE: &str = "Test SDF Network ; September 2015";
pub const MERCHANT: &str = "GC2MZMKN5644TG4AEL2EDZTWZVKS3QTSSBKGBGTKJE3HXKOSU6APXUKT";
pub const PAYER: &str = "GCL6NCV3XGLYQ5UBNLCNOQXS2RUQWM7KUM7KH5BIG2566KY335ZH7G65";
pub const ATTACKER: &str = "GDWGAKUV2II4S23YGIMVXSOB3R5O7N7YC5WW7S6HURXI65VB2WH5JE4S";

/// Ledger `n` closes `n` seconds after the start of 2026.
pub fn at(ledger: i64) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap() + chrono::Duration::seconds(ledger)
}

pub fn token(ledger: i64, index: i64) -> i64 {
    (ledger << 32) + index
}

pub struct Chain {
    pub payments: Vec<Value>,
    pub latest: i64,
    pub elder: i64,
    pub passphrase: String,
    pub statuses: HashMap<String, ScVal>,
    pub rpc_down: bool,
    /// Fail /payments requests once this many have been served.
    pub payments_served_before_failure: Option<usize>,
    pub payments_failure: (u16, Option<u64>),
    pub payment_requests: usize,
    pub rpc_requests: usize,
}

type Shared = Arc<Mutex<Chain>>;

pub fn symbols(name: &str, arg: Option<u64>) -> ScVal {
    let mut parts = vec![ScVal::Symbol(ScSymbol(name.try_into().unwrap()))];
    parts.extend(arg.map(ScVal::U64));
    ScVal::Vec(Some(parts.try_into().unwrap()))
}

async fn payments(
    State(chain): State<Shared>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let mut chain = chain.lock().unwrap();
    if chain.payments_served_before_failure == Some(0) {
        let (code, retry_after) = chain.payments_failure;
        let mut response = StatusCode::from_u16(code).unwrap().into_response();
        if let Some(secs) = retry_after {
            response
                .headers_mut()
                .insert("retry-after", secs.to_string().parse().unwrap());
        }
        return response;
    }
    if let Some(left) = &mut chain.payments_served_before_failure {
        *left -= 1;
    }
    chain.payment_requests += 1;
    let limit: usize = query["limit"].parse().unwrap();
    let key = |p: &Value| p["paging_token"].as_str().unwrap().parse::<i64>().unwrap();
    let records: Vec<Value> = if query["order"] == "desc" {
        chain.payments.iter().rev().take(limit).cloned().collect()
    } else {
        let cursor: i64 = query["cursor"].parse().unwrap();
        let newer = chain.payments.iter().filter(|p| key(p) > cursor);
        newer.take(limit).cloned().collect()
    };
    Json(json!({"_embedded": {"records": records}})).into_response()
}

async fn ledgers(State(chain): State<Shared>) -> Json<Value> {
    let latest = chain.lock().unwrap().latest;
    Json(json!({"_embedded": {"records": [{
        "sequence": latest,
        "paging_token": token(latest, 0).to_string(),
        "closed_at": at(latest),
    }]}}))
}

async fn root(State(chain): State<Shared>) -> Json<Value> {
    let chain = chain.lock().unwrap();
    Json(json!({
        "network_passphrase": chain.passphrase,
        "history_latest_ledger": chain.latest,
        "history_elder_ledger": chain.elder,
    }))
}

/// Answers `status(address)`, and only that, for the configured contract.
async fn rpc(State(chain): State<Shared>, Json(body): Json<Value>) -> Response {
    let mut chain = chain.lock().unwrap();
    chain.rpc_requests += 1;
    if chain.rpc_down {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    assert_eq!(body["method"], "simulateTransaction");
    let xdr = body["params"]["transaction"].as_str().unwrap();
    let TransactionEnvelope::Tx(envelope) =
        TransactionEnvelope::from_xdr_base64(xdr, Limits::none()).unwrap()
    else {
        panic!("not a v1 envelope");
    };
    assert!(envelope.signatures.is_empty());
    let OperationBody::InvokeHostFunction(op) = &envelope.tx.operations[0].body else {
        panic!("not a contract call");
    };
    let HostFunction::InvokeContract(call) = &op.host_function else {
        panic!("not a contract call");
    };
    assert_eq!(call.contract_address.to_string(), CONTRACT);
    assert_eq!(call.function_name.to_string(), "status");
    let ScVal::Address(address @ ScAddress::Account(_)) = &call.args[0] else {
        panic!("not an account");
    };
    let status = chain
        .statuses
        .get(&address.to_string())
        .cloned()
        .unwrap_or_else(|| symbols("Unknown", None));
    let xdr = status.to_xdr_base64(Limits::none()).unwrap();
    Json(json!({"jsonrpc": "2.0", "id": 1, "result": {
        "latestLedger": chain.latest, "results": [{"auth": [], "xdr": xdr}],
    }}))
    .into_response()
}

pub struct World {
    pub pool: PgPool,
    pub cfg: Config,
    pub schema: String,
    chain: Shared,
    admin_url: String,
    merchant: Uuid,
}

impl World {
    /// Starts at ledger 100 with one unrelated payment, already past first boot.
    pub async fn new() -> Self {
        let world = Self::before_first_boot().await;
        sqlx::query("INSERT INTO reconciler_state (id, cursor) VALUES (1, $1)")
            .bind(token(100, 1).to_string())
            .execute(&world.pool)
            .await
            .unwrap();
        world
    }

    pub async fn before_first_boot() -> Self {
        let admin_url = std::env::var("TEST_DATABASE_URL")
            .expect("set TEST_DATABASE_URL to a disposable Postgres database");
        let schema = format!("t_{}", Uuid::from_u128(fastrand::u128(..)).simple());
        let admin = PgPool::connect(&admin_url).await.unwrap();
        admin
            .execute(format!("CREATE SCHEMA {schema}").as_str())
            .await
            .unwrap();
        admin.close().await;
        let joiner = if admin_url.contains('?') { '&' } else { '?' };
        let url = format!("{admin_url}{joiner}options=-csearch_path%3D{schema}");
        let pool = PgPool::connect(&url).await.unwrap();
        pool.execute(include_str!("../../../db/migrations/001_init.sql"))
            .await
            .unwrap();
        let merchant = sqlx::query_scalar(
            "INSERT INTO merchants (email, password_hash, recovery_hash, name)
             VALUES ('m@example.com', 'x', 'x', 'M') RETURNING id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO webhooks (merchant_id, url, secret_enc, events)
             VALUES ($1, 'https://example.com', 'x', '{invoice.paid,invoice.expired,invoice.cancelled}')",
        )
        .bind(merchant)
        .execute(&pool)
        .await
        .unwrap();

        let chain = Arc::new(Mutex::new(Chain {
            payments: vec![payment(100, 1, 5, "1.0000000")],
            latest: 100,
            elder: 1,
            passphrase: PASSPHRASE.into(),
            statuses: HashMap::new(),
            rpc_down: false,
            payments_served_before_failure: None,
            payments_failure: (503, None),
            payment_requests: 0,
            rpc_requests: 0,
        }));
        let app = Router::new()
            .route("/", get(root))
            .route("/payments", get(payments))
            .route("/ledgers", get(ledgers))
            .route("/rpc", post(rpc))
            .with_state(chain.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let env = HashMap::from([
            ("DATABASE_URL", url),
            ("HORIZON_URL", base.clone()),
            ("SOROBAN_RPC_URL", format!("{base}/rpc")),
            ("NETWORK_PASSPHRASE", PASSPHRASE.into()),
            ("USDC_ISSUER", ISSUER.into()),
            ("COMPLIANCE_CONTRACT_ID", CONTRACT.into()),
        ]);
        let mut cfg = Config::from_lookup(|k| env.get(k).cloned()).unwrap();
        cfg.poll_interval = Duration::from_millis(30);
        cfg.sweep_interval = Duration::ZERO;
        cfg.backoff_base = Duration::from_millis(30);
        cfg.backoff_max = Duration::from_millis(200);
        cfg.horizon_requests_per_hour = 10_000_000;
        Self {
            pool,
            cfg,
            schema,
            chain,
            admin_url,
            merchant,
        }
    }

    pub fn chain<T>(&self, f: impl FnOnce(&mut Chain) -> T) -> T {
        f(&mut self.chain.lock().unwrap())
    }

    /// Adds a payment and closes its ledger.
    pub fn pay(&self, record: Value) {
        self.chain(|c| {
            let ledger = record["paging_token"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
                >> 32;
            c.latest = c.latest.max(ledger);
            c.payments.push(record);
        });
    }

    pub async fn invoice(&self, muxed_id: i64, amount: &str, expires: i64) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO invoices
               (merchant_id, amount_usdc, muxed_id, destination, muxed_address, expires_at)
             VALUES ($1, $2::numeric, $3, $4, 'M', $5) RETURNING id",
        )
        .bind(self.merchant)
        .bind(amount)
        .bind(muxed_id)
        .bind(MERCHANT)
        .bind(at(expires))
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    /// A fresh instance, as after a restart.
    pub fn reconciler(&self) -> Reconciler {
        let status = Arc::new(Status::default());
        Reconciler::new(self.cfg.clone(), self.pool.clone(), status).unwrap()
    }

    pub async fn cycle(&self) -> anyhow::Result<()> {
        self.reconciler().cycle().await
    }

    pub async fn status(&self, invoice: Uuid) -> String {
        sqlx::query_scalar("SELECT status FROM invoices WHERE id = $1")
            .bind(invoice)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    pub async fn outcomes(&self, invoice: Uuid) -> Vec<String> {
        sqlx::query_scalar("SELECT outcome FROM payment_events WHERE invoice_id = $1 ORDER BY id")
            .bind(invoice)
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }

    pub async fn webhooks(&self, invoice: Uuid) -> Vec<String> {
        sqlx::query_scalar("SELECT event_type FROM webhook_deliveries WHERE invoice_id = $1")
            .bind(invoice)
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }

    pub async fn cursor(&self) -> i64 {
        let raw: String = sqlx::query_scalar("SELECT cursor FROM reconciler_state")
            .fetch_one(&self.pool)
            .await
            .unwrap();
        raw.parse().unwrap()
    }

    pub async fn caught_up_to(&self) -> Option<DateTime<Utc>> {
        sqlx::query_scalar("SELECT caught_up_to FROM reconciler_state")
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    pub async fn eventually_status(&self, invoice: Uuid, want: &str) {
        for _ in 0..200 {
            if self.status(invoice).await == want {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("invoice never became {want}");
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let (url, schema) = (self.admin_url.clone(), self.schema.clone());
        let cleanup = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                if let Ok(pool) = PgPool::connect(&url).await {
                    let sql = format!(
                        "SET lock_timeout = '2s'; SET client_min_messages = error;
                         DROP SCHEMA {schema} CASCADE"
                    );
                    let _ = pool.execute(sql.as_str()).await;
                }
            });
        });
        let _ = cleanup.join();
    }
}

/// A plain USDC payment from PAYER to MERCHANT, shaped like a real Horizon record.
pub fn payment(ledger: i64, index: i64, muxed_id: u64, amount: &str) -> Value {
    json!({
        "id": token(ledger, index).to_string(),
        "paging_token": token(ledger, index).to_string(),
        "transaction_successful": true,
        "source_account": PAYER,
        "type": "payment",
        "type_i": 1,
        "created_at": at(ledger),
        "transaction_hash": format!("{:064x}", token(ledger, index)),
        "asset_type": "credit_alphanum4",
        "asset_code": "USDC",
        "asset_issuer": ISSUER,
        "from": PAYER,
        "to": MERCHANT,
        "to_muxed": "M",
        "to_muxed_id": muxed_id.to_string(),
        "amount": amount,
    })
}

pub fn with(mut record: Value, patch: Value) -> Value {
    for (key, value) in patch.as_object().unwrap() {
        record[key] = value.clone();
    }
    record
}
