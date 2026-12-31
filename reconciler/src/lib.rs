//! Watches the Stellar ledger for USDC payments to invoice muxed addresses and settles
//! the matching invoices. The only component allowed to mark an invoice paid.

pub mod compliance;
pub mod config;
pub mod health;
pub mod horizon;
pub mod processor;
pub mod service;
