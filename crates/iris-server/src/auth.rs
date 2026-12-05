use std::env;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::Utc;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tracing::warn;
use uuid::Uuid;

use crate::routes::AppState;

const SESSION_COOKIE_NAME: &str = "iris_session";
const SESSION_TTL_SECS: i64 = 86_400;

#[derive(Debug, Clone)]
pub struct AuthIdentity {
    pub role: String,
}

#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub api_token: Option<String>,
    pub kiosk_pin: Option<String>,
    session_secret: [u8; 32],
    pub auth_disabled: bool,
    pub secure_cookie: bool,
}

impl AuthConfig {
    pub fn from_env() -> Self {
        let api_token = env::var("IRIS_API_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let kiosk_pin = env::var("IRIS_KIOSK_PIN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let auth_disabled = env::var("IRIS_AUTH_DISABLED")
            .ok()
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
        let secure_cookie = env::var("IRIS_COOKIE_SECURE")
            .ok()
            .map(|v| v.eq_ignore_ascii_case("true") || v == "1")
            .unwrap_or(true);

        let secret_seed = env::var("IRIS_SESSION_SECRET")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("{}{}", Uuid::new_v4(), Uuid::new_v4()));

        let mut hasher = Sha256::new();
        hasher.update(secret_seed.as_bytes());
        let session_secret: [u8; 32] = hasher.finalize().into();

        if auth_disabled {
            warn!("IRIS_AUTH_DISABLED=true: mutant routes are unprotected!");
        } else if api_token.is_none() && kiosk_pin.is_none() {
            warn!("Neither IRIS_API_TOKEN nor IRIS_KIOSK_PIN is set: mutant routes will fail closed (401)");
        }

        Self {
            api_token,
            kiosk_pin,
            session_secret,
            auth_disabled,
            secure_cookie,
        }
    }

    #[cfg(test)]
    pub fn for_tests(
        api_token: Option<&str>,
        kiosk_pin: Option<&str>,
        auth_disabled: bool,
    ) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(b"iris-test-session-secret");
        Self {
            api_token: api_token.map(ToString::to_string),
            kiosk_pin: kiosk_pin.map(ToString::to_string),
            session_secret: hasher.finalize().into(),
            auth_disabled,
            secure_cookie: false,
        }
    }

    pub fn authenticate_request(
        &self,
        headers: &HeaderMap,
        query: Option<&str>,
    ) -> Result<AuthIdentity, &'static str> {
        if self.auth_disabled {
            return Ok(AuthIdentity {
                role: "operator".to_string(),
            });
        }

        if self.api_token.is_none() && self.kiosk_pin.is_none() {
            return Err("Authentication not configured");
        }

        if let Some(auth_header) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            if let Some(bearer) = auth_header.strip_prefix("Bearer ").map(str::trim) {
                if self.verify_api_token(bearer) {
                    return Ok(AuthIdentity {
                        role: "api-token".to_string(),
                    });
                }
            }
        }

        if let Some(pin) = headers
            .get("x-iris-pin")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
        {
            if self.verify_kiosk_pin(pin) {
                return Ok(AuthIdentity {
                    role: "kiosk".to_string(),
                });
            }
        }

        if let Some(token_param) = extract_query_param(query, "token") {
            if self.verify_api_token(token_param)
                || self.verify_session_token(token_param).is_some()
            {
                return Ok(AuthIdentity {
                    role: "ws-token".to_string(),
                });
            }
        }

        if let Some(cookie_val) = extract_cookie(headers, SESSION_COOKIE_NAME) {
            if let Some(role) = self.verify_session_token(cookie_val) {
                return Ok(AuthIdentity { role });
            }
        }

        Err("Unauthorized")
    }

    fn verify_api_token(&self, candidate: &str) -> bool {
        self.api_token
            .as_deref()
            .is_some_and(|expected| constant_time_eq(expected, candidate))
    }

    fn verify_kiosk_pin(&self, candidate: &str) -> bool {
        self.kiosk_pin
            .as_deref()
            .is_some_and(|expected| constant_time_eq(expected, candidate))
    }

    fn issue_session_token(&self, role: &str) -> String {
        let now = Utc::now().timestamp();
        let sig = self.sign_session(now, role);
        format!("{now}.{role}.{sig}")
    }

    fn verify_session_token(&self, token: &str) -> Option<String> {
        let mut parts = token.splitn(3, '.');
        let ts_str = parts.next()?;
        let role = parts.next()?;
        let sig = parts.next()?;
        let ts: i64 = ts_str.parse().ok()?;
        let now = Utc::now().timestamp();
        if now - ts > SESSION_TTL_SECS || ts > now + 60 {
            return None;
        }
        let expected_sig = self.sign_session(ts, role);
        if constant_time_eq(&expected_sig, sig) {
            Some(role.to_string())
        } else {
            None
        }
    }

    fn sign_session(&self, ts: i64, role: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.session_secret);
        hasher.update(b":");
        hasher.update(ts.to_string().as_bytes());
        hasher.update(b":");
        hasher.update(role.as_bytes());
        let digest = hasher.finalize();
        hex_encode(&digest)
    }

    fn build_session_cookie(&self, token: &str) -> String {
        let secure = if self.secure_cookie { "; Secure" } else { "" };
        format!(
            "{SESSION_COOKIE_NAME}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={SESSION_TTL_SECS}{secure}"
        )
    }

    fn clear_session_cookie(&self) -> String {
        let secure = if self.secure_cookie { "; Secure" } else { "" };
        format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{secure}")
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    ha.ct_eq(&hb).into()
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn extract_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    for raw in headers.get_all(header::COOKIE) {
        let Ok(cookie_str) = raw.to_str() else {
            continue;
        };
        for pair in cookie_str.split(';') {
            let trimmed = pair.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == name {
                    return Some(v.trim());
                }
            }
        }
    }
    None
}

