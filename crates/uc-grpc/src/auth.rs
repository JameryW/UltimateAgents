//! gRPC auth interceptor for protecting business services with a shared bearer token.
//!
//! When a token is configured, EngineService / TaskService /
//! DashboardService require `Authorization: Bearer <UC_DASHBOARD_TOKEN>`.
//! WorkerService accepts `UC_WORKER_TOKEN` (falling back to the dashboard
//! token when no separate worker credential is configured). The standard
//! tonic_health service is intentionally NOT protected so kube / docker health
//! probes keep working.
//!
//! When the configured token is empty, the interceptor is a no-op (allows all
//! requests) — preserving backwards compatibility for dev / local deployments
//! that do not set `UC_DASHBOARD_TOKEN`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;
use tonic::service::Interceptor;
use tonic::{Request, Status};

/// The expected `Authorization` header scheme prefix.
const BEARER_PREFIX: &str = "Bearer ";
const GATEWAY_TOKEN_PREFIX: &str = "ugw1";
const GATEWAY_AUDIENCE: &str = "gateway";
const SESSION_CONTEXT: &[u8] = b"ultimateagents.dashboard.session.v1";
const SESSION_PASSWORD_CONTEXT: &[u8] = b"ultimateagents.dashboard.session.password.v1\0";
const GATEWAY_SIGNING_CONTEXT: &[u8] = b"ultimateagents.gateway.capability.v1";
const DEFAULT_GATEWAY_TOKEN_MAX_TTL_SECONDS: i64 = 60 * 60;
const MIN_GATEWAY_TOKEN_MAX_TTL_SECONDS: i64 = 60;
const REVOCATION_FILE_NAME: &str = "revoked-tokens.log";

type HmacSha256 = Hmac<Sha256>;

struct VerifiedGatewayCapability {
    jti: Option<String>,
    session_id: Option<String>,
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(message);
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn valid_token_id(value: &str) -> bool {
    (16..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Shared append-only deny-list written by the Dashboard API on logout.
///
/// Entries are `<random jti> <unix expiry>`; expired entries are ignored. The
/// cache reloads whenever the file length/mtime changes, so a revocation from
/// another process is observed on the next RPC without a Gateway restart.
#[derive(Debug)]
pub struct RevocationList {
    path: PathBuf,
    state: RwLock<RevocationState>,
}

#[derive(Debug, Default)]
struct RevocationState {
    revoked: HashMap<String, i64>,
    marker: Option<(Option<SystemTime>, u64)>,
    loaded: bool,
}

impl RevocationList {
    /// Build from `UC_AUTH_REVOCATION_DIR`; disabled when unset/blank.
    pub fn from_env() -> Option<Self> {
        let directory = std::env::var("UC_AUTH_REVOCATION_DIR").ok()?;
        let directory = directory.trim();
        if directory.is_empty() {
            return None;
        }
        Some(Self::new(Path::new(directory).join(REVOCATION_FILE_NAME)))
    }

    /// Use a specific log path (tests and explicit embedders).
    pub fn new(path: PathBuf) -> Self {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        Self {
            path,
            state: RwLock::new(RevocationState::default()),
        }
    }

    fn refresh(state: &mut RevocationState, path: &Path, now: i64) {
        let metadata = match fs::metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                state.revoked.clear();
                state.marker = None;
                state.loaded = true;
                return;
            }
            Err(_) => {
                state.revoked.retain(|_, expires_at| *expires_at > now);
                return;
            }
        };
        let marker = (metadata.modified().ok(), metadata.len());
        if state.loaded && state.marker == Some(marker) {
            state.revoked.retain(|_, expires_at| *expires_at > now);
            return;
        }
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(_) => return,
        };
        let mut refreshed = HashMap::new();
        for line in bytes.split(|byte| *byte == b'\n') {
            if line.len() > 256 {
                continue;
            }
            let Ok(text) = std::str::from_utf8(line) else {
                continue;
            };
            let mut parts = text.split_whitespace();
            let (Some(token_id), Some(expires_at), None) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            let Ok(expires_at) = expires_at.parse::<i64>() else {
                continue;
            };
            if valid_token_id(token_id) && expires_at > now {
                refreshed.insert(token_id.to_string(), expires_at);
            }
        }
        state.revoked = refreshed;
        state.marker = Some(marker);
        state.loaded = true;
    }

