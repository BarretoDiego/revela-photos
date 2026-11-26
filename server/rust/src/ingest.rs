use std::{
    collections::HashSet,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use axum::{
    Json,
    body::{Body, Bytes},
    extract::{ConnectInfo, Path as RequestPath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{SecondsFormat, Utc};
use http_body_util::BodyExt;
use percent_encoding::percent_decode_str;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    io::AsyncWriteExt,
    sync::{Mutex as AsyncMutex, OwnedMutexGuard, Semaphore},
    task,
};
use uuid::Uuid;

use crate::{
    App,
    assets::{MediaAsset, asset_row, authentication},
    direct_loopback, error, pipeline, request_token, storage,
};

const MAX_BODY: usize = 256 * 1024 * 1024;
const DEFAULT_CHUNK: i64 = 2 * 1024 * 1024;
const MAX_CHUNK: i64 = 16 * 1024 * 1024;
const MAX_JS_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Debug)]
pub enum Failure {
    Db(rusqlite::Error),
    Io(io::Error),
    Public(StatusCode, &'static str),
    Internal,
}
impl From<rusqlite::Error> for Failure {
    fn from(value: rusqlite::Error) -> Self {
        Self::Db(value)
    }
}
impl From<io::Error> for Failure {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}
impl Failure {
    pub fn response(self) -> Response {
        match self {
            Self::Public(status, code) => error(status, code),
            Self::Db(err) => {
                eprintln!("revela database write failed: {err}");
                error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
            Self::Io(err) => {
                eprintln!("revela storage write failed: {err}");
                error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
            Self::Internal => error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error"),
        }
    }
}

pub struct Uploads {
    sessions: Vec<Arc<AsyncMutex<()>>>,
    hashes: Vec<Arc<AsyncMutex<()>>>,
    finishing: Mutex<HashSet<Uuid>>,
    derivatives: Semaphore,
}
impl Uploads {
    pub fn new() -> Self {
        let mutexes = || (0..128).map(|_| Arc::new(AsyncMutex::new(()))).collect();
        Self {
            sessions: mutexes(),
            hashes: mutexes(),
            finishing: Mutex::new(HashSet::new()),
            derivatives: Semaphore::new(2),
        }
    }
    fn stripe(collection: &[Arc<AsyncMutex<()>>], key: impl Hash) -> Arc<AsyncMutex<()>> {
        let mut state = DefaultHasher::new();
        key.hash(&mut state);
        Arc::clone(&collection[(state.finish() as usize) % collection.len()])
    }
    async fn session_lock(&self, id: Uuid) -> OwnedMutexGuard<()> {
        Self::stripe(&self.sessions, id).lock_owned().await
    }
    async fn hash_lock(&self, sha: &str) -> OwnedMutexGuard<()> {
        Self::stripe(&self.hashes, sha).lock_owned().await
    }
}

struct Finalizing<'a> {
    coordinator: &'a Uploads,
    id: Uuid,
}
impl Drop for Finalizing<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.coordinator.finishing.lock() {
            state.remove(&self.id);
        }
    }
}

#[derive(Clone)]
pub struct Actor {
    pub owner: String,
    pub role: String,
}
pub async fn actor(
    app: &App,
    peer: std::net::SocketAddr,
    headers: &HeaderMap,
) -> Result<Actor, Failure> {
    let token = request_token(headers, None);
    let local = direct_loopback(peer, headers);
    let result = app
        .database
        .run(move |db| authentication(db, token.as_deref(), local))
        .await?;
    result
        .map(|(owner, role)| Actor { owner, role })
        .ok_or(Failure::Public(StatusCode::UNAUTHORIZED, "unauthorized"))
}

