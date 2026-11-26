mod admin;
mod albums;
mod assets;
mod collections;
mod demo;
mod ingest;
mod media;
mod mutations;
mod pairing;
mod pipeline;
mod redundancy;
mod schema;
mod shares;
mod storage;
mod web;

use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};

use assets::{AssetAccess, Database, MediaAsset};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path as RequestPath, RawQuery, State},
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header, uri::Authority},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use serde_json::json;
use tokio::{fs, net::TcpListener, signal};

struct App {
    root: PathBuf,
    database: Arc<Database>,
    started: Instant,
    uploads: ingest::Uploads,
    public_urls: Vec<String>,
    server_name: String,
    lan_fp: Option<String>,
    pairing: pairing::Pairing,
    web_dist: Option<PathBuf>,
    redundancy: redundancy::Worker,
}

#[derive(Clone, Copy)]
enum Derivative {
    Thumb,
    Preview,
    Stream,
    Original,
}

fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .route("/v1/admin/redundancy/status", get(redundancy::status))
        .route("/v1/admin/redundancy/config", patch(redundancy::patch))
        .route("/v1/admin/redundancy/run", post(redundancy::run))
        .route(
            "/v1/admin/redundancy/retry-failed",
            post(redundancy::retry_failed),
        )
        .route("/v1/timeline/buckets", get(collections::timeline))
        .route("/v1/places", get(collections::places))
        .route("/.well-known/suite-service.json", get(manifest))
        .route("/v1/pair", get(pairing::identity))
        .route("/v1/pair/claim", post(pairing::claim))
        .route("/v1/pair/claim/{requestId}", get(pairing::poll))
        .route("/v1/pair/claim/{requestId}/ack", post(pairing::ack))
        .route("/v1/admin/pair/session", post(pairing::create_session))
        .route("/v1/admin/pair/pending", get(pairing::pending))
        .route(
            "/v1/admin/pair/pending/{requestId}/approve",
            post(pairing::approve),
        )
        .route(
            "/v1/admin/pair/pending/{requestId}/deny",
            post(pairing::deny),
        )
        .route(
            "/v1/admin/users",
            get(admin::list_users).post(admin::create_user),
        )
        .route("/v1/admin/devices", get(admin::list_devices))
        .route(
            "/v1/admin/devices/{deviceId}",
            axum::routing::delete(admin::revoke_device),
        )
        .route("/v1/shares", get(shares::list).post(shares::create))
        .route("/v1/shares/{id}", axum::routing::delete(shares::revoke))
        .route("/v1/public/shares/{token}", get(shares::detail))
        .route(
            "/v1/public/shares/{token}/assets/{id}/{variant}",
            get(shares::public_media),
        )
        .route("/v1/albums", get(albums::list).post(albums::create))
        .route(
            "/v1/albums/{id}",
            get(albums::detail).delete(albums::remove),
        )
        .route("/v1/albums/{id}/assets", post(albums::add_assets))
        .route(
            "/v1/albums/{id}/assets/{assetId}",
            axum::routing::delete(albums::remove_asset),
        )
        .route("/v1/albums/{id}/members", post(albums::add_member))
        .route(
            "/v1/albums/{id}/members/{userId}",
            axum::routing::delete(albums::remove_member),
        )
        .route("/v1/assets/upload", post(ingest::upload))
        .route("/v1/uploads/init", post(ingest::init))
        .route("/v1/uploads/{id}", patch(ingest::patch))
        .route("/v1/uploads/{id}/complete", post(ingest::complete))
        .route("/v1/assets", get(asset_list))
        .route(
            "/v1/assets/{id}",
            get(asset_metadata)
                .patch(mutations::edit_asset)
                .delete(mutations::trash_asset),
        )
        .route("/v1/sync/check-hashes", post(mutations::check_hashes))
        .route("/v1/sync/verify-free-space", post(mutations::free_space))
        .route("/v1/sync/live-photos", post(mutations::link_live_photo))
        .route("/v1/assets/{id}/original", get(original))
        .route("/v1/assets/{id}/thumb", get(thumb))
        .route("/v1/assets/{id}/preview", get(preview))
        .route("/v1/assets/{id}/stream", get(playback))
        .route("/v1/assets/{id}/hls/{segment}", get(hls))
        .fallback(web::fallback)
        .layer(web::cors())
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .with_state(app)
}

async fn manifest() -> impl IntoResponse {
    Json(json!({
        "suite":"barreto-suite","schemaVersion":1,"app":"fototeca","displayName":"Fototeca",
        "version":"0.1.0","pairing":{"version":2,"scheme":"fototeca://pair","claimPath":"/v1/pair/claim"},
        "capabilities":pairing::CAPABILITIES,"healthPath":"/healthz","license":"AGPL-3.0-or-later",
    }))
}

