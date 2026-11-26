use std::{
    collections::HashMap,
    io::Cursor,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{ConnectInfo, Path as RequestPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use image::{ImageFormat, Luma};
use qrcode::{QrCode, render::svg};
use rusqlite::{OptionalExtension, Row};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use url::{Host, Url, form_urlencoded};
use uuid::Uuid;

use crate::{
    App, admin, albums::db_action, direct_loopback, ingest::Failure, pipeline::iso_now,
    request_token,
};

const SESSION_TTL: Duration = Duration::from_secs(600);
const CLAIM_TTL: Duration = Duration::from_secs(120);
const REDELIVERY_TTL: Duration = Duration::from_secs(60);
const WINDOW: Duration = Duration::from_secs(60);

pub type Pairing = Mutex<PairingState>;

#[derive(Default)]
pub struct PairingState {
    sessions: HashMap<String, Session>,
    claims: HashMap<String, Claim>,
    claim_hits: HashMap<String, Vec<Instant>>,
    poll_hits: HashMap<String, Vec<Instant>>,
}

struct Session {
    expires: Instant,
    count: u8,
    used: bool,
}

struct Claim {
    secret: String,
    device: String,
    platform: String,
    code: String,
    created: DateTime<Utc>,
    expires: Instant,
    status: &'static str,
    delivery: Option<(Instant, Value)>,
}

impl PairingState {
    fn prune(&mut self, now: Instant) {
        self.sessions
            .retain(|_, session| now <= session.expires + WINDOW);
        self.claims.retain(|_, claim| {
            if now > claim.expires && claim.status == "pending" {
                claim.status = "expired";
            }
            if claim
                .delivery
                .as_ref()
                .is_some_and(|(expiry, _)| now > *expiry)
            {
                claim.delivery = None;
            }
            now <= claim.expires + Duration::from_secs(300)
        });
    }
}

fn limited(
    hits: &mut HashMap<String, Vec<Instant>>,
    ip: String,
    limit: usize,
    now: Instant,
) -> bool {
    hits.retain(|_, times| {
        times
            .last()
            .is_some_and(|last| now.duration_since(*last) < WINDOW)
    });
    let times = hits.entry(ip).or_default();
    times.retain(|hit| now.duration_since(*hit) < WINDOW);
    if times.len() >= limit {
        return true;
    }
    times.push(now);
    false
}

fn peer_ip(peer: SocketAddr, headers: &HeaderMap) -> String {
    headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|value| value.to_str().ok())
        .and_then(|forwarded| {
            forwarded
                .rsplit(',')
                .map(str::trim)
                .find(|part| !part.is_empty())
        })
        .map_or_else(|| peer.ip().to_string(), str::to_owned)
}

fn random_hex<const N: usize>() -> Result<String, Failure> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| Failure::Internal)?;
    Ok(hex::encode(bytes))
}

fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn verification_code(secret: &str, nonce: &str) -> Result<String, Failure> {
    let key = hex::decode(secret).map_err(|_| Failure::Internal)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).map_err(|_| Failure::Internal)?;
    mac.update(nonce.as_bytes());
    let digest = mac.finalize().into_bytes();
    let prefix = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    Ok(format!("{:06}", prefix % 1_000_000))
}

fn private_ipv4(address: Ipv4Addr) -> bool {
    let [a, b, ..] = address.octets();
    matches!(
        (a, b),
        (0 | 10 | 127, _) | (100, 64..=127) | (169, 254) | (172, 16..=31) | (192, 168)
    )
}

fn requires_pin(raw: &str) -> Result<bool, Failure> {
    let invalid = Failure::Public(
        StatusCode::BAD_REQUEST,
        "Informe uma URL HTTPS do servidor, sem credenciais, parâmetros ou fragmento.",
    );
    let url =
        Url::parse(raw).map_err(|_| Failure::Public(StatusCode::BAD_REQUEST, "Invalid URL"))?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|value| !value.is_empty())
        || url.fragment().is_some_and(|value| !value.is_empty())
    {
        return Err(invalid);
    }
    match url.host().ok_or(invalid)? {
        Host::Domain(host) => {
            let host = host.trim_end_matches('.');
            Ok(host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local"))
        }
        Host::Ipv4(ip) => Ok(private_ipv4(ip)),
        Host::Ipv6(ip) => Ok(ip.to_ipv4_mapped().map_or_else(
            || {
                ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
            },
            private_ipv4,
        )),
    }
}