pub fn clean_hash(raw: &str) -> Option<String> {
    let hash = raw.trim().to_ascii_lowercase();
    (hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_hexdigit())).then_some(hash)
}
fn header_str<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers.get(key)?.to_str().ok()
}
fn uri_header(headers: &HeaderMap, key: &str) -> Option<String> {
    percent_decode_str(header_str(headers, key)?)
        .decode_utf8()
        .ok()
        .map(|s| s.into_owned())
}
fn binary_type(headers: &HeaderMap) -> bool {
    header_str(headers, header::CONTENT_TYPE.as_str()).is_some_and(|mime| {
        let content = mime.split(';').next().unwrap_or_default().trim();
        content == "application/octet-stream"
            || content.starts_with("image/")
            || content.starts_with("video/")
    })
}
fn as_uuid(value: &str) -> Result<Uuid, Failure> {
    let id = Uuid::parse_str(value).map_err(|_| missing_session())?;
    if id.to_string() != value {
        return Err(missing_session());
    }
    Ok(id)
}
fn missing_session() -> Failure {
    Failure::Public(StatusCode::NOT_FOUND, "upload_session_not_found")
}
fn hash_mismatch() -> Failure {
    Failure::Public(StatusCode::BAD_REQUEST, "sha256_mismatch")
}
fn now_and_expiry() -> (String, String) {
    let now = Utc::now();
    let expiry = now + chrono::Duration::days(1);
    (
        now.to_rfc3339_opts(SecondsFormat::Millis, true),
        expiry.to_rfc3339_opts(SecondsFormat::Millis, true),
    )
}

#[derive(Default)]
struct Session {
    id: String,
    sha: String,
    filename: String,
    mime: String,
    total: i64,
    chunk: i64,
    taken: Option<String>,
    status: String,
    expires: String,
}
const SESSION_COLUMNS: &str =
    "id,sha256,filename,mime_type,total_bytes,chunk_size,taken_at,status,expires_at";
fn session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get(0)?,
        sha: row.get(1)?,
        filename: row.get(2)?,
        mime: row.get(3)?,
        total: row.get(4)?,
        chunk: row.get(5)?,
        taken: row.get(6)?,
        status: row.get(7)?,
        expires: row.get(8)?,
    })
}
async fn session(app: &App, id: Uuid, owner: &str) -> Result<Session, Failure> {
    let key = id.to_string();
    let owner = owner.to_owned();
    app.database
        .run(move |db| {
            db.query_row(
                &format!(
                    "SELECT {SESSION_COLUMNS} FROM upload_sessions WHERE id=?1 AND owner_id=?2"
                ),
                (&key, &owner),
                session_row,
            )
            .optional()
        })
        .await?
        .ok_or_else(missing_session)
}

