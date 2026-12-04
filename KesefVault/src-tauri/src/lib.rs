pub mod crypto;
pub mod quotes;
pub mod vault_db;

use std::sync::Mutex;
use tauri::Manager;
use vault_db::SqlCipherVaultState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let app_dir = app
                .path()
                .app_local_data_dir()
                .expect("Failed to resolve local app data directory");
            std::fs::create_dir_all(&app_dir).ok();
            let db_path = app_dir.join("local_wealth_sqlcipher.db");

            app.manage(SqlCipherVaultState {
                db_path,
                conn: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            crypto::derive_key_argon2id,
            crypto::sha256_transaction_hash,
            crypto::export_vault_encrypted,
            crypto::import_vault_encrypted,
            vault_db::unlock_sqlcipher_vault,
            vault_db::lock_sqlcipher_vault,
            quotes::fetch_anonymous_quotes,
        ])
        .run(tauri::generate_context!())
        .expect("Error while running Israel Wealth Vault Tauri application");
}
