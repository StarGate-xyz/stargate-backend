use std::{process::ExitCode, sync::Arc};

use anyhow::{Context, Result};
use stargate_reconciler::{
    config::Config,
    health::{self, Status},
    service,
};
use tokio::{
    net::TcpListener,
    signal::unix::{signal, SignalKind},
};
use tracing::{error, info};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> ExitCode {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .json()
        .flatten_event(true)
        .with_env_filter(filter)
        .init();
    match start().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            error!(error = format!("{e:#}"), "exiting");
            ExitCode::FAILURE
        }
    }
}

async fn start() -> Result<()> {
    let cfg = Config::from_env()?;
    info!(config = ?cfg, "starting");
    let mut terminate = signal(SignalKind::terminate())?;
    // Dual-stack, because some platforms only route IPv6 internally.
    let listener = match TcpListener::bind(("::", cfg.port)).await {
        Ok(listener) => listener,
        Err(_) => TcpListener::bind(("0.0.0.0", cfg.port))
            .await
            .with_context(|| format!("cannot listen on port {}", cfg.port))?,
    };
    let status = Arc::new(Status::default());
    tokio::select! {
        result = service::run(cfg, status.clone()) => result,
        result = health::serve(listener, status) => result.context("health server stopped"),
        // Stopping between any two steps is safe: open transactions roll back and are redone.
        _ = terminate.recv() => { info!("SIGTERM, shutting down"); Ok(()) }
        _ = tokio::signal::ctrl_c() => { info!("interrupted, shutting down"); Ok(()) }
    }
}