fn by_hash(
    db: &Connection,
    owner: &str,
    sha: &str,
    include_trash: bool,
) -> rusqlite::Result<Option<MediaAsset>> {
    db.query_row(
        "SELECT *,stream_rel_path AS playback_path FROM assets WHERE owner_id=?1 AND sha256=?2 AND (?3 OR trashed_at IS NULL)",
        (owner,sha,include_trash),|row|asset_row(row,true),
    ).optional()
}
fn original_rel(asset: &MediaAsset) -> &str {
    asset.original.to_str().unwrap_or("")
}
fn ingest_reply(asset: MediaAsset, duplicate: bool) -> Response {
    (
        if duplicate {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        Json(json!({"deduplicated":duplicate,"asset":asset.metadata})),
    )
        .into_response()
}

pub async fn init(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    input: Option<Json<Value>>,
) -> Response {
    let input = input.map_or(Value::Null, |Json(input)| input);
    match tokio::spawn(async move { initialize(&app, peer, &headers, input).await }).await {
        Ok(Ok(result)) => result,
        Ok(Err(err)) => err.response(),
        Err(_) => Failure::Internal.response(),
    }
}
fn safe_integer(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .filter(|number| number.fract() == 0.0 && number.abs() <= MAX_JS_INTEGER as f64)
        .map(|number| number as i64)
}

async fn initialize(
    app: &App,
    peer: std::net::SocketAddr,
    headers: &HeaderMap,
    input: Value,
) -> Result<Response, Failure> {
    let user = actor(app, peer, headers).await?;
    let invalid = || Failure::Public(StatusCode::BAD_REQUEST, "invalid_upload_init");
    let sha = input["sha256"]
        .as_str()
        .and_then(clean_hash)
        .ok_or_else(invalid)?;
    let filename = input["filename"]
        .as_str()
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(invalid)?
        .to_owned();
    let total = safe_integer(&input["totalBytes"])
        .filter(|value| *value > 0)
        .ok_or_else(invalid)?;
    let chunk = match input.get("chunkSize") {
        Some(value) => safe_integer(value).ok_or_else(invalid)?,
        None => DEFAULT_CHUNK,
    }
    .clamp(64 * 1024, MAX_CHUNK);
    let mime = input["mimeType"]
        .as_str()
        .filter(|v| !v.is_empty())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let taken = input["takenAt"].as_str().map(str::to_owned);
    let _guard = app.uploads.hash_lock(&sha).await;
    let (_now, expires) = now_and_expiry();
    let current = {
        let owner = user.owner.clone();
        let sha = sha.clone();
        app.database
            .run(move |db| by_hash(db, &owner, &sha, false))
            .await?
    };
    if let Some(existing) = current
        && existing.metadata["sizeBytes"].as_i64() == Some(total)
        && verify(
            app.root.clone(),
            original_rel(&existing).to_owned(),
            sha.clone(),
        )
        .await
    {
        return Ok(ingest_reply(existing, true));
    }
    let old = {
        let owner = user.owner.clone();
        let sha = sha.clone();
        app.database.run(move|db| db.query_row(
            &format!("SELECT {SESSION_COLUMNS} FROM upload_sessions WHERE owner_id=?1 AND sha256=?2 AND status='open' AND expires_at>?3 LIMIT 1"),
            (&owner,&sha,pipeline::iso_now()),session_row
        ).optional()).await?
    };
    if let Some(open) = old
        && let Ok(id) = as_uuid(&open.id)
        && let Some(length) = chunk_size(app, id).await
    {
        if open.total != total {
            return Err(Failure::Public(
                StatusCode::CONFLICT,
                "upload_size_mismatch",
            ));
        }
        return Ok(Json(
            json!({"deduplicated":false,"resumed":true,"uploadId":open.id,
            "receivedBytes":length,"totalBytes":open.total,"chunkSize":open.chunk}),
        )
        .into_response());
    }
    let root = app.root.clone();
    task::spawn_blocking(move || storage::writable_uploads(&root))
        .await
        .map_err(|_| Failure::Internal)??;
    let id = Uuid::new_v4();
    let filename_abs = storage::upload_path(&app.root, id);
    let _ = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&filename_abs)
        .await?;
    let id_text = id.to_string();
    let filename_db = filename_abs.to_string_lossy().into_owned();
    let id_copy = id_text.clone();
    let result=app.database.run(move |db|db.execute(
        "INSERT INTO upload_sessions (id,owner_id,sha256,filename,mime_type,total_bytes,received_bytes,
         chunk_size,taken_at,temp_path,status,created_at,expires_at) VALUES (?,?,?,?,?,?,0,?,?,?,'open',?,?)",
        params![id_copy,user.owner,sha,filename,mime,total,chunk,taken,filename_db,pipeline::iso_now(),expires]
    )).await;
    if let Err(err) = result {
        let _ = tokio::fs::remove_file(filename_abs).await;
        return Err(err.into());
    }
    Ok((
        StatusCode::CREATED,
        Json(
            json!({"deduplicated":false,"resumed":false,"uploadId":id_text,
        "receivedBytes":0,"totalBytes":total,"chunkSize":chunk}),
        ),
    )
        .into_response())
}

pub async fn verify(root: PathBuf, relative: String, sha: String) -> bool {
    task::spawn_blocking(move || storage::integrity(&root, &relative, &sha))
        .await
        .unwrap_or(false)
}

async fn chunk_size(app: &App, id: Uuid) -> Option<i64> {
    let path = storage::upload_path(&app.root, id);
    let stat = tokio::fs::symlink_metadata(path).await.ok()?;
    if !stat.file_type().is_file() {
        return None;
    }
    i64::try_from(stat.len()).ok()
}