fn uri(name: &str, secret: &str, urls: &[String], fp: Option<&str>) -> Result<String, Failure> {
    if urls.is_empty() {
        return Err(Failure::Public(
            StatusCode::BAD_REQUEST,
            "Configure pelo menos uma URL HTTPS para o pareamento.",
        ));
    }
    if fp.is_some_and(|value| !valid_hex(value, 64)) {
        return Err(Failure::Public(
            StatusCode::BAD_REQUEST,
            "O fingerprint TLS precisa ter 64 caracteres hexadecimais.",
        ));
    }
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    serializer
        .append_pair("v", "2")
        .append_pair("name", name)
        .append_pair("pair", secret);
    let mut pinned = false;
    for url in urls {
        pinned |= requires_pin(url)?;
        serializer.append_pair("url", url);
    }
    if pinned && fp.is_none() {
        return Err(Failure::Public(
            StatusCode::BAD_REQUEST,
            "O endereço LAN/IP privado exige o fingerprint TLS (fp).",
        ));
    }
    if let Some(value) = fp {
        serializer.append_pair("fp", value);
    }
    Ok(format!("fototeca://pair?{}", serializer.finish()))
}

fn qr(uri: &str) -> Result<(String, String), Failure> {
    let code = QrCode::new(uri).map_err(|_| {
        Failure::Public(
            StatusCode::BAD_REQUEST,
            "The amount of data is too big to be stored in a QR Code",
        )
    })?;
    let svg = code.render::<svg::Color>().min_dimensions(256, 256).build();
    let png = code.render::<Luma<u8>>().min_dimensions(256, 256).build();
    let mut encoded = Cursor::new(Vec::new());
    png.write_to(&mut encoded, ImageFormat::Png)
        .map_err(|_| Failure::Internal)?;
    Ok((
        svg,
        format!(
            "data:image/png;base64,{}",
            STANDARD.encode(encoded.into_inner())
        ),
    ))
}

fn timestamp(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub async fn create_session(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    crate::albums::json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            let urls = if let Some(urls) = body.as_ref().and_then(|body| body.get("urls")) {
                serde_json::from_value::<Vec<String>>(urls.clone()).map_err(|_| {
                    Failure::Public(StatusCode::BAD_REQUEST, "Informe uma lista de URLs HTTPS.")
                })?
            } else {
                app.public_urls.clone()
            };
            let secret = random_hex::<16>()?;
            let uri = uri(&app.server_name, &secret, &urls, app.lan_fp.as_deref())?;
            let (svg, png) = {
                let uri = uri.clone();
                tokio::task::spawn_blocking(move || qr(&uri))
                    .await
                    .map_err(|_| Failure::Internal)??
            };
            let now = Instant::now();
            let mut state = app.pairing.lock().await;
            state.prune(now);
            state.sessions.insert(
                secret.clone(),
                Session {
                    expires: now + SESSION_TTL,
                    count: 0,
                    used: false,
                },
            );
            let mut reply = json!({"secret":secret,"uri":uri,"qrSvg":svg,"qrDataUrl":png,
            "expiresAt":timestamp(Utc::now() + SESSION_TTL),"urls":urls});
            if let Some(fp) = &app.lan_fp {
                reply["fp"] = json!(fp);
            }
            Ok(reply)
        }
        .await,
    )
}

pub async fn claim(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let result = async {
        let mut state = app.pairing.lock().await;
        let now = Instant::now();
        state.prune(now);
        if limited(&mut state.claim_hits, peer_ip(peer, &headers), 10, now) {
            return Err(Failure::Public(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
            ));
        }
        let invalid = || Failure::Public(StatusCode::BAD_REQUEST, "invalid_claim_payload");
        let body = body.ok_or_else(invalid)?;
        let input = |key| {
            body.get(key)
                .filter(|v| !v.is_null())
                .map_or(Some(""), Value::as_str)
                .ok_or_else(invalid)
        };
        let secret = input("secret")?.trim().to_ascii_lowercase();
        let nonce = input("nonce")?.trim();
        let device = input("device")?.trim().chars().take(80).collect::<String>();
        let platform = input("platform")?
            .trim()
            .chars()
            .take(32)
            .collect::<String>();
        if !valid_hex(&secret, 32) || !valid_hex(nonce, 16) || device.is_empty() {
            return Err(invalid());
        }
        let session = state.sessions.get_mut(&secret).ok_or(Failure::Public(
            StatusCode::NOT_FOUND,
            "unknown_or_expired_secret",
        ))?;
        if session.used {
            return Err(Failure::Public(StatusCode::GONE, "secret_used"));
        }
        if now > session.expires {
            state.sessions.remove(&secret);
            return Err(Failure::Public(StatusCode::GONE, "secret_expired"));
        }
        if session.count == 5 {
            return Err(Failure::Public(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_claims",
            ));
        }
        session.count += 1;
        let id = random_hex::<16>()?;
        let code = verification_code(&secret, nonce)?;
        state.claims.insert(
            id.clone(),
            Claim {
                secret,
                device,
                platform: if platform.is_empty() {
                    "unknown".to_owned()
                } else {
                    platform
                },
                code: code.clone(),
                created: Utc::now(),
                expires: now + CLAIM_TTL,
                status: "pending",
                delivery: None,
            },
        );
        Ok(json!({"requestId":id,"code":code,"expiresInSec":CLAIM_TTL.as_secs()}))
    }
    .await;
    match result {
        Ok(body) => (StatusCode::ACCEPTED, Json(body)).into_response(),
        Err(error) => error.response(),
    }
}

