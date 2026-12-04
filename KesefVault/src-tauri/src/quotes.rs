//! Zero-Knowledge Anonymous Outbound Stock & FX Quote Worker
//!
//! Implements PRD Section 2, Channels 2 & 3:
//! - Strict Separation of Concerns: receives ONLY public ticker symbols (`Vec<String>`).
//! - Validates symbols against strict ASCII whitelist (`A-Z0-9.-=^`) and randomizes request order.
//! - Zero cookies, zero user-agent fingerprinting, zero quantities or portfolio balances ever leave the device.
//! - Respects Closed Vault / Air-Gapped mode (`air_gapped == true` blocks all network I/O).

use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketQuote {
    pub symbol: String,
    pub price: f64,
    pub currency: String,
    pub as_of: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteError {
    pub symbol: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub timestamp: String,
    pub runtime: String,
    pub status: String,
    pub symbols_sent: Vec<String>,
    pub received_count: usize,
    pub payload_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteBatchResponse {
    pub ok: bool,
    pub blocked_by_air_gap: bool,
    pub quotes: Vec<MarketQuote>,
    pub errors: Vec<QuoteError>,
    pub audit_entry: AuditEntry,
}

fn is_valid_public_ticker(sym: &str) -> bool {
    !sym.is_empty()
        && sym.len() <= 15
        && sym
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '=' | '^'))
}

#[tauri::command]
pub async fn fetch_anonymous_quotes(symbols: Vec<String>, air_gapped: bool) -> QuoteBatchResponse {
    if air_gapped {
        return QuoteBatchResponse {
            ok: false,
            blocked_by_air_gap: true,
            quotes: vec![],
            errors: vec![QuoteError {
                symbol: "*".into(),
                message: "מצב כספת סגורה (אופליין מוחלט) פעיל — כל גישת רשת נחסמה בליבת ה-Rust.".into(),
            }],
            audit_entry: AuditEntry {
                timestamp: chrono::Utc::now().to_rfc3339(),
                runtime: "Tauri Rust Core".into(),
                status: "BLOCKED_AIRGAP".into(),
                symbols_sent: vec![],
                received_count: 0,
                payload_note: "חסום ע\"י מצב כספת סגורה (Air-Gapped Vault).".into(),
            },
        };
    }

    // Deduplicate, sanitize & shuffle ticker order (Zero-Knowledge)
    let mut unique_set = HashSet::new();
    for raw in symbols {
        let up = raw.trim().to_ascii_uppercase();
        if is_valid_public_ticker(&up) {
            unique_set.insert(up);
        }
    }
    let mut sanitized: Vec<String> = unique_set.into_iter().collect();
    sanitized.shuffle(&mut rand::thread_rng());

    let client = match reqwest::Client::builder()
        .user_agent("Mozilla/5.0")
        .timeout(std::time::Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return QuoteBatchResponse {
                ok: false,
                blocked_by_air_gap: false,
                quotes: vec![],
                errors: vec![QuoteError {
                    symbol: "*".into(),
                    message: e.to_string(),
                }],
                audit_entry: AuditEntry {
                    timestamp: chrono::Utc::now().to_rfc3339(),
                    runtime: "Tauri Rust Core".into(),
                    status: "CLIENT_ERROR".into(),
                    symbols_sent: vec![],
                    received_count: 0,
                    payload_note: String::new(),
                },
            };
        }
    };

    let mut quotes = Vec::new();
    let mut errors = Vec::new();

    for sym in &sanitized {
        let url = format!(
            "https://query1.finance.yahoo.com/v8/finance/chart/{}?interval=1d&range=5d",
            sym
        );

        match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    let meta = &json["chart"]["result"][0]["meta"];
                    if let Some(price) = meta["regularMarketPrice"].as_f64() {
                        let currency = meta["currency"]
                            .as_str()
                            .unwrap_or(if sym.ends_with(".TA") { "ILA" } else { "USD" })
                            .to_string();
                        quotes.push(MarketQuote {
                            symbol: sym.clone(),
                            price,
                            currency,
                            as_of: chrono::Utc::now().format("%Y-%m-%d").to_string(),
                            source: "Yahoo Finance (Rust Anonymous Worker)".into(),
                        });
                    } else {
                        errors.push(QuoteError {
                            symbol: sym.clone(),
                            message: "חסר מחיר סגירה בתשובת השרת".into(),
                        });
                    }
                }
            }
            Ok(resp) => errors.push(QuoteError {
                symbol: sym.clone(),
                message: format!("HTTP {}", resp.status()),
            }),
            Err(e) => errors.push(QuoteError {
                symbol: sym.clone(),
                message: e.to_string(),
            }),
        }
    }

    let ok = !quotes.is_empty();
    let count = quotes.len();

    QuoteBatchResponse {
        ok,
        blocked_by_air_gap: false,
        quotes,
        errors,
        audit_entry: AuditEntry {
            timestamp: chrono::Utc::now().to_rfc3339(),
            runtime: "Tauri Rust Core".into(),
            status: if ok { "SUCCESS".into() } else { "FAILED".into() },
            symbols_sent: sanitized,
            received_count: count,
            payload_note: "Zero-Knowledge: נשלחו סימולים ציבוריים בלבד ללא פרטים מזהים או כמויות.".into(),
        },
    }
}
