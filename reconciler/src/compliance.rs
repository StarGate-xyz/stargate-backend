use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use reqwest::Url;
use serde::Deserialize;
use stellar_xdr::{
    ContractId, Hash, HostFunction, InvokeContractArgs, InvokeHostFunctionOp, Limits, Memo,
    MuxedAccount, Operation, OperationBody, Preconditions, ReadXdr, ScAddress, ScSymbol, ScVal,
    SequenceNumber, Transaction, TransactionEnvelope, TransactionExt, TransactionV1Envelope,
    Uint256, VecM, WriteXdr,
};

use crate::{config::UnknownPolicy, horizon::http_failure};

/// Mirrors `AddressStatus` in the compliance contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressStatus {
    Unknown,
    Allowed,
    /// Allowed while the time is strictly before this Unix timestamp.
    AllowedUntil(u64),
    Blocked,
}

impl AddressStatus {
    /// Whether this payer is refused, judged at the time the payment hit the ledger.
    pub fn is_refused(self, policy: UnknownPolicy, paid_at: DateTime<Utc>) -> bool {
        let unknown = policy == UnknownPolicy::Deny;
        match self {
            Self::Blocked => true,
            Self::Allowed => false,
            Self::AllowedUntil(until) => {
                let live = u64::try_from(paid_at.timestamp()).is_ok_and(|now| now < until);
                !live && unknown
            }
            Self::Unknown => unknown,
        }
    }
}

pub struct Compliance {
    http: reqwest::Client,
    rpc: Url,
    contract: [u8; 32],
}

#[derive(Deserialize)]
struct RpcResponse {
    result: Option<Simulation>,
    error: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct Simulation {
    #[serde(default)]
    results: Vec<SimulationResult>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct SimulationResult {
    xdr: String,
}

impl Compliance {
    pub fn new(http: reqwest::Client, rpc: Url, contract: stellar_strkey::Contract) -> Self {
        Self {
            http,
            rpc,
            contract: contract.0,
        }
    }

    /// Any failure to get a clear answer is an error: the caller must not settle.
    pub async fn status(&self, address: &str) -> Result<AddressStatus> {
        let envelope = status_call(self.contract, address)?;
        let response = self
            .http
            .post(self.rpc.clone())
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "simulateTransaction",
                "params": { "transaction": envelope },
            }))
            .send()
            .await
            .map_err(reqwest::Error::without_url)
            .context("Soroban RPC request failed")?;
        if !response.status().is_success() {
            return Err(http_failure("Soroban RPC", &response));
        }
        let body: RpcResponse = response
            .json()
            .await
            .map_err(reqwest::Error::without_url)
            .context("Soroban RPC sent an unreadable response")?;
        if let Some(error) = body.error {
            bail!("Soroban RPC error: {error}");
        }
        let simulation = body.result.context("Soroban RPC sent no result")?;
        if let Some(error) = simulation.error {
            bail!("compliance contract call failed: {error}");
        }
        let result = simulation
            .results
            .first()
            .context("Soroban RPC sent no return value")?;
        decode_status(&result.xdr)
    }
}

fn status_call(contract: [u8; 32], address: &str) -> Result<String> {
    let key = stellar_strkey::ed25519::PublicKey::from_string(address)
        .map_err(|_| anyhow::anyhow!("payer {address} is not a G... account"))?;
    let account =
        stellar_xdr::AccountId(stellar_xdr::PublicKey::PublicKeyTypeEd25519(Uint256(key.0)));
    let call = InvokeContractArgs {
        contract_address: ScAddress::Contract(ContractId(Hash(contract))),
        function_name: ScSymbol("status".try_into()?),
        args: vec![ScVal::Address(ScAddress::Account(account))].try_into()?,
    };
    // Simulation checks neither signatures nor the source account, so a zero key will do.
    let tx = Transaction {
        source_account: MuxedAccount::Ed25519(Uint256([0; 32])),
        fee: 100,
        seq_num: SequenceNumber(0),
        cond: Preconditions::None,
        memo: Memo::None,
        operations: vec![Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: HostFunction::InvokeContract(call),
                auth: VecM::default(),
            }),
        }]
        .try_into()?,
        ext: TransactionExt::V0,
    };
    let envelope = TransactionEnvelope::Tx(TransactionV1Envelope {
        tx,
        signatures: VecM::default(),
    });
    Ok(envelope.to_xdr_base64(Limits::none())?)
}

fn decode_status(xdr: &str) -> Result<AddressStatus> {
    let limits = Limits {
        depth: 16,
        len: 4096,
    };
    let value = ScVal::from_xdr_base64(xdr, limits).context("unreadable compliance status")?;
    let ScVal::Vec(Some(parts)) = &value else {
        bail!("unexpected compliance status {value:?}");
    };
    let name = match parts.first() {
        Some(ScVal::Symbol(s)) => s.0.to_utf8_string_lossy(),
        _ => bail!("unexpected compliance status {value:?}"),
    };
    Ok(match (name.as_str(), &parts[1..]) {
        ("Unknown", []) => AddressStatus::Unknown,
        ("Allowed", []) => AddressStatus::Allowed,
        ("Blocked", []) => AddressStatus::Blocked,
        ("AllowedUntil", [ScVal::U64(until)]) => AddressStatus::AllowedUntil(*until),
        _ => bail!("unexpected compliance status {value:?}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(parts: Vec<ScVal>) -> String {
        ScVal::Vec(Some(parts.try_into().unwrap()))
            .to_xdr_base64(Limits::none())
            .unwrap()
    }

    fn symbol(s: &str) -> ScVal {
        ScVal::Symbol(ScSymbol(s.try_into().unwrap()))
    }

    #[test]
    fn decodes_every_variant() {
        for (parts, want) in [
            (vec![symbol("Unknown")], AddressStatus::Unknown),
            (vec![symbol("Allowed")], AddressStatus::Allowed),
            (vec![symbol("Blocked")], AddressStatus::Blocked),
            (
                vec![symbol("AllowedUntil"), ScVal::U64(9)],
                AddressStatus::AllowedUntil(9),
            ),
        ] {
            assert_eq!(decode_status(&encode(parts)).unwrap(), want);
        }
    }

    #[test]
    fn anything_unexpected_is_an_error_not_a_pass() {
        for parts in [
            vec![],
            vec![symbol("Fine")],
            vec![symbol("AllowedUntil")],
            vec![symbol("Allowed"), ScVal::U64(1)],
            vec![ScVal::U32(1)],
        ] {
            assert!(decode_status(&encode(parts)).is_err());
        }
        let void = ScVal::Void.to_xdr_base64(Limits::none()).unwrap();
        assert!(decode_status(&void).is_err());
        assert!(decode_status("!!").is_err());
    }

    #[test]
    fn policy() {
        use UnknownPolicy::{Allow, Deny};
        let at = DateTime::from_timestamp(100, 0).unwrap();
        for (status, allow, deny) in [
            (AddressStatus::Blocked, true, true),
            (AddressStatus::Allowed, false, false),
            (AddressStatus::Unknown, false, true),
            (AddressStatus::AllowedUntil(101), false, false),
            (AddressStatus::AllowedUntil(100), false, true),
        ] {
            assert_eq!(status.is_refused(Allow, at), allow, "{status:?} allow");
            assert_eq!(status.is_refused(Deny, at), deny, "{status:?} deny");
        }
    }
}