fn authorized_claim<'a>(
    state: &'a PairingState,
    id: &str,
    headers: &HeaderMap,
) -> Result<&'a Claim, Failure> {
    let claim = state
        .claims
        .get(id)
        .ok_or(Failure::Public(StatusCode::NOT_FOUND, "claim_not_found"))?;
    let provided = headers
        .get("x-pair-secret")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !bool::from(provided.as_bytes().ct_eq(claim.secret.as_bytes())) {
        return Err(Failure::Public(
            StatusCode::UNAUTHORIZED,
            "invalid_pair_secret",
        ));
    }
    Ok(claim)
}

pub async fn poll(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    crate::albums::json_response(
        async {
            let mut state = app.pairing.lock().await;
            let now = Instant::now();
            state.prune(now);
            if limited(&mut state.poll_hits, peer_ip(peer, &headers), 90, now) {
                return Err(Failure::Public(
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limited",
                ));
            }
            let claim = authorized_claim(&state, &id, &headers)?;
            if claim.status == "approved" {
                return Ok(claim
                    .delivery
                    .as_ref()
                    .map_or_else(|| json!({"status":"expired"}), |(_, value)| value.clone()));
            }
            Ok(json!({"status":claim.status}))
        }
        .await,
    )
}

pub async fn ack(
    State(app): State<Arc<App>>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    crate::albums::json_response(
        async {
            let mut state = app.pairing.lock().await;
            authorized_claim(&state, &id, &headers)?;
            state.claims.remove(&id);
            Ok(json!({"ok":true}))
        }
        .await,
    )
}

pub async fn pending(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    crate::albums::json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            let mut state = app.pairing.lock().await;
            state.prune(Instant::now());
            let mut visible = state
                .claims
                .iter()
                .filter(|(_, claim)| claim.status == "pending")
                .collect::<Vec<_>>();
            visible.sort_by_key(|(_, claim)| claim.created);
            let pending = visible.into_iter().map(|(id, claim)| json!({
            "requestId":id,"device":claim.device,"platform":claim.platform,
            "code":claim.code,"formattedCode":format!("{} {}",&claim.code[..3],&claim.code[3..]),
            "expiresAt":timestamp(claim.created + CLAIM_TTL),"createdAt":timestamp(claim.created),
        })).collect::<Vec<_>>();
            Ok(json!({"pending":pending}))
        }
        .await,
    )
}

pub async fn deny(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    crate::albums::json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            let mut state = app.pairing.lock().await;
            let claim = state
                .claims
                .get_mut(&id)
                .ok_or(Failure::Public(StatusCode::NOT_FOUND, "claim_not_found"))?;
            claim.status = "denied";
            claim.delivery = None;
            Ok(json!({"ok":true}))
        }
        .await,
    )
}

fn public_user(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"username":row.get::<_,String>(1)?,
        "displayName":row.get::<_,String>(2)?,"role":row.get::<_,String>(3)?}),
    )
}