async fn health(State(app): State<Arc<App>>) -> impl IntoResponse {
    let uptime = (app.started.elapsed().as_millis() + 500) / 1000;
    Json(json!({"ok":true,"app":"fototeca","version":"0.1.0","uptimeSec":uptime}))
}

async fn asset_list(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let filters =
        serde_urlencoded::from_str::<HashMap<String, String>>(query.as_deref().unwrap_or_default())
            .unwrap_or_default();
    match Arc::clone(&app.database)
        .list(
            request_token(&headers, None),
            direct_loopback(peer, &headers),
            filters,
        )
        .await
    {
        Ok(AssetAccess::Found(page)) => Json(page).into_response(),
        Ok(AssetAccess::Unauthorized) => error(StatusCode::UNAUTHORIZED, "unauthorized"),
        _ => error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error"),
    }
}

async fn asset_metadata(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    match resolve_asset(&app, peer, &headers, id, None, "asset_not_found", true).await {
        Ok(asset) => Json(json!({"asset": asset.metadata})).into_response(),
        Err(response) => response,
    }
}

async fn original(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    derivative(app, peer, id, query, headers, Derivative::Original).await
}

async fn thumb(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    derivative(app, peer, id, query, headers, Derivative::Thumb).await
}

async fn preview(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    derivative(app, peer, id, query, headers, Derivative::Preview).await
}

async fn playback(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    derivative(app, peer, id, query, headers, Derivative::Stream).await
}

async fn derivative(
    app: Arc<App>,
    peer: SocketAddr,
    id: String,
    query: Option<String>,
    headers: HeaderMap,
    variant: Derivative,
) -> Response {
    let asset = match resolve_asset(
        &app,
        peer,
        &headers,
        id,
        query_token(query.as_deref()),
        "asset_not_found",
        false,
    )
    .await
    {
        Ok(asset) => asset,
        Err(response) => return response,
    };
    let (relative, mime, filename) = match variant {
        Derivative::Original => (
            Some(asset.original.as_path()),
            asset.mime.as_str(),
            Some(asset.filename.as_str()),
        ),
        Derivative::Thumb => (asset.thumb.as_deref(), "image/webp", None),
        Derivative::Preview => (asset.preview.as_deref(), "image/webp", None),
        Derivative::Stream => (asset.stream.as_deref(), "video/mp4", None),
    };
    let Some(relative) = relative else {
        return error(StatusCode::NOT_FOUND, "derivative_unavailable");
    };
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    media::stream(&app.root, relative, mime, filename, range).await
}

async fn hls(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath((id, segment)): RequestPath<(String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let token = query_token(query.as_deref());
    let lookup = resolve_asset(
        &app,
        peer,
        &headers,
        id,
        token.clone(),
        "hls_not_available",
        false,
    )
    .await;
    let asset = match lookup {
        Err(response) if response.status() == StatusCode::UNAUTHORIZED => return response,
        _ if !media::hls_segment(&segment) => {
            return error(StatusCode::BAD_REQUEST, "invalid_hls_segment");
        }
        Ok(asset) => asset,
        Err(response) => return response,
    };
    let Some(folder) = asset.hls.as_deref().and_then(Path::parent) else {
        return error(StatusCode::NOT_FOUND, "hls_not_available");
    };
    let relative = folder.join(&segment);
    if !segment.ends_with(".m3u8") {
        let range = headers
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok());
        return media::stream(&app.root, &relative, "video/mp2t", None, range).await;
    }
    let Ok(path) = media::file_path(&app.root, &relative).await else {
        return error(StatusCode::NOT_FOUND, "file_not_found");
    };
    let Ok(mut playlist) = fs::read_to_string(path).await else {
        return error(StatusCode::NOT_FOUND, "file_not_found");
    };
    if let Some(token) = token.filter(|_| !headers.contains_key(header::AUTHORIZATION)) {
        let suffix = format!("?token={}", media::url_encode(&token));
        let mut updated = String::with_capacity(playlist.len());
        for line in playlist.split_inclusive('\n') {
            let name = line.trim_end_matches(['\r', '\n']);
            updated.push_str(name);
            if media::hls_segment(name) {
                updated.push_str(&suffix);
            }
            updated.push_str(&line[name.len()..]);
        }
        playlist = updated;
    }
    (
        [
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl"),
            ),
        ],
        playlist,
    )
        .into_response()
}