    /// True when the id is present and its recorded expiry is still in the future.
    pub fn is_revoked(&self, token_id: &str, now: i64) -> bool {
        if !valid_token_id(token_id) {
            return false;
        }
        let mut state = self
            .state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Self::refresh(&mut state, &self.path, now);
        state
            .revoked
            .get(token_id)
            .is_some_and(|expires_at| *expires_at > now)
    }
}

/// Verifies the short-lived, gateway-scoped HMAC capability issued by the
/// Dashboard (`ugw1.<payload>.<signature>`).
///
/// Key derivation mirrors `ultimate_agents.dashboard.login_auth.DashboardLogin`:
/// the password is always bound into the signing key (even with a separate
/// session secret), and a second domain separation produces the gateway key.
/// Static `UC_DASHBOARD_TOKEN` automation credentials are handled separately by
/// [`AuthInterceptor`] and keep working unchanged.
#[derive(Clone)]
pub struct GatewayCapabilityVerifier {
    key: Arc<[u8; 32]>,
    subject: Arc<str>,
    max_ttl_seconds: i64,
}

impl GatewayCapabilityVerifier {
    /// Derive the verifier from the same credentials the Dashboard uses.
    pub fn from_credentials(
        username: &str,
        password: &str,
        signing_secret: Option<&str>,
        max_ttl_seconds: i64,
    ) -> Option<Self> {
        let username = username.trim();
        let password = password.trim();
        if username.is_empty() || password.is_empty() {
            return None;
        }
        let material = signing_secret
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(password);
        let mut password_input =
            Vec::with_capacity(SESSION_PASSWORD_CONTEXT.len() + password.len());
        password_input.extend_from_slice(SESSION_PASSWORD_CONTEXT);
        password_input.extend_from_slice(password.as_bytes());
        let fingerprint = hmac_sha256(material.as_bytes(), &password_input);
        let mut session_input = Vec::with_capacity(SESSION_CONTEXT.len() + 1 + fingerprint.len());
        session_input.extend_from_slice(SESSION_CONTEXT);
        session_input.push(0);
        session_input.extend_from_slice(&fingerprint);
        let session_key = hmac_sha256(material.as_bytes(), &session_input);
        let gateway_key = hmac_sha256(&session_key, GATEWAY_SIGNING_CONTEXT);
        Some(Self {
            key: Arc::new(gateway_key),
            subject: Arc::from(username),
            max_ttl_seconds: max_ttl_seconds.clamp(
                MIN_GATEWAY_TOKEN_MAX_TTL_SECONDS,
                DEFAULT_GATEWAY_TOKEN_MAX_TTL_SECONDS,
            ),
        })
    }

    /// Build from the same environment variables as the Dashboard API.
    pub fn from_env() -> Option<Self> {
        let dashboard_password = std::env::var("DASHBOARD_PASSWORD").unwrap_or_default();
        let fallback_token = std::env::var("UC_DASHBOARD_TOKEN").unwrap_or_default();
        let password = if dashboard_password.is_empty() {
            fallback_token
        } else {
            dashboard_password
        };
        let password = password.trim();
        if password.is_empty() {
            return None;
        }
        let raw_username = if let Ok(value) = std::env::var("DASHBOARD_USERNAME") {
            if value.is_empty() {
                std::env::var("UC_DASHBOARD_USERNAME").unwrap_or_default()
            } else {
                value
            }
        } else {
            std::env::var("UC_DASHBOARD_USERNAME").unwrap_or_default()
        };
        let username = if raw_username.trim().is_empty() {
            "admin".to_string()
        } else {
            raw_username
        };
        let signing_secret = std::env::var("DASHBOARD_SESSION_SECRET").ok();
        let max_ttl_seconds = std::env::var("DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS")
            .ok()
            .and_then(|raw| raw.trim().parse::<i64>().ok())
            .map(|value| {
                value.clamp(
                    MIN_GATEWAY_TOKEN_MAX_TTL_SECONDS,
                    DEFAULT_GATEWAY_TOKEN_MAX_TTL_SECONDS,
                )
            })
            .unwrap_or(DEFAULT_GATEWAY_TOKEN_MAX_TTL_SECONDS);
        Self::from_credentials(
            &username,
            password,
            signing_secret.as_deref(),
            max_ttl_seconds,
        )
    }