pub async fn approve(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    crate::albums::json_response(async {
        admin::require_owner(&app, peer, &headers).await?;
        let mut state = app.pairing.lock().await;
        state.prune(Instant::now());
        let claim = state.claims.get(&id).ok_or(Failure::Public(StatusCode::NOT_FOUND, "claim_not_found"))?;
        if claim.status != "pending" {
            let cause = match claim.status {
                "approved" => "claim_is_approved", "denied" => "claim_is_denied", _ => "claim_is_expired",
            };
            return Err(Failure::Public(StatusCode::CONFLICT, cause));
        }
        let secret = claim.secret.clone();
        if state.sessions.get(&secret).is_none_or(|session| session.used) {
            return Err(Failure::Public(StatusCode::CONFLICT, "secret_used"));
        }
        let body = body.map_or(Value::Null, |Json(body)| body);
        let device = claim.device.clone();
        let platform = claim.platform.clone();
        let root = app.root.clone();
        let token = random_hex::<32>()?;
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        let (user, device_id) = db_action(&app, move |db| {
            let tx = db.transaction()?;
            let mut new_user = None;
            let user = if let Some(user_id) = body["userId"].as_str().filter(|value| !value.is_empty()) {
                tx.query_row("SELECT id,username,display_name,role FROM users WHERE id=?1", [user_id], public_user)
                    .optional()?.ok_or(Failure::Public(StatusCode::NOT_FOUND, "user_not_found"))?
            } else if body["role"] == "friend" {
                let display = body["friendName"].as_str().map(str::trim).filter(|value| !value.is_empty()).unwrap_or(&device);
                let username = display.split_whitespace().collect::<Vec<_>>().join("-");
                let mut user = admin::insert_user(&tx, &username, display, "friend")?;
                new_user = user["id"].as_str().map(str::to_owned);
                if let Value::Object(user) = &mut user { user.remove("createdAt"); }
                user
            } else {
                tx.query_row("SELECT id,username,display_name,role FROM users WHERE role='owner' ORDER BY created_at ASC LIMIT 1",[], public_user)?
            };
            let device_id = Uuid::new_v4().to_string();
            tx.execute("INSERT INTO devices (id,user_id,name,platform,role,token_hash,created_at,last_seen_at)
                VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
                (&device_id, user["id"].as_str(), device, platform, user["role"].as_str(), hash, iso_now()))?;
            tx.commit()?;
            if let Err(error) = admin::export_devices(db, &root) {
                let revert = db.transaction()?;
                revert.execute("DELETE FROM devices WHERE id=?1", [&device_id])?;
                if let Some(user_id) = new_user {
                    revert.execute("DELETE FROM users WHERE id=?1", [user_id])?;
                }
                revert.commit()?;
                return Err(error);
            }
            Ok((user, device_id))
        }).await?;
        if let Some(session) = state.sessions.get_mut(&secret) { session.used = true; }
        for (claim_id, claim) in &mut state.claims {
            if claim_id == &id {
                claim.status = "approved";
                claim.delivery = Some((Instant::now() + REDELIVERY_TTL, json!({"status":"approved",
                    "token":token,"deviceId":device_id,"role":user["role"],"user":user})));
            } else if claim.secret == secret && claim.status == "pending" {
                claim.status = "denied";
            }
        }
        Ok(json!({"ok":true,"deviceId":device_id,"role":user["role"],"user":user}))
    }.await)
}

pub const CAPABILITIES: [&str; 8] = [
    "sync",
    "resumable-upload",
    "free-space-verify",
    "streaming-preview",
    "video-hls",
    "google-photos-redundancy",
    "friend-sharing",
    "expiring-share-links",
];

pub async fn identity(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    crate::albums::json_response(async {
        let token = request_token(&headers, None);
        let local = direct_loopback(peer, &headers);
        let name = app.server_name.clone();
        db_action(&app, move |db| {
            let (id, user, role) = if let Some(token) = token {
                let hash = hex::encode(Sha256::digest(token.as_bytes()));
                let (id, role, user) = db.query_row(
                    "SELECT u.id,u.username,u.display_name,u.role,d.id,d.role FROM devices d
                     JOIN users u ON u.id=d.user_id WHERE d.token_hash=?1 AND d.revoked_at IS NULL",
                    [hash], |row| Ok((row.get::<_,String>(4)?, row.get::<_,String>(5)?, public_user(row)?))
                ).optional()?.ok_or(Failure::Public(StatusCode::UNAUTHORIZED,"unauthorized"))?;
                db.execute("UPDATE devices SET last_seen_at=?1 WHERE id=?2",(iso_now(),&id))?;
                (Some(id), user, role)
            } else if local {
                let owner = db.query_row("SELECT id,username,display_name,role FROM users WHERE role='owner'
                    ORDER BY created_at ASC LIMIT 1",[],public_user)?;
                (None, owner, "owner".to_owned())
            } else {
                return Err(Failure::Public(StatusCode::UNAUTHORIZED,"unauthorized"));
            };
            Ok(json!({"name":name,"app":"fototeca","version":"0.1.0","deviceId":id,"role":role,
                "viaLoopbackAdmin":id.is_none(),"user":user,"capabilities":CAPABILITIES}))
        }).await
    }.await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suite_vector_and_local_tls_policy() {
        assert_eq!(
            verification_code("00112233445566778899aabbccddeeff", "0123456789abcdef").unwrap(),
            "625877"
        );
        for route in [
            "https://100.64.0.1",
            "https://[::ffff:192.168.0.1]",
            "https://[fe80::8]",
            "https://lab.local",
        ] {
            assert!(requires_pin(route).unwrap(), "{route}");
        }
        assert!(!requires_pin("https://lab.mesh.example.com").unwrap());
        assert!(requires_pin("https://user@lab.mesh.example.com").is_err());
    }
}