fn extract_query_param<'a>(query: Option<&'a str>, key: &str) -> Option<&'a str> {
    let q = query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key && !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

pub async fn require_auth(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    match state
        .auth
        .authenticate_request(req.headers(), req.uri().query())
    {
        Ok(identity) => {
            req.extensions_mut().insert(identity);
            next.run(req).await
        }
        Err(reason) => (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": reason,
                "auth_required": true
            })),
        )
            .into_response(),
    }
}

pub async fn security_headers(req: Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        "nosniff".parse().expect("valid header value"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        "DENY".parse().expect("valid header value"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        "strict-origin-when-cross-origin"
            .parse()
            .expect("valid header value"),
    );
    resp
}

pub async fn auth_status(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    let identity = state.auth.authenticate_request(&headers, None).ok();
    Json(serde_json::json!({
        "auth_enabled": !state.auth.auth_disabled,
        "authenticated": identity.is_some(),
        "role": identity.map(|i| i.role),
        "methods": ["bearer", "pin"]
    }))
}

#[derive(Deserialize)]
pub struct LoginRequest {
    #[serde(default)]
    pub pin: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
}

pub async fn auth_login(
    State(state): State<AppState>,
    Json(req): Json<LoginRequest>,
) -> impl IntoResponse {
    if state.auth.auth_disabled {
        return (
            StatusCode::OK,
            Json(serde_json::json!({
                "authenticated": true,
                "role": "operator"
            })),
        )
            .into_response();
    }

    let role = if let Some(pin) = req.pin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if state.auth.verify_kiosk_pin(pin) {
            Some("kiosk")
        } else {
            None
        }
    } else if let Some(tok) = req
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if state.auth.verify_api_token(tok) {
            Some("api-token")
        } else {
            None
        }
    } else {
        None
    };

    let Some(role) = role else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "authenticated": false,
                "error": "Identifiants invalides"
            })),
        )
            .into_response();
    };

    let session_token = state.auth.issue_session_token(role);
    let cookie = state.auth.build_session_cookie(&session_token);
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(serde_json::json!({
            "authenticated": true,
            "role": role
        })),
    )
        .into_response()
}

pub async fn auth_logout(State(state): State<AppState>) -> impl IntoResponse {
    let cookie = state.auth.clear_session_cookie();
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(serde_json::json!({ "authenticated": false })),
    )
}

pub fn decided_by_from_ext(ext: Option<&Extension<AuthIdentity>>) -> String {
    ext.map(|Extension(id)| id.role.clone())
        .unwrap_or_else(|| "operator".to_string())
}
