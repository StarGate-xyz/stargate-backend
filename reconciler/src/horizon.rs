use std::{fmt, time::Duration};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use reqwest::{header::RETRY_AFTER, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize};
use tokio::{sync::Mutex, time::Instant};

/// Failures the main loop has to tell apart from an ordinary "try again".
#[derive(Debug)]
pub enum Problem {
    /// The server named how long to stay away.
    RetryAfter(Duration),
    /// The stored cursor cannot be trusted on this network. Needs an operator.
    Cursor(String),
    /// Misconfiguration that retrying cannot fix.
    Fatal(String),
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RetryAfter(d) => write!(f, "asked to retry after {}s", d.as_secs()),
            Self::Cursor(m) | Self::Fatal(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for Problem {}

/// One entry of the /payments feed. Most kinds of entry lack most of these fields.
#[derive(Debug, Clone, Deserialize)]
pub struct Record {
    pub paging_token: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub transaction_successful: Option<bool>,
    pub transaction_hash: Option<String>,
    pub created_at: Option<DateTime<Utc>>,
    pub asset_code: Option<String>,
    pub asset_issuer: Option<String>,
    /// For path payments this is the amount the destination received.
    pub amount: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    /// Horizon sends a string; a bare number is accepted too.
    pub to_muxed_id: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Ledger {
    pub sequence: i64,
    pub paging_token: String,
    pub closed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Root {
    pub network_passphrase: String,
    pub history_latest_ledger: i64,
    pub history_elder_ledger: i64,
}

#[derive(Deserialize)]
struct Page<T> {
    _embedded: Embedded<T>,
}

#[derive(Deserialize)]
struct Embedded<T> {
    records: Vec<T>,
}

pub struct Horizon {
    http: reqwest::Client,
    base: Url,
    budget: Budget,
}

impl Horizon {
    pub fn new(http: reqwest::Client, base: Url, requests_per_hour: u32) -> Self {
        Self {
            http,
            base,
            budget: Budget::new(requests_per_hour),
        }
    }

    pub async fn payments_after(&self, cursor: i64, limit: usize) -> Result<Vec<Record>> {
        let query = [
            ("cursor", cursor.to_string()),
            ("limit", limit.to_string()),
            ("order", "asc".to_owned()),
        ];
        self.page("payments", &query).await
    }

    pub async fn newest_payment(&self) -> Result<Option<Record>> {
        Ok(self.page("payments", &newest()).await?.pop())
    }

    pub async fn latest_ledger(&self) -> Result<Ledger> {
        let mut records = self.page("ledgers", &newest()).await?;
        records.pop().context("Horizon returned no ledgers")
    }

    pub async fn root(&self) -> Result<Root> {
        self.get("", &[]).await
    }

    async fn page<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Vec<T>> {
        Ok(self.get::<Page<T>>(path, query).await?._embedded.records)
    }

    async fn get<T: DeserializeOwned>(&self, path: &str, query: &[(&str, String)]) -> Result<T> {
        self.budget.take().await;
        let mut url = self.base.clone();
        url.set_path(&format!(
            "{}/{path}",
            self.base.path().trim_end_matches('/')
        ));
        let response = self
            .http
            .get(url)
            .query(query)
            .send()
            .await
            .map_err(reqwest::Error::without_url)
            .context("Horizon request failed")?;
        let status = response.status();
        if status.is_success() {
            return response
                .json()
                .await
                .map_err(reqwest::Error::without_url)
                .with_context(|| format!("Horizon /{path} sent an unreadable response"));
        }
        // 400 "cursor: invalid value" and 410 "before history".
        if path == "payments" && matches!(status, StatusCode::BAD_REQUEST | StatusCode::GONE) {
            return Err(Problem::Cursor(format!(
                "Horizon rejected the payments cursor with HTTP {status}"
            ))
            .into());
        }
        Err(http_failure("Horizon", &response))
    }
}

/// An error for a non-2xx response, carrying Retry-After when there is one.
pub fn http_failure(who: &str, response: &reqwest::Response) -> anyhow::Error {
    let message = format!("{who} answered HTTP {}", response.status());
    let after = response
        .headers()
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    match after {
        Some(secs) => {
            anyhow::Error::new(Problem::RetryAfter(Duration::from_secs(secs))).context(message)
        }
        None => anyhow::anyhow!(message),
    }
}

fn newest() -> [(&'static str, String); 2] {
    [("order", "desc".to_owned()), ("limit", "1".to_owned())]
}

/// Token bucket that keeps us under Horizon's hourly quota, including while catching up
/// after an outage, when full pages are fetched back to back.
struct Budget {
    per_second: f64,
    burst: f64,
    state: Mutex<(f64, Instant)>,
}

impl Budget {
    fn new(per_hour: u32) -> Self {
        let burst = (f64::from(per_hour) / 60.0).max(1.0);
        Self {
            per_second: f64::from(per_hour) / 3600.0,
            burst,
            state: Mutex::new((burst, Instant::now())),
        }
    }

    async fn take(&self) {
        let mut state = self.state.lock().await;
        loop {
            let now = Instant::now();
            let refill = now.duration_since(state.1).as_secs_f64() * self.per_second;
            *state = ((state.0 + refill).min(self.burst), now);
            if state.0 >= 1.0 {
                state.0 -= 1.0;
                return;
            }
            let wait = (1.0 - state.0) / self.per_second;
            tokio::time::sleep(Duration::from_secs_f64(wait + 0.001)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn budget_allows_a_burst_then_paces() {
        let budget = Budget::new(36_000); // 10 per second, burst 600
        *budget.state.lock().await = (2.0, Instant::now());
        let start = Instant::now();
        for _ in 0..4 {
            budget.take().await;
        }
        let took = start.elapsed();
        assert!(took >= Duration::from_millis(180), "{took:?}");
    }
}
