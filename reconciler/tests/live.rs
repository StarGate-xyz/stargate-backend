//! Read-only checks against the public testnet. Run with
//! `COMPLIANCE_CONTRACT_ID=C... cargo test --test live -- --ignored`.

use stargate_reconciler::{compliance::Compliance, horizon::Horizon};

const PAYER: &str = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

#[tokio::test]
#[ignore = "needs the internet"]
async fn testnet_answers_in_the_shapes_we_expect() {
    let contract = std::env::var("COMPLIANCE_CONTRACT_ID").expect("COMPLIANCE_CONTRACT_ID");
    let http = reqwest::Client::new();
    let compliance = Compliance::new(
        http.clone(),
        "https://soroban-testnet.stellar.org".parse().unwrap(),
        stellar_strkey::Contract::from_string(&contract).unwrap(),
    );
    println!("status: {:?}", compliance.status(PAYER).await.unwrap());

    let horizon = Horizon::new(
        http,
        "https://horizon-testnet.stellar.org".parse().unwrap(),
        3400,
    );
    let ledger = horizon.latest_ledger().await.unwrap();
    let root = horizon.root().await.unwrap();
    assert_eq!(root.network_passphrase, "Test SDF Network ; September 2015");
    assert!((root.history_latest_ledger - ledger.sequence).abs() < 20);
    let newest = horizon.newest_payment().await.unwrap().unwrap();
    let cursor: i64 = newest.paging_token.parse().unwrap();
    let page = horizon
        .payments_after(cursor - (5 << 32), 200)
        .await
        .unwrap();
    println!(
        "ledger {}, {} payments in the last 5 ledgers",
        ledger.sequence,
        page.len()
    );
    assert!(!page.is_empty());
}
