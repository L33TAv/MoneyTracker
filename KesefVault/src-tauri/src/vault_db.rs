//! Local SQLite + SQLCipher Encrypted Vault Database (`AES-256` Full-File Encryption)
//!
//! Implements PRD Section 4 ("SQLite + SQLCipher"):
//! Even if the physical device is stolen, the database file on disk is completely
//! unreadable without the Argon2id-derived key from the user's Master Password.

use crate::crypto::derive_raw_key_argon2id;
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;

pub struct SqlCipherVaultState {
    pub db_path: PathBuf,
    pub conn: Mutex<Option<Connection>>,
}

fn initialize_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS transactions (
            id TEXT PRIMARY KEY,
            import_batch_id TEXT NOT NULL,
            hash TEXT NOT NULL,
            tx_date TEXT NOT NULL,
            billing_date TEXT NOT NULL,
            raw_description TEXT NOT NULL,
            clean_description TEXT NOT NULL,
            normalized_merchant TEXT NOT NULL,
            amount_in_cents INTEGER NOT NULL,
            original_amount_in_cents INTEGER NOT NULL,
            original_currency TEXT NOT NULL DEFAULT 'ILS',
            boi_rate TEXT NOT NULL DEFAULT '1',
            tx_type TEXT NOT NULL,
            category_id INTEGER,
            account TEXT,
            installment_current INTEGER,
            installment_total INTEGER,
            transaction_time TEXT,
            excluded INTEGER NOT NULL DEFAULT 0,
            flagged INTEGER NOT NULL DEFAULT 0,
            notes TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(tx_date);
        CREATE INDEX IF NOT EXISTS idx_tx_hash ON transactions(hash);

        CREATE TABLE IF NOT EXISTS stock_trades (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            name_he TEXT,
            market TEXT NOT NULL,
            asset_class TEXT NOT NULL DEFAULT 'STOCK',
            action TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            quantity TEXT NOT NULL,
            price_raw TEXT NOT NULL,
            price_unit TEXT NOT NULL,
            currency TEXT NOT NULL,
            commission TEXT NOT NULL DEFAULT '0',
            boi_rate TEXT NOT NULL DEFAULT '1',
            cpi_index TEXT NOT NULL DEFAULT '108.4',
            thesis TEXT,
            emotion_tag TEXT
        );

        CREATE TABLE IF NOT EXISTS options_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            underlying TEXT NOT NULL,
            option_type TEXT NOT NULL,
            side TEXT NOT NULL,
            market TEXT NOT NULL,
            open_date TEXT NOT NULL,
            expiration_date TEXT,
            strike_price TEXT NOT NULL,
            contracts INTEGER NOT NULL DEFAULT 1,
            multiplier INTEGER NOT NULL DEFAULT 100,
            premium_per_unit TEXT NOT NULL,
            currency TEXT NOT NULL,
            commission TEXT NOT NULL DEFAULT '0',
            boi_rate TEXT NOT NULL DEFAULT '1',
            status TEXT NOT NULL DEFAULT 'OPEN',
            close_premium_per_unit TEXT DEFAULT '0',
            close_commission TEXT DEFAULT '0',
            thesis TEXT
        );

        CREATE TABLE IF NOT EXISTS savings_goals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            bucket_type TEXT NOT NULL,
            target_amount_cents INTEGER NOT NULL,
            current_amount_cents INTEGER NOT NULL DEFAULT 0,
            monthly_contribution_cents INTEGER NOT NULL DEFAULT 0,
            annual_return_pct REAL NOT NULL DEFAULT 6.0,
            deadline TEXT
        );

        CREATE TABLE IF NOT EXISTS market_quotes (
            symbol TEXT PRIMARY KEY,
            price REAL NOT NULL,
            price_unit TEXT NOT NULL,
            currency TEXT NOT NULL,
            as_of TEXT NOT NULL,
            source TEXT NOT NULL
        );
        ",
    )
    .map_err(|e| format!("SQLCipher schema initialization failed (wrong password or corrupt DB): {e}"))
}

#[tauri::command]
pub fn unlock_sqlcipher_vault(
    state: State<'_, SqlCipherVaultState>,
    master_password: String,
) -> Result<bool, String> {
    let conn = Connection::open(&state.db_path)
        .map_err(|e| format!("Failed opening SQLCipher database file: {e}"))?;

    // Derive deterministic 256-bit raw SQLCipher key using Argon2id + domain-separated salt
    let mut salt_hasher = Sha256::new();
    salt_hasher.update(b"ISRAEL_WEALTH_SQLCIPHER_DOMAIN_V1:");
    salt_hasher.update(state.db_path.to_string_lossy().as_bytes());
    let domain_salt = &salt_hasher.finalize()[..16];

    let raw_key = derive_raw_key_argon2id(&master_password, domain_salt, 65536, 3, 4)?;
    let hex_key = hex::encode(raw_key);

    // Apply SQLCipher 4 AES-256-CBC + HMAC-SHA512 page-level encryption key
    conn.pragma_update(None, "key", format!("x'{hex_key}'"))
        .map_err(|e| format!("SQLCipher PRAGMA key failed: {e}"))?;
    conn.pragma_update(None, "cipher_page_size", 4096)
        .map_err(|e| format!("SQLCipher page size config failed: {e}"))?;

    initialize_schema(&conn)?;

    let mut guard = state.conn.lock().map_err(|_| "Mutex poisoned")?;
    *guard = Some(conn);
    Ok(true)
}

#[tauri::command]
pub fn lock_sqlcipher_vault(state: State<'_, SqlCipherVaultState>) -> Result<bool, String> {
    let mut guard = state.conn.lock().map_err(|_| "Mutex poisoned")?;
    *guard = None;
    Ok(true)
}
