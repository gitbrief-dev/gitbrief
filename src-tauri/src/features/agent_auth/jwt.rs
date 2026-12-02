use std::time::{SystemTime, UNIX_EPOCH};

use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::{Deserialize, Serialize};

use crate::contracts::AppError;

const JWT_ISSUED_AT_BACKDATE_SECS: u64 = 60;
const JWT_LIFETIME_SECS: u64 = 540;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct GitHubAppJwtClaims {
    pub iat: u64,
    pub exp: u64,
    pub iss: String,
}

pub(crate) fn current_unix_secs() -> Result<u64, AppError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|err| AppError::IoError(format!("システム時刻の取得に失敗しました: {err}")))
}

pub(crate) fn normalize_pem(raw_pem: &str) -> String {
    raw_pem.replace("\r\n", "\n").trim().to_string()
}

pub(crate) fn generate_github_app_jwt(
    app_id: &str,
    private_key_pem: &str,
) -> Result<String, AppError> {
    let now = current_unix_secs()?;
    generate_github_app_jwt_at(app_id, private_key_pem, now)
}

pub(crate) fn generate_github_app_jwt_at(
    app_id: &str,
    private_key_pem: &str,
    now_secs: u64,
) -> Result<String, AppError> {
    let trimmed_id = app_id.trim();
    if trimmed_id.is_empty() {
        return Err(AppError::GitError(
            "GitHub App ID を入力してください。".to_string(),
        ));
    }

    let normalized_pem = normalize_pem(private_key_pem);
    if normalized_pem.is_empty() {
        return Err(AppError::GitError(
            "GitHub App の秘密鍵（PEM）を入力してください。".to_string(),
        ));
    }
    if normalized_pem.contains("PUBLIC KEY") && !normalized_pem.contains("PRIVATE KEY") {
        return Err(AppError::GitError(
            "公開鍵ではなく RSA 秘密鍵（PKCS#1 または PKCS#8 PEM）を指定してください。".to_string(),
        ));
    }

    let encoding_key = EncodingKey::from_rsa_pem(normalized_pem.as_bytes()).map_err(|_| {
        AppError::GitError(
            "RSA 秘密鍵の形式が不正です（PKCS#1 または PKCS#8 PEM を確認してください）。"
                .to_string(),
        )
    })?;

    let claims = GitHubAppJwtClaims {
        iat: now_secs.saturating_sub(JWT_ISSUED_AT_BACKDATE_SECS),
        exp: now_secs.saturating_add(JWT_LIFETIME_SECS),
        iss: trimmed_id.to_string(),
    };

    encode(&Header::new(Algorithm::RS256), &claims, &encoding_key).map_err(|_| {
        AppError::GitError(
            "GitHub App JWT（RS256）の署名に失敗しました。有効な RSA 秘密鍵（2048bit 以上）か確認してください。"
                .to_string(),
        )
    })
}
