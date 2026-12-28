use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::Result;
use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// No successful poll for this long means something needs a look.
const STALE_AFTER: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Starting,
    /// Another instance holds the lock. Healthy, so rolling deploys can finish.
    Standby,
    Active,
}

pub struct Status {
    inner: Mutex<Inner>,
}

struct Inner {
    phase: Phase,
    /// Last successful poll, or when the current phase began.
    fresh: Instant,
    cursor: Option<i64>,
    caught_up_to: Option<DateTime<Utc>>,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                phase: Phase::Starting,
                fresh: Instant::now(),
                cursor: None,
                caught_up_to: None,
            }),
        }
    }
}

impl Status {
    fn with<T>(&self, f: impl FnOnce(&mut Inner) -> T) -> T {
        f(&mut self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner))
    }

    pub fn enter(&self, phase: Phase) {
        self.with(|s| {
            if s.phase != phase {
                s.phase = phase;
                s.fresh = Instant::now();
            }
        });
    }

    pub fn progressed(&self, cursor: i64) {
        self.with(|s| {
            s.cursor = Some(cursor);
            s.fresh = Instant::now();
        });
    }

    pub fn caught_up(&self, to: DateTime<Utc>) {
        self.with(|s| s.caught_up_to = Some(to));
    }

    pub fn report(&self) -> (bool, Value) {
        self.with(|s| {
            let idle = s.fresh.elapsed();
            let healthy = s.phase == Phase::Standby || idle < STALE_AFTER;
            let phase = match s.phase {
                Phase::Starting => "starting",
                Phase::Standby => "standby",
                Phase::Active => "active",
            };
            let body = json!({
                "status": if healthy { "ok" } else { "stalled" },
                "phase": phase,
                "cursor": s.cursor.map(|c| c.to_string()),
                "caught_up_to": s.caught_up_to,
                "seconds_since_progress": idle.as_secs(),
            });
            (healthy, body)
        })
    }
}

pub async fn serve(listener: TcpListener, status: Arc<Status>) -> Result<()> {
    let app = Router::new()
        .route("/health", get(health))
        .with_state(status);
    axum::serve(listener, app).await?;
    Ok(())
}

async fn health(State(status): State<Arc<Status>>) -> (StatusCode, Json<Value>) {
    let (healthy, body) = status.report();
    let code = if healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (code, Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalls_only_when_active_without_progress() {
        let status = Status::default();
        assert!(status.report().0);
        status.with(|s| s.fresh = Instant::now().checked_sub(STALE_AFTER * 2).unwrap());
        assert!(!status.report().0);
        status.enter(Phase::Standby);
        status.with(|s| s.fresh = Instant::now().checked_sub(STALE_AFTER * 2).unwrap());
        assert!(status.report().0);
        status.enter(Phase::Active);
        assert!(status.report().0);
        status.progressed(7);
        assert_eq!(status.report().1["cursor"], "7");
    }
}
