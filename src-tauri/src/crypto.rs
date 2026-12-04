//! RustCrypto Security Module (`Argon2id` + `AES-256-GCM` + `SHA-256`)
//!
//! Implements PRD Section 2 (Channels 1 & 4) & Section 4:
//! - Strong Master Key derivation via RFC 9106 Argon2id
//! - Authenticated End-to-End Encryption (AES-256-GCM) with header AAD tamper detection
//!   for cross-device `.vault` backups (Desktop <-> Mobile)
//! - Deterministic SHA-256 transaction hashing for duplicate prevention

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Key, Nonce,
};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const VAULT_MAGIC: &str = "IWVAULT1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KdfMetadata {
    pub algorithm: String,
    pub mode: String,
    pub memory_ki_b: u32,
    pub iterations: u32,
    pub parallelism: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultHeader {
    pub magic: String,
    pub version: u8,
    pub cipher: String,
    pub kdf: KdfMetadata,
    pub salt: String,
    pub nonce: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultEnvelope {
    pub header: VaultHeader,
    pub ciphertext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InnerIntegrityEnvelope {
    sha256: String,
    data: serde_json::Value,
}

pub fn derive_raw_key_argon2id(
    password: &str,
    salt: &[u8],
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
) -> Result<[u8; 32], String> {
    let params = Params::new(memory_kib.max(8192), iterations.max(2), parallelism.max(1), Some(32))
        .map_err(|e| format!("Invalid Argon2id parameters: {e}"))?;

    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut output_key = [0u8; 32];
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut output_key)
        .map_err(|e| format!("Argon2id key derivation failed: {e}"))?;

    Ok(output_key)
}

#[tauri::command]
pub fn derive_key_argon2id(
    password: String,
    salt_hex: String,
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
) -> Result<String, String> {
    let salt = hex::decode(salt_hex).map_err(|e| format!("Invalid salt hex: {e}"))?;
    let key = derive_raw_key_argon2id(&password, &salt, memory_kib, iterations, parallelism)?;
    Ok(hex::encode(key))
}

#[tauri::command]
pub fn sha256_transaction_hash(date: String, amount_in_cents: i64, raw_description: String) -> String {
    let normalized = raw_description
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let payload = format!("{}|{}|{}", date, amount_in_cents.abs(), normalized);
    let mut hasher = Sha256::new();
    hasher.update(payload.as_bytes());
    hex::encode(hasher.finalize())
}

#[tauri::command]
pub fn export_vault_encrypted(data: serde_json::Value, password: String) -> Result<String, String> {
    if password.len() < 4 {
        return Err("סיסמת המאסטר קצרה מדי".into());
    }

    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce_bytes);

    let memory_kib = 65536; // 64 MiB
    let iterations = 3;
    let parallelism = 4;

    let key_bytes = derive_raw_key_argon2id(&password, &salt, memory_kib, iterations, parallelism)?;

    let header = VaultHeader {
        magic: VAULT_MAGIC.into(),
        version: 1,
        cipher: "AES-256-GCM".into(),
        kdf: KdfMetadata {
            algorithm: "Argon2id".into(),
            mode: "argon2id-rfc9106".into(),
            memory_ki_b: memory_kib,
            iterations,
            parallelism,
        },
        salt: B64.encode(salt),
        nonce: B64.encode(nonce_bytes),
        created_at: chrono::Utc::now().to_rfc3339(),
    };

    let aad = serde_json::to_vec(&header).map_err(|e| e.to_string())?;
    let data_str = serde_json::to_string(&data).map_err(|e| e.to_string())?;

    let mut hasher = Sha256::new();
    hasher.update(data_str.as_bytes());
    let sha256_hex = hex::encode(hasher.finalize());

    let inner = InnerIntegrityEnvelope {
        sha256: sha256_hex,
        data,
    };
    let plaintext = serde_json::to_vec(&inner).map_err(|e| e.to_string())?;

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| "שגיאה בהצפנת קובץ ה-.vault".to_string())?;

    let envelope = VaultEnvelope {
        header,
        ciphertext: B64.encode(ciphertext),
    };

    serde_json::to_string_pretty(&envelope).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn import_vault_encrypted(vault_text: String, password: String) -> Result<serde_json::Value, String> {
    let envelope: VaultEnvelope =
        serde_json::from_str(&vault_text).map_err(|_| "קובץ .vault אינו תקין".to_string())?;

    if envelope.header.magic != VAULT_MAGIC {
        return Err("חתימת קובץ הכספת (.vault) אינה מזוהה".into());
    }

    let salt = B64
        .decode(&envelope.header.salt)
        .map_err(|_| "Salt פגום בקובץ הכספת".to_string())?;
    let nonce_bytes = B64
        .decode(&envelope.header.nonce)
        .map_err(|_| "Nonce פגום בקובץ הכספת".to_string())?;
    let ciphertext = B64
        .decode(&envelope.ciphertext)
        .map_err(|_| "נתונים מוצפנים פגומים".to_string())?;

    let aad = serde_json::to_vec(&envelope.header).map_err(|e| e.to_string())?;
    let key_bytes = derive_raw_key_argon2id(
        &password,
        &salt,
        envelope.header.kdf.memory_ki_b,
        envelope.header.kdf.iterations,
        envelope.header.kdf.parallelism,
    )?;

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
    let nonce = Nonce::from_slice(&nonce_bytes);

    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "אימות ההצפנה נכשל: סיסמה שגויה או שקובץ הגיבוי שונה/נפגם".to_string())?;

    let inner: InnerIntegrityEnvelope =
        serde_json::from_slice(&plaintext).map_err(|_| "מבנה פנימי לא תקין".to_string())?;

    let check_str = serde_json::to_string(&inner.data).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    hasher.update(check_str.as_bytes());
    if hex::encode(hasher.finalize()) != inner.sha256 {
        return Err("אימות שלמות SHA-256 פנימי נכשל".into());
    }

    Ok(inner.data)
}