async fn resolve_asset(
    app: &App,
    peer: SocketAddr,
    headers: &HeaderMap,
    id: String,
    query: Option<String>,
    missing: &'static str,
    include_metadata: bool,
) -> Result<Box<MediaAsset>, Response> {
    let token = request_token(headers, query);
    let local = direct_loopback(peer, headers);
    match Arc::clone(&app.database)
        .asset(id, token, local, include_metadata)
        .await
    {
        Ok(AssetAccess::Found(asset)) => Ok(asset),
        Ok(AssetAccess::Missing) => Err(error(StatusCode::NOT_FOUND, missing)),
        Ok(AssetAccess::Unauthorized) => Err(error(StatusCode::UNAUTHORIZED, "unauthorized")),
        Err(()) => Err(error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")),
    }
}

fn request_token(headers: &HeaderMap, query: Option<String>) -> Option<String> {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|token| token.trim().to_owned());
    bearer.or(query).filter(|value| !value.is_empty())
}

fn query_token(source: Option<&str>) -> Option<String> {
    let query = serde_urlencoded::from_str::<Vec<(String, String)>>(source?).ok()?;
    let mut tokens = query.into_iter().filter(|(key, _)| key == "token");
    let (_, token) = tokens.next()?;
    tokens.next().is_none().then_some(token)
}

fn direct_loopback(peer: SocketAddr, headers: &HeaderMap) -> bool {
    if !peer.ip().to_canonical().is_loopback()
        || headers
            .get("x-forwarded-for")
            .is_some_and(|value| !value.is_empty())
    {
        return false;
    }
    let local_host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(|host| host.parse::<Authority>().ok())
        .is_some_and(|host| is_local_host(host.host()));
    local_host
        && headers.get(header::ORIGIN).is_none_or(|value| {
            value
                .to_str()
                .ok()
                .and_then(|origin| origin.parse::<Uri>().ok())
                .is_some_and(|origin| {
                    matches!(origin.scheme_str(), Some("http" | "https"))
                        && origin.host().is_some_and(is_local_host)
                        && origin.path() == "/"
                        && origin.query().is_none()
                })
        })
}

fn is_local_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || matches!(host, "127.0.0.1" | "[::1]")
}

fn error(status: StatusCode, code: &'static str) -> Response {
    (status, Json(json!({"error":code}))).into_response()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root =
        env::var_os("FOTOTECA_DATA_DIR").map_or_else(|| PathBuf::from("./data"), PathBuf::from);
    fs::create_dir_all(&root).await?;
    let root = fs::canonicalize(root).await?;
    let database = Database::open(&root.join("fototeca.sqlite"))?;
    let arguments = env::args().skip(1).collect::<Vec<_>>();
    if let Some(command) = arguments.first() {
        if command != "owner-token" {
            return Err(
                std::io::Error::other("usage: revela-photos [owner-token [device name]]").into(),
            );
        }
        let token = admin::issue_owner_token(Arc::new(database), root, &arguments[1..])
            .await
            .map_err(|error| std::io::Error::other(format!("{error:?}")))?;
        println!("{token}");
        return Ok(());
    }
    let host = env::var("FOTOTECA_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port = env::var("FOTOTECA_PORT")
        .unwrap_or_else(|_| "4880".to_owned())
        .parse::<u16>()?;
    let app = Arc::new(App {
        root,
        database: Arc::new(database),
        started: Instant::now(),
        uploads: ingest::Uploads::new(),
        server_name: env::var("FOTOTECA_SERVER_NAME")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "Fototeca HomeLab".to_owned()),
        lan_fp: env::var("FOTOTECA_LAN_TLS_FP")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty()),
        pairing: pairing::Pairing::default(),
        web_dist: web::directory(),
        redundancy: redundancy::Worker::new()?,
        public_urls: env::var("FOTOTECA_PUBLIC_URLS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .collect(),
    });
    let devices_root = app.root.clone();
    albums::db_action(&app, move |db| admin::export_devices(db, &devices_root))
        .await
        .map_err(|error| std::io::Error::other(format!("{error:?}")))?;
    ingest::clear_expired(&app).await?;
    if schema::flag("FOTOTECA_DEMO_MODE", false) {
        demo::seed(&app)
            .await
            .map_err(|error| std::io::Error::other(format!("{error:?}")))?;
    }
    let listener = TcpListener::bind((host.as_str(), port)).await?;
    let (stop, shutdown_worker) = tokio::sync::oneshot::channel();
    let worker = redundancy::start(app.clone(), shutdown_worker);
    eprintln!("Revela Photos listening on {}", listener.local_addr()?);
    let serve = axum::serve(
        listener,
        router(app.clone()).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown().await;
        let _ = stop.send(());
    })
    .await;
    worker.await?;
    app.redundancy.wait_idle().await;
    serve?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = signal::unix::signal(signal::unix::SignalKind::terminate()) {
        tokio::select! {
            _ = signal::ctrl_c() => {},
            _ = term.recv() => {},
        }
        return;
    }
    let _ = signal::ctrl_c().await;
}