pub async fn patch(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
    chunk: Bytes,
) -> Response {
    match tokio::spawn(async move { append(&app, peer, &headers, &id, chunk).await }).await {
        Ok(Ok(result)) => result,
        Ok(Err(err)) => err.response(),
        Err(_) => Failure::Internal.response(),
    }
}
async fn append(
    app: &App,
    peer: std::net::SocketAddr,
    headers: &HeaderMap,
    id: &str,
    chunk: Bytes,
) -> Result<Response, Failure> {
    let user = actor(app, peer, headers).await?;
    let uid = as_uuid(id)?;
    let open = session(app, uid, &user.owner).await?;
    if open.status != "open" {
        return Err(missing_session());
    }
    if open.expires <= pipeline::iso_now() {
        return Err(Failure::Public(StatusCode::GONE, "upload_expired"));
    }
    if app
        .uploads
        .finishing
        .lock()
        .map_err(|_| Failure::Internal)?
        .contains(&uid)
    {
        return Err(Failure::Public(StatusCode::CONFLICT, "upload_finalizing"));
    }
    let _guard = app.uploads.session_lock(uid).await;
    let open = session(app, uid, &user.owner).await?;
    if open.status != "open" {
        return Err(missing_session());
    }
    let offset = chunk_size(app, uid).await.ok_or_else(missing_session)?;
    if open.expires <= pipeline::iso_now() {
        return Err(Failure::Public(StatusCode::GONE, "upload_expired"));
    }
    if chunk.is_empty() || !binary_type(headers) {
        return Err(Failure::Public(StatusCode::BAD_REQUEST, "empty_chunk"));
    }
    let expected = header_str(headers, "x-upload-offset")
        .filter(|s| s.bytes().all(|c| c.is_ascii_digit()))
        .and_then(|offset| offset.parse::<i64>().ok());
    if Some(offset) != expected {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({"error":"offset_mismatch","expectedOffset":offset})),
        )
            .into_response());
    }
    let length = i64::try_from(chunk.len())
        .map_err(|_| Failure::Public(StatusCode::PAYLOAD_TOO_LARGE, "chunk_too_large"))?;
    if length > open.chunk {
        return Err(Failure::Public(
            StatusCode::PAYLOAD_TOO_LARGE,
            "chunk_too_large",
        ));
    }
    let received = offset + length;
    if received > open.total {
        return Err(Failure::Public(
            StatusCode::BAD_REQUEST,
            "chunk_exceeds_total_bytes",
        ));
    }
    let path = storage::upload_path(&app.root, uid);
    task::spawn_blocking(move || storage::append_chunk(&path, offset as u64, &chunk))
        .await
        .map_err(|_| Failure::Internal)??;
    app.database
        .run(move |db| {
            db.execute(
                "UPDATE upload_sessions SET received_bytes=?1 WHERE id=?2",
                (received, uid.to_string()),
            )
        })
        .await?;
    Ok(Json(json!({"uploadId":id,"receivedBytes":received,"totalBytes":open.total,"complete":received==open.total})).into_response())
}

pub async fn complete(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let user = actor(&app, peer, &headers).await?;
        let id = as_uuid(&id)?;
        tokio::spawn(async move { finish(&app, &user.owner, id).await })
            .await
            .map_err(|_| Failure::Internal)?
    }
    .await;
    match result {
        Ok(response) => response,
        Err(err) => err.response(),
    }
}

async fn finish(app: &App, owner: &str, id: Uuid) -> Result<Response, Failure> {
    let _guard = app.uploads.session_lock(id).await;
    let pending = session(app, id, owner).await?;
    if pending.status == "completed" {
        let owner = owner.to_owned();
        let sha = pending.sha.clone();
        if let Some(asset) = app
            .database
            .run(move |db| by_hash(db, &owner, &sha, false))
            .await?
        {
            return Ok(ingest_reply(asset, true));
        }
    }
    if pending.status != "open" {
        return Err(missing_session());
    }
    if pending.expires <= pipeline::iso_now() {
        return Err(Failure::Public(StatusCode::GONE, "upload_expired"));
    }
    let received = chunk_size(app, id).await.unwrap_or(0);
    if received != pending.total {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"incomplete_upload","receivedBytes":received})),
        )
            .into_response());
    }
    app.uploads
        .finishing
        .lock()
        .map_err(|_| Failure::Internal)?
        .insert(id);
    let _marked = Finalizing {
        coordinator: &app.uploads,
        id,
    };
    let path = storage::upload_path(&app.root, id);
    let clone = path.clone();
    let (sha, size) =
        task::spawn_blocking(move || storage::regular_file(&clone).and_then(storage::hash_reader))
            .await
            .map_err(|_| Failure::Internal)??;
    if pending.sha != sha {
        app.database
            .run(move |db| {
                db.execute(
                    "UPDATE upload_sessions SET status='failed' WHERE id=?1",
                    [id.to_string()],
                )
            })
            .await?;
        let _ = tokio::fs::remove_file(path).await;
        return Err(hash_mismatch());
    }
    let input = IngestInput {
        owner: owner.to_owned(),
        source: path.clone(),
        filename: pending.filename,
        mime: Some(pending.mime),
        sha,
        size,
        taken: pending.taken,
        place: None,
        session: Some(id),
    };
    let (asset, deduplicated) = ingest(app, input).await?;
    let _ = tokio::fs::remove_file(path).await;
    Ok(ingest_reply(asset, deduplicated))
}