    /// Verify at the current wall clock.
    pub fn verify(&self, token: &str) -> bool {
        self.verify_inner(token, unix_now()).is_some()
    }

    /// Verify and return the revocation id (`None` only for pre-jti tokens).
    fn verify_revocable(&self, token: &str) -> Option<VerifiedGatewayCapability> {
        self.verify_inner(token, unix_now())
    }

    /// Deterministic verification seam for tests.
    pub fn verify_at(&self, token: &str, now_secs: i64) -> bool {
        self.verify_inner(token, now_secs).is_some()
    }

    fn verify_inner(&self, token: &str, now_secs: i64) -> Option<VerifiedGatewayCapability> {
        if token.is_empty() || token.len() > 4096 {
            return None;
        }
        let mut parts = token.split('.');
        let prefix = parts.next()?;
        let encoded = parts.next()?;
        let signature_b64 = parts.next()?;
        if prefix != GATEWAY_TOKEN_PREFIX || parts.next().is_some() {
            return None;
        }
        let signature = URL_SAFE_NO_PAD.decode(signature_b64).ok()?;
        let signing_input = format!("{GATEWAY_TOKEN_PREFIX}.{encoded}");
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.key[..]).ok()?;
        mac.update(signing_input.as_bytes());
        mac.verify_slice(&signature).ok()?;

        let payload = URL_SAFE_NO_PAD.decode(encoded).ok()?;
        let value: Value = serde_json::from_slice(&payload).ok()?;
        let object = value.as_object()?;
        if object.get("v").and_then(Value::as_i64) != Some(1) {
            return None;
        }
        if object.get("aud").and_then(Value::as_str) != Some(GATEWAY_AUDIENCE) {
            return None;
        }
        if object.get("sub").and_then(Value::as_str) != Some(self.subject.as_ref()) {
            return None;
        }
        let issued_at = object.get("iat").and_then(Value::as_i64)?;
        let expires_at = object.get("exp").and_then(Value::as_i64)?;
        if expires_at <= now_secs || issued_at > now_secs.saturating_add(60) {
            return None;
        }
        if expires_at <= issued_at || expires_at - issued_at > self.max_ttl_seconds {
            return None;
        }
        let jti = match object.get("jti") {
            None => None,
            Some(Value::String(value)) if valid_token_id(value) => Some(value.clone()),
            Some(_) => return None,
        };
        let session_id = match object.get("sid") {
            None => None,
            Some(Value::String(value)) if valid_token_id(value) => Some(value.clone()),
            Some(_) => return None,
        };
        Some(VerifiedGatewayCapability { jti, session_id })
    }
}

/// An auth interceptor validating `Authorization: Bearer <token>` against a
/// shared secret.
///
/// Clone-cheap (inner is `Arc<str>`), so a single instance can be cloned per
/// service when wiring up `with_interceptor`. When `expected` is empty, every
/// request is allowed (no gate — backwards compat).
#[derive(Clone)]
pub struct AuthInterceptor {
    /// The shared bearer token. Empty = no auth gate (allow all).
    expected: Arc<str>,
    capabilities: Option<Arc<GatewayCapabilityVerifier>>,
    revocations: Option<Arc<RevocationList>>,
}

impl AuthInterceptor {
    /// Create a new interceptor expecting the given bearer token.
    ///
    /// An empty `expected` disables the gate (all requests pass).
    pub fn new(expected: Arc<str>) -> Self {
        Self {
            expected,
            capabilities: None,
            revocations: None,
        }
    }

    /// Also accept short-lived Gateway capabilities signed by the Dashboard.
    pub fn with_capabilities(mut self, verifier: GatewayCapabilityVerifier) -> Self {
        self.capabilities = Some(Arc::new(verifier));
        self
    }

