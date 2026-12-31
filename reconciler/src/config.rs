use std::{fmt, str::FromStr, time::Duration};

use anyhow::{anyhow, bail, Context, Result};
use reqwest::Url;

/// What to do with a payer the compliance contract knows nothing about, or whose
/// time-limited approval has lapsed. Blocked payers are always refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnknownPolicy {
    Allow,
    Deny,
}

#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub horizon_url: Url,
    pub soroban_rpc_url: Url,
    pub network_passphrase: String,
    pub usdc_issuer: String,
    pub compliance_contract: stellar_strkey::Contract,
    pub unknown_policy: UnknownPolicy,
    /// Only used when the database holds no cursor yet.
    pub start_cursor: Option<i64>,
    pub poll_interval: Duration,
    pub sweep_interval: Duration,
    pub expiry_margin: Duration,
    pub horizon_requests_per_hour: u32,
    pub page_limit: usize,
    pub backoff_base: Duration,
    pub backoff_max: Duration,
    pub port: u16,
}

// Hand-written so DATABASE_URL, or an RPC URL with a key in it, can never reach the logs.
impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("horizon_host", &self.horizon_url.host_str())
            .field("soroban_rpc_host", &self.soroban_rpc_url.host_str())
            .field("network_passphrase", &self.network_passphrase)
            .field("usdc_issuer", &self.usdc_issuer)
            .field(
                "compliance_contract",
                &self.compliance_contract.to_string().as_str(),
            )
            .field("unknown_policy", &self.unknown_policy)
            .field("start_cursor", &self.start_cursor)
            .field("poll_interval", &self.poll_interval)
            .field("sweep_interval", &self.sweep_interval)
            .field("expiry_margin", &self.expiry_margin)
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

impl Config {
    pub fn from_env() -> Result<Self> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let optional = |key: &str| {
            get(key)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let required = |key: &str| optional(key).ok_or_else(|| anyhow!("{key} is required"));

        let database_url = required("DATABASE_URL")?;
        // The parser's own message can quote the input, so it is dropped on purpose.
        if !(database_url.starts_with("postgres://") || database_url.starts_with("postgresql://"))
            || sqlx::postgres::PgConnectOptions::from_str(&database_url).is_err()
        {
            bail!("DATABASE_URL is not a valid postgres:// URL");
        }

        let usdc_issuer = required("USDC_ISSUER")?;
        stellar_strkey::ed25519::PublicKey::from_string(&usdc_issuer)
            .map_err(|_| anyhow!("USDC_ISSUER is not a valid G... account"))?;
        let compliance_contract =
            stellar_strkey::Contract::from_string(&required("COMPLIANCE_CONTRACT_ID")?)
                .map_err(|_| anyhow!("COMPLIANCE_CONTRACT_ID is not a valid C... contract"))?;

        let unknown_policy = match optional("COMPLIANCE_UNKNOWN_POLICY").as_deref() {
            None | Some("allow") => UnknownPolicy::Allow,
            Some("deny") => UnknownPolicy::Deny,
            Some(_) => bail!("COMPLIANCE_UNKNOWN_POLICY must be allow or deny"),
        };
        let start_cursor = optional("RECONCILER_START_CURSOR")
            .map(|v| match v.parse::<i64>() {
                Ok(n) if n >= 0 => Ok(n),
                _ => Err(anyhow!(
                    "RECONCILER_START_CURSOR must be a Horizon paging token (a whole number)"
                )),
            })
            .transpose()?;

        let number = |key: &str, default: u64, min: u64, max: u64| -> Result<u64> {
            let Some(raw) = optional(key) else {
                return Ok(default);
            };
            raw.parse::<u64>()
                .ok()
                .filter(|n| (min..=max).contains(n))
                .with_context(|| format!("{key} must be a whole number from {min} to {max}"))
        };

        Ok(Self {
            horizon_url: http_url("HORIZON_URL", &required("HORIZON_URL")?)?,
            soroban_rpc_url: http_url("SOROBAN_RPC_URL", &required("SOROBAN_RPC_URL")?)?,
            network_passphrase: required("NETWORK_PASSPHRASE")?,
            usdc_issuer,
            compliance_contract,
            unknown_policy,
            start_cursor,
            poll_interval: Duration::from_millis(number("POLL_INTERVAL_MS", 2_500, 250, 60_000)?),
            sweep_interval: Duration::from_millis(number(
                "EXPIRY_INTERVAL_MS",
                30_000,
                1_000,
                600_000,
            )?),
            expiry_margin: Duration::from_secs(number("EXPIRY_SAFETY_MARGIN_SECS", 60, 0, 3_600)?),
            horizon_requests_per_hour: number(
                "HORIZON_MAX_REQUESTS_PER_HOUR",
                3_400,
                60,
                10_000_000,
            )? as u32,
            port: number("PORT", 8080, 1, 65_535)? as u16,
            page_limit: 200,
            backoff_base: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            database_url,
        })
    }
}

fn http_url(key: &str, raw: &str) -> Result<Url> {
    Url::parse(raw)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
        .ok_or_else(|| anyhow!("{key} is not a valid http(s) URL"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env() -> HashMap<&'static str, &'static str> {
        HashMap::from([
            ("DATABASE_URL", "postgres://u:hunter2@localhost/db"),
            ("HORIZON_URL", "https://horizon.example"),
            ("SOROBAN_RPC_URL", "https://rpc.example/key123"),
            ("NETWORK_PASSPHRASE", "Test SDF Network ; September 2015"),
            (
                "USDC_ISSUER",
                "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
            ),
            (
                "COMPLIANCE_CONTRACT_ID",
                "CDL7YB6VKSUX6IAIE2EXIBUIFZIVXEGWEBYZZ62IHPUHPNFAWFM4TOX2",
            ),
        ])
    }

    fn load(env: &HashMap<&'static str, &'static str>) -> Result<Config> {
        Config::from_lookup(|k| env.get(k).map(|v| v.to_string()))
    }

    #[test]
    fn defaults() {
        let c = load(&env()).unwrap();
        assert_eq!(c.poll_interval, Duration::from_millis(2500));
        assert_eq!(c.unknown_policy, UnknownPolicy::Allow);
        assert_eq!(c.expiry_margin, Duration::from_secs(60));
        assert_eq!(c.start_cursor, None);
    }

    #[test]
    fn every_required_variable_is_named_when_missing() {
        for key in env().keys() {
            let mut e = env();
            e.remove(key);
            let err = load(&e).unwrap_err().to_string();
            assert!(err.contains(key), "{err}");
        }
    }

    #[test]
    fn malformed_values_are_named_and_never_echoed() {
        for (key, bad) in [
            ("DATABASE_URL", "mysql://u:hunter2@h/db"),
            ("HORIZON_URL", "horizon"),
            ("SOROBAN_RPC_URL", "ftp://x"),
            (
                "USDC_ISSUER",
                "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA4",
            ),
            ("COMPLIANCE_CONTRACT_ID", "nope"),
            ("COMPLIANCE_UNKNOWN_POLICY", "maybe"),
            ("RECONCILER_START_CURSOR", "-1"),
            ("POLL_INTERVAL_MS", "0"),
            ("PORT", "70000"),
        ] {
            let mut e = env();
            e.insert(key, bad);
            let err = format!("{:#}", load(&e).unwrap_err());
            assert!(err.contains(key), "{err}");
            assert!(!err.contains("hunter2"));
        }
    }

    #[test]
    fn debug_hides_secrets() {
        let text = format!("{:?}", load(&env()).unwrap());
        assert!(!text.contains("hunter2") && !text.contains("key123"));
    }
}