struct TempFile(PathBuf);
impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
pub async fn upload(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    match direct_upload(app, peer, headers, body).await {
        Ok(response) => response,
        Err(Failure::Public(_, "sha256_mismatch")) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"SHA-256 mismatch"})),
        )
            .into_response(),
        Err(err) => err.response(),
    }
}
async fn direct_upload(
    app: Arc<App>,
    peer: std::net::SocketAddr,
    headers: HeaderMap,
    mut body: Body,
) -> Result<Response, Failure> {
    let user = actor(&app, peer, &headers).await?;
    if !binary_type(&headers) {
        return Err(Failure::Public(
            StatusCode::BAD_REQUEST,
            "empty_upload_body",
        ));
    }
    let root = app.root.clone();
    let dir = task::spawn_blocking(move || storage::writable_uploads(&root))
        .await
        .map_err(|_| Failure::Internal)??;
    let temp = TempFile(dir.join(format!("ingest_{}.bin", Uuid::new_v4())));
    let mut file = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp.0)
        .await?;
    let mut hash = Sha256::new();
    let mut size = 0;
    while let Some(frame) = body.frame().await {
        let frame =
            frame.map_err(|_| Failure::Public(StatusCode::BAD_REQUEST, "invalid_upload_body"))?;
        if let Ok(bytes) = frame.into_data() {
            size += bytes.len();
            if size > MAX_BODY {
                return Err(Failure::Public(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "FST_ERR_CTP_BODY_TOO_LARGE",
                ));
            }
            hash.update(&bytes);
            file.write_all(&bytes).await?;
        }
    }
    file.flush().await?;
    drop(file);
    if size == 0 {
        return Err(Failure::Public(
            StatusCode::BAD_REQUEST,
            "empty_upload_body",
        ));
    }
    let sha = hex::encode(hash.finalize());
    if header_str(&headers, "x-file-sha256").is_some_and(|expected| {
        !expected.trim().is_empty() && !expected.trim().eq_ignore_ascii_case(&sha)
    }) {
        return Err(hash_mismatch());
    }
    let input = IngestInput {
        owner: user.owner,
        source: temp.0.clone(),
        filename: uri_header(&headers, "x-file-name")
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "photo.jpg".to_owned()),
        mime: header_str(&headers, header::CONTENT_TYPE.as_str()).map(str::to_owned),
        sha,
        size: size as i64,
        taken: header_str(&headers, "x-taken-at").map(str::to_owned),
        place: uri_header(&headers, "x-place-name"),
        session: None,
    };
    let (asset, duplicate) = tokio::spawn(async move {
        let _temp = temp;
        ingest(&app, input).await
    })
    .await
    .map_err(|_| Failure::Internal)??;
    Ok(ingest_reply(asset, duplicate))
}

pub async fn demo_scene(
    app: &App,
    owner: &str,
    source: &Path,
    filename: &str,
    taken: &str,
    place: &str,
    jpeg: &[u8],
) -> Result<String, Failure> {
    let (asset, _) = ingest(
        app,
        IngestInput {
            owner: owner.to_owned(),
            source: source.to_owned(),
            filename: filename.to_owned(),
            mime: Some("image/jpeg".to_owned()),
            sha: hex::encode(Sha256::digest(jpeg)),
            size: jpeg.len() as i64,
            taken: Some(taken.to_owned()),
            place: Some(place.to_owned()),
            session: None,
        },
    )
    .await?;
    asset.metadata["id"]
        .as_str()
        .map(str::to_owned)
        .ok_or(Failure::Internal)
}

struct IngestInput {
    owner: String,
    source: PathBuf,
    filename: String,
    mime: Option<String>,
    sha: String,
    size: i64,
    taken: Option<String>,
    place: Option<String>,
    session: Option<Uuid>,
}
fn completed(db: &Connection, id: Option<Uuid>) -> rusqlite::Result<()> {
    if let Some(id) = id {
        db.execute(
            "UPDATE upload_sessions SET status='completed' WHERE id=?1",
            [id.to_string()],
        )?;
    }
    Ok(())
}

async fn retain_original(
    root: PathBuf,
    rel: String,
    temp: PathBuf,
    sha: String,
) -> Result<PathBuf, Failure> {
    task::spawn_blocking(move || {
        if !storage::integrity(&root, &rel, &sha) {
            storage::write_original(&root, &rel, &temp)?;
        }
        storage::safe_existing(&root, Path::new(&rel))
    })
    .await
    .map_err(|_| Failure::Internal)?
    .map_err(Failure::from)
}