    /// Reject signed capabilities whose `jti` appears in the shared deny-list.
    pub fn with_revocations(mut self, revocations: Arc<RevocationList>) -> Self {
        self.revocations = Some(revocations);
        self
    }

    /// Returns `true` when auth is disabled (no token configured).
    pub fn is_disabled(&self) -> bool {
        self.expected.is_empty() && self.capabilities.is_none()
    }
}

impl Interceptor for AuthInterceptor {
    fn call(&mut self, request: Request<()>) -> Result<Request<()>, Status> {
        // No token or capability verifier configured → open access.
        if self.is_disabled() {
            return Ok(request);
        }

        let header = request
            .metadata()
            .get("authorization")
            .and_then(|v| v.to_str().ok());

        let provided = match header {
            Some(h) => h,
            None => {
                return Err(Status::unauthenticated(
                    "missing Authorization header (expected Bearer token)",
                ));
            }
        };

        let static_ok =
            !self.expected.is_empty() && constant_time_eq_bearer(provided, &self.expected);
        let capability_jti = if static_ok {
            None
        } else {
            provided
                .strip_prefix(BEARER_PREFIX)
                .zip(self.capabilities.as_ref())
                .and_then(|(token, verifier)| verifier.verify_revocable(token))
        };
        let capability_ok = match capability_jti {
            Some(claims) => match self.revocations.as_deref() {
                Some(revocations) => {
                    let now = unix_now();
                    !claims
                        .jti
                        .iter()
                        .chain(claims.session_id.iter())
                        .any(|token_id| revocations.is_revoked(token_id, now))
                }
                None => true,
            },
            None => false,
        };
        if static_ok || capability_ok {
            Ok(request)
        } else {
            Err(Status::unauthenticated("invalid bearer token"))
        }
    }
}