async fn ingest(app: &App, input: IngestInput) -> Result<(MediaAsset, bool), Failure> {
    let _hash_guard = app.uploads.hash_lock(&input.sha).await;
    let prior = {
        let owner = input.owner.clone();
        let sha = input.sha.clone();
        app.database
            .run(move |db| by_hash(db, &owner, &sha, true))
            .await?
    };
    if let Some(previous) = prior {
        retain_original(
            app.root.clone(),
            original_rel(&previous).to_owned(),
            input.source,
            input.sha.clone(),
        )
        .await?;
        let output = app
            .database
            .run(move |db| {
                let tx = db.transaction()?;
                tx.execute(
                    "UPDATE assets SET trashed_at=NULL WHERE owner_id=?1 AND sha256=?2",
                    (&input.owner, &input.sha),
                )?;
                completed(&tx, input.session)?;
                let found = by_hash(&tx, &input.owner, &input.sha, true)?
                    .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
                tx.commit()?;
                Ok(found)
            })
            .await?;
        return Ok((output, true));
    }
    let mime = pipeline::infer_mime(&input.filename, input.mime.as_deref());
    let is_video = pipeline::is_video(&input.filename, &mime);
    let _permit = app
        .uploads
        .derivatives
        .acquire()
        .await
        .map_err(|_| Failure::Internal)?;
    let metadata = pipeline::metadata(input.source.clone(), input.taken.as_deref(), is_video).await;
    let shared = {
        let sha = input.sha.clone();
        app.database
            .run(move |db| {
                db.query_row(
                    "SELECT original_rel_path FROM assets WHERE sha256=?1 LIMIT 1",
                    [sha],
                    |row| row.get::<_, String>(0),
                )
                .optional()
            })
            .await?
    };
    let relative = shared.unwrap_or_else(|| {
        storage::original_relative(&metadata.taken, &input.sha, &input.filename)
    });
    let original = retain_original(
        app.root.clone(),
        relative.clone(),
        input.source,
        input.sha.clone(),
    )
    .await?;
    let id = Uuid::new_v4().to_string();
    let derivatives = pipeline::process(&app.root, &id, &original, is_video).await;
    let output=app.database.run(move |db|{
        let tx=db.transaction()?;
        tx.execute("INSERT INTO assets (
          id,owner_id,sha256,original_filename,mime_type,media_type,size_bytes,width,height,duration_sec,taken_at,created_at,
          camera_make,camera_model,lens_model,iso,f_number,exposure_time,gps_lat,gps_lon,place_name,thumbhash_b64,
          original_rel_path,thumb_rel_path,preview_rel_path,stream_rel_path,hls_rel_path,sync_state
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced_homelab')",
            params![id,input.owner,input.sha,input.filename,mime,if is_video{"video"}else{"image"},input.size,
             derivatives.width.or(metadata.width),derivatives.height.or(metadata.height),metadata.duration,metadata.taken,pipeline::iso_now(),
             metadata.make,metadata.model,metadata.lens,metadata.iso,metadata.f_number,metadata.exposure,metadata.lat,metadata.lon,
             input.place,derivatives.thumbhash,relative,derivatives.thumb,derivatives.preview,derivatives.stream,derivatives.hls]
        )?;
        completed(&tx,input.session)?;
        let found=by_hash(&tx,&input.owner,&input.sha,true)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        tx.commit()?;
        Ok(found)
    }).await?;
    Ok((output, false))
}

pub async fn clear_expired(app: &App) -> rusqlite::Result<()> {
    let rows = app
        .database
        .run(|db| {
            let mut stmt = db
                .prepare("SELECT id FROM upload_sessions WHERE status='open' AND expires_at<=?1")?;
            stmt.query_map([pipeline::iso_now()], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    for raw in rows {
        if let Ok(id) = as_uuid(&raw) {
            let path = storage::upload_path(&app.root, id);
            if tokio::fs::remove_file(path).await.is_ok() || chunk_size(app, id).await.is_none() {
                app.database
                    .run(move |db| {
                        db.execute(
                            "DELETE FROM upload_sessions WHERE id=?1 AND status='open'",
                            [raw],
                        )
                    })
                    .await?;
            }
        }
    }
    Ok(())
}