/// Constant-time comparison of a `Bearer <provided>` header against the
/// expected token.
///
/// Compares the full `Bearer <token>` form so a missing/extra scheme prefix
/// also fails. We do not short-circuit on the first mismatched byte — we
/// accumulate a difference flag across the entire comparison and check length
/// equality separately, so timing does not leak how much of the token matched.
fn constant_time_eq_bearer(provided_header: &str, expected_token: &str) -> bool {
    // Build the expected full header value: "Bearer <token>".
    // We compare byte-by-byte without early return.
    let expected_header: String = format!("{BEARER_PREFIX}{expected_token}");

    let p = provided_header.as_bytes();
    let e = expected_header.as_bytes();

    if p.len() != e.len() {
        return false;
    }

    let mut diff: u8 = 0;
    for (pb, eb) in p.iter().zip(e.iter()) {
        diff |= pb ^ eb;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::metadata::MetadataValue;

    fn make_request(auth_header: Option<&str>) -> Request<()> {
        let mut req = Request::new(());
        if let Some(val) = auth_header {
            req.metadata_mut()
                .insert("authorization", MetadataValue::try_from(val).unwrap());
        }
        req
    }

    #[test]
    fn token_configured_correct_bearer_passes() {
        let mut interceptor = AuthInterceptor::new(Arc::from("s3cret"));
        let req = make_request(Some("Bearer s3cret"));
        assert!(interceptor.call(req).is_ok());
    }

    #[test]
    fn token_configured_wrong_bearer_rejected() {
        let mut interceptor = AuthInterceptor::new(Arc::from("s3cret"));
        let req = make_request(Some("Bearer wrong"));
        let err = interceptor.call(req).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
    }

    #[test]
    fn token_configured_missing_header_rejected() {
        let mut interceptor = AuthInterceptor::new(Arc::from("s3cret"));
        let req = make_request(None);
        let err = interceptor.call(req).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
    }

    #[test]
    fn token_configured_missing_bearer_scheme_rejected() {
        let mut interceptor = AuthInterceptor::new(Arc::from("s3cret"));
        // Header present but no "Bearer " prefix.
        let req = make_request(Some("s3cret"));
        let err = interceptor.call(req).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
    }

    #[test]
    fn empty_token_allows_all() {
        let mut interceptor = AuthInterceptor::new(Arc::from(""));
        // No header.
        assert!(interceptor.call(make_request(None)).is_ok());
        // Wrong header still passes (gate disabled).
        assert!(interceptor
            .call(make_request(Some("Bearer anything")))
            .is_ok());
    }

    #[test]
    fn empty_token_is_disabled() {
        let interceptor = AuthInterceptor::new(Arc::from(""));
        assert!(interceptor.is_disabled());
    }

    #[test]
    fn nonempty_token_is_enabled() {
        let interceptor = AuthInterceptor::new(Arc::from("tok"));
        assert!(!interceptor.is_disabled());
    }

    #[test]
    fn constant_time_eq_matches_full_bearer_form() {
        assert!(constant_time_eq_bearer("Bearer abc", "abc"));
        assert!(!constant_time_eq_bearer("Bearer abc", "abd"));
        assert!(!constant_time_eq_bearer("Bearer abc", "abc "));
        assert!(!constant_time_eq_bearer("abc", "abc"));
        assert!(!constant_time_eq_bearer("Bearer  abc", "abc"));
    }

    // Generated by Python's DashboardLogin(username="alice", password="pw",
    // signing_secret="fixed-secret", gateway_capability_ttl_seconds=120)
    // at now=10_000. This pins cross-language key derivation + wire format.
    const PYTHON_CAPABILITY: &str = "ugw1.eyJ2IjoxLCJhdWQiOiJnYXRld2F5Iiwic3ViIjoiYWxpY2UiLCJpYXQiOjEwMDAwLCJleHAiOjEwMTIwfQ._yZ9qp8mulCWACAooJ87ek4CvpFrX7Om9RO3YMgtjzA";

    fn verifier() -> GatewayCapabilityVerifier {
        GatewayCapabilityVerifier::from_credentials("alice", "pw", Some("fixed-secret"), 900)
            .expect("valid credentials")
    }

    fn live_capability_for(
        verifier: &GatewayCapabilityVerifier,
        jti: Option<&str>,
        session_id: Option<&str>,
    ) -> String {
        let now = unix_now();
        let jti_field = jti
            .map(|value| format!(r#","jti":"{value}""#))
            .unwrap_or_default();
        let sid_field = session_id
            .map(|value| format!(r#","sid":"{value}""#))
            .unwrap_or_default();
        let payload = format!(
            r#"{{"v":1,"aud":"gateway","sub":"alice","iat":{now},"exp":{}{jti_field}{sid_field}}}"#,
            now + 120
        );
        let encoded = URL_SAFE_NO_PAD.encode(payload.as_bytes());
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&verifier.key[..]).unwrap();
        mac.update(format!("ugw1.{encoded}").as_bytes());
        let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        format!("ugw1.{encoded}.{signature}")
    }

    #[test]
    fn accepts_python_issued_gateway_capability() {
        let verifier = verifier();
        assert!(verifier.verify_at(PYTHON_CAPABILITY, 10_001));
        assert!(verifier.verify_at(PYTHON_CAPABILITY, 10_119));
    }

    #[test]
    fn gateway_capability_rejects_expiry_future_iat_tamper_and_wrong_identity() {
        let verifier = verifier();
        assert!(!verifier.verify_at(PYTHON_CAPABILITY, 10_120), "expired");
        assert!(
            !verifier.verify_at(PYTHON_CAPABILITY, 9_930),
            "issued in the future"
        );

        let mut tampered = PYTHON_CAPABILITY.to_string();
        let last = tampered.pop().unwrap();
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert!(
            !verifier.verify_at(&tampered, 10_001),
            "signature must bind payload"
        );

        assert!(
            !GatewayCapabilityVerifier::from_credentials("bob", "pw", Some("fixed-secret"), 900)
                .unwrap()
                .verify_at(PYTHON_CAPABILITY, 10_001),
            "subject is pinned"
        );
        assert!(
            !GatewayCapabilityVerifier::from_credentials(
                "alice",
                "rotated-pw",
                Some("fixed-secret"),
                900
            )
            .unwrap()
            .verify_at(PYTHON_CAPABILITY, 10_001),
            "password rotation invalidates capabilities even with a fixed signing secret"
        );
        assert!(!verifier.verify_at("ucs1.abc.def", 10_001));
        assert!(GatewayCapabilityVerifier::from_credentials("alice", "", None, 900).is_none());
    }

    #[test]
    fn interceptor_accepts_either_static_service_token_or_gateway_capability() {
        let verifier =
            GatewayCapabilityVerifier::from_credentials("alice", "pw", Some("fixed-secret"), 900)
                .unwrap();
        let jti = "a".repeat(32);
        let live_capability = live_capability_for(&verifier, Some(&jti), None);
        let mut interceptor = AuthInterceptor::new(Arc::from("static-service-token"))
            .with_capabilities(verifier.clone());
        assert!(interceptor
            .call(make_request(Some("Bearer static-service-token")))
            .is_ok());
        assert!(interceptor
            .call(make_request(Some(&format!("Bearer {live_capability}"))))
            .is_ok());
        assert!(interceptor
            .call(make_request(Some("Bearer wrong")))
            .is_err());
        assert!(interceptor.call(make_request(None)).is_err());

        let capability_only = AuthInterceptor::new(Arc::from("")).with_capabilities(verifier);
        assert!(!capability_only.is_disabled());
        assert!(AuthInterceptor::new(Arc::from("")).is_disabled());
    }

    #[test]
    fn revocation_list_blocks_matching_jti_without_affecting_static_or_other_sessions() {
        let verifier =
            GatewayCapabilityVerifier::from_credentials("alice", "pw", Some("fixed-secret"), 900)
                .unwrap();
        let first_jti = "a".repeat(32);
        let second_jti = "b".repeat(32);
        let first = live_capability_for(&verifier, Some(&first_jti), None);
        let second = live_capability_for(&verifier, Some(&second_jti), None);
        assert!(
            verifier
                .verify_revocable(&first)
                .and_then(|claims| claims.jti)
                .as_deref()
                == Some(first_jti.as_str()),
            "parser exposes jti for deny-list lookup"
        );

        let directory =
            std::env::temp_dir().join(format!("uc-auth-revocation-{}", std::process::id()));
        let path = directory.join(REVOCATION_FILE_NAME);
        let list = Arc::new(RevocationList::new(path.clone()));
        let mut interceptor = AuthInterceptor::new(Arc::from("static-service-token"))
            .with_capabilities(verifier.clone())
            .with_revocations(list.clone());
        assert!(interceptor
            .call(make_request(Some(&format!("Bearer {first}"))))
            .is_ok());
        assert!(interceptor
            .call(make_request(Some(&format!("Bearer {second}"))))
            .is_ok());

        let now = unix_now();
        fs::write(
            &path,
            format!("not-valid-line\n{first_jti} {}\n", now + 120),
        )
        .unwrap();
        assert!(
            interceptor
                .call(make_request(Some(&format!("Bearer {first}"))))
                .is_err(),
            "revoked session is rejected on the next RPC"
        );
        assert!(
            interceptor
                .call(make_request(Some(&format!("Bearer {second}"))))
                .is_ok(),
            "another live session is unaffected"
        );
        assert!(
            interceptor
                .call(make_request(Some("Bearer static-service-token")))
                .is_ok(),
            "static automation credentials are not part of browser logout"
        );
        assert!(list.is_revoked(&first_jti, now + 1));
        assert!(
            !list.is_revoked(&first_jti, now + 121),
            "entries expire naturally"
        );

        // Logout revokes the session id shared by every capability refreshed
        // under that login, so older capabilities cannot outlive the session.
        let session_id = "c".repeat(32);
        let older = live_capability_for(&verifier, Some(&"d".repeat(32)), Some(&session_id));
        let newer = live_capability_for(&verifier, Some(&"e".repeat(32)), Some(&session_id));
        fs::write(&path, format!("{session_id} {}\n", unix_now() + 120)).unwrap();
        for capability in [&older, &newer] {
            assert!(
                interceptor
                    .call(make_request(Some(&format!("Bearer {capability}"))))
                    .is_err(),
                "session-id revocation covers refreshed capabilities"
            );
        }
        let _ = fs::remove_dir_all(directory);
    }
}
