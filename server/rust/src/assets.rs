use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use rusqlite::{Connection, OptionalExtension, Row, params_from_iter, types::Value as SqlValue};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub struct Database {
    connection: Mutex<Connection>,
}

pub struct MediaAsset {
    pub metadata: Value,
    pub original: PathBuf,
    pub thumb: Option<PathBuf>,
    pub preview: Option<PathBuf>,
    pub stream: Option<PathBuf>,
    pub hls: Option<PathBuf>,
    pub filename: String,
    pub mime: String,
}

impl Database {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        crate::schema::initialize(&mut conn)?;
        Ok(Self {
            connection: Mutex::new(conn),
        })
    }

    pub async fn run<T, F>(self: &Arc<Self>, f: F) -> rusqlite::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
    {
        let db = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let mut connection = db
                .connection
                .lock()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            f(&mut connection)
        })
        .await
        .map_err(|_| rusqlite::Error::InvalidQuery)?
    }

    pub async fn asset(
        self: Arc<Self>,
        id: String,
        token: Option<String>,
        allow_local: bool,
        include_metadata: bool,
    ) -> Result<AssetAccess<Box<MediaAsset>>, ()> {
        tokio::task::spawn_blocking(move || {
            let connection = self.connection.lock().map_err(|_| ())?;
            let auth =
                authentication(&connection, token.as_deref(), allow_local).map_err(|_| ())?;
            let Some((user, role)) = auth else {
                return Ok(AssetAccess::Unauthorized);
            };
            let asset = connection.query_row(
                "SELECT a.*, CASE WHEN a.live_video_rel_path IS NULL THEN a.stream_rel_path ELSE
                   (SELECT m.stream_rel_path FROM assets m WHERE m.owner_id=a.owner_id
                     AND m.original_rel_path=a.live_video_rel_path AND m.trashed_at IS NULL LIMIT 1)
                 END AS playback_path
                 FROM assets a WHERE a.id = ?1 AND a.trashed_at IS NULL
                 AND (?2='owner' OR a.owner_id=?3 OR EXISTS (
                   SELECT 1 FROM album_assets b JOIN album_members c ON c.album_id=b.album_id
                   WHERE b.asset_id=a.id AND c.user_id=?3))",
                (&id, &role, &user), |row| asset_row(row, include_metadata),
            ).optional().map_err(|_| ())?;
            Ok(asset.map_or(AssetAccess::Missing, |asset| {
                AssetAccess::Found(Box::new(asset))
            }))
        })
        .await
        .map_err(|_| ())?
    }

    pub async fn list(
        self: Arc<Self>,
        token: Option<String>,
        allow_local: bool,
        filters: HashMap<String, String>,
    ) -> Result<AssetAccess<Value>, ()> {
        tokio::task::spawn_blocking(move || {
            let connection = self.connection.lock().map_err(|_| ())?;
            let Some((user, role)) =
                authentication(&connection, token.as_deref(), allow_local).map_err(|_| ())?
            else {
                return Ok(AssetAccess::Unauthorized);
            };
            list_assets(&connection, user, role, filters)
                .map(AssetAccess::Found)
                .map_err(|_| ())
        })
        .await
        .map_err(|_| ())?
    }
}

pub enum AssetAccess<T> {
    Found(T),
    Missing,
    Unauthorized,
}

pub fn authentication(
    connection: &Connection,
    token: Option<&str>,
    allow_local: bool,
) -> rusqlite::Result<Option<(String, String)>> {
    if let Some(token) = token {
        let hash = hex::encode(Sha256::digest(token.as_bytes()));
        return connection
            .query_row(
                "UPDATE devices SET last_seen_at=?2
                 WHERE token_hash=?1 AND revoked_at IS NULL
                 AND EXISTS (SELECT 1 FROM users WHERE users.id=devices.user_id)
                 RETURNING user_id, role",
                (hash, crate::pipeline::iso_now()),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional();
    }
    if !allow_local {
        return Ok(None);
    }
    connection
        .query_row(
            "SELECT id, role FROM users WHERE role = 'owner' ORDER BY created_at ASC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
}

fn decimal_prefix(input: &str) -> Option<i64> {
    let input =
        input.trim_start_matches(|value: char| value.is_whitespace() || value == '\u{feff}');
    let (negative, digits) = if let Some(digits) = input.strip_prefix('-') {
        (true, digits)
    } else {
        (false, input.strip_prefix('+').unwrap_or(input))
    };
    if !digits.as_bytes().first().is_some_and(u8::is_ascii_digit) {
        return None;
    }
    let number = digits
        .bytes()
        .take_while(u8::is_ascii_digit)
        .fold(0_i64, |value, digit| {
            value
                .saturating_mul(10)
                .saturating_add(i64::from(digit - b'0'))
        });
    Some(if negative { -number } else { number })
}

fn list_assets(
    connection: &Connection,
    user: String,
    role: String,
    filters: HashMap<String, String>,
) -> rusqlite::Result<Value> {
    let parameter = |key: &str| filters.get(key).map_or("", String::as_str);
    let limit = decimal_prefix(parameter("limit"))
        .filter(|value| *value != 0)
        .unwrap_or(120)
        .clamp(1, 500);
    let offset = decimal_prefix(parameter("offset"))
        .unwrap_or_default()
        .max(0);

    let mut clauses = vec!["a.trashed_at IS NULL"];
    let mut args = Vec::<SqlValue>::new();
    if role != "owner" {
        clauses.push("(a.owner_id = ? OR EXISTS (SELECT 1 FROM album_assets aa
            JOIN album_members am ON am.album_id=aa.album_id WHERE aa.asset_id=a.id AND am.user_id=?))");
        args.push(user.clone().into());
        args.push(user.into());
    }
    let year = parameter("year");
    if year.len() == 4 && year.bytes().all(|byte| byte.is_ascii_digit()) {
        clauses.push("substr(a.taken_at, 1, 4) = ?");
        args.push(year.to_owned().into());
    }
    let month = parameter("month");
    if month.len() == 7
        && month.bytes().enumerate().all(|(i, byte)| {
            if i == 4 {
                byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        })
    {
        clauses.push("substr(a.taken_at, 1, 7) = ?");
        args.push(month.to_owned().into());
    }
    for (key, sql, valid) in [
        (
            "mediaType",
            "a.media_type = ?",
            ["image", "video", "live_photo"],
        ),
        (
            "syncState",
            "a.sync_state = ?",
            ["local_only", "synced_homelab", "backed_up_gphotos"],
        ),
    ] {
        let value = parameter(key);
        if valid.contains(&value) {
            clauses.push(sql);
            args.push(value.to_owned().into());
        }
    }
    if matches!(parameter("favorite"), "1" | "true") {
        clauses.push("a.favorite = 1");
    }
    if matches!(parameter("hasLocation"), "1" | "true") {
        clauses.push("a.gps_lat IS NOT NULL AND a.gps_lon IS NOT NULL");
    }
    if !parameter("albumId").is_empty() {
        clauses.push(
            "EXISTS (SELECT 1 FROM album_assets aa WHERE aa.asset_id=a.id AND aa.album_id=?)",
        );
        args.push(parameter("albumId").to_owned().into());
    }
    let search = parameter("search").trim();
    if !search.is_empty() {
        clauses.push("(a.original_filename LIKE ? OR a.place_name LIKE ? OR a.camera_model LIKE ? OR a.camera_make LIKE ?)");
        let like = format!("%{search}%");
        args.extend(std::iter::repeat_n(SqlValue::from(like), 4));
    }
    let where_clause = clauses.join(" AND ");
    let tx = connection.unchecked_transaction()?;
    let total: i64 = tx.query_row(
        &format!("SELECT COUNT(*) FROM assets a WHERE {where_clause}"),
        params_from_iter(&args),
        |row| row.get(0),
    )?;
    args.extend([limit.into(), offset.into()]);
    let assets = {
        let mut statement = tx.prepare(&format!(
            "SELECT a.*, NULL AS playback_path FROM assets a WHERE {where_clause}
             ORDER BY a.taken_at DESC, a.created_at DESC LIMIT ? OFFSET ?"
        ))?;
        let rows = statement.query_map(params_from_iter(&args), |row| {
            Ok(asset_row(row, true)?.metadata)
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.commit()?;
    Ok(json!({"total":total,"limit":limit,"offset":offset,"assets":assets}))
}

pub fn asset_row(row: &Row<'_>, include_metadata: bool) -> rusqlite::Result<MediaAsset> {
    let text = |name| row.get::<_, String>(name);
    let optional = |name| row.get::<_, Option<String>>(name);
    let count = |name| row.get::<_, i64>(name);
    let integer = |name| row.get::<_, Option<i64>>(name);
    let number = |name| row.get::<_, Option<f64>>(name);

    let id = text("id")?;
    let filename = text("original_filename")?;
    let mime = text("mime_type")?;
    let original = text("original_rel_path")?;
    let thumb = optional("thumb_rel_path")?;
    let preview = optional("preview_rel_path")?;
    let hls = optional("hls_rel_path")?;
    let stream = optional("playback_path")?;
    let metadata = if include_metadata {
        let has_stream =
            optional("stream_rel_path")?.is_some() || optional("live_video_rel_path")?.is_some();
        let lat = number("gps_lat")?;
        let lon = number("gps_lon")?;
        let place = optional("place_name")?;
        let location = if lat.is_some() && lon.is_some() {
            json!({"lat":lat,"lon":lon,"placeName":place})
        } else if place.as_ref().is_some_and(|name| !name.is_empty()) {
            json!({"lat":null,"lon":null,"placeName":place})
        } else {
            Value::Null
        };
        json!({
            "id": id, "ownerId": text("owner_id")?, "sha256": text("sha256")?, "filename": filename,
            "mimeType": mime, "mediaType": text("media_type")?, "sizeBytes": count("size_bytes")?,
            "width": integer("width")?, "height": integer("height")?, "durationSec": number("duration_sec")?,
            "takenAt": text("taken_at")?, "createdAt": text("created_at")?, "location": location,
            "camera": {"make":optional("camera_make")?, "model":optional("camera_model")?, "lens":optional("lens_model")?,
              "iso":integer("iso")?, "fNumber":number("f_number")?, "exposureTime":optional("exposure_time")?},
            "thumbhash": optional("thumbhash_b64")?, "favorite": count("favorite")? == 1, "syncState": text("sync_state")?,
            "gphotos": {"mediaId":optional("gphotos_media_id")?, "backedUpAt":optional("gphotos_backed_up_at")?,
              "lastError":optional("gphotos_last_error")?, "attempts":count("gphotos_attempts")?, "nextRetryAt":optional("gphotos_next_retry_at")?},
            "originalRelPath": original,
            "urls": {"thumb":thumb.as_ref().map(|_| format!("/v1/assets/{id}/thumb")),
              "preview":preview.as_ref().or(thumb.as_ref()).map(|_| format!("/v1/assets/{id}/preview")),
              "original":format!("/v1/assets/{id}/original"), "stream":has_stream.then(|| format!("/v1/assets/{id}/stream")),
              "hls":hls.as_ref().map(|_| format!("/v1/assets/{id}/hls/index.m3u8"))},
        })
    } else {
        Value::Null
    };
    Ok(MediaAsset {
        metadata,
        original: original.into(),
        thumb: thumb.as_deref().map(PathBuf::from),
        preview: preview.as_ref().or(thumb.as_ref()).map(PathBuf::from),
        stream: stream.map(PathBuf::from),
        hls: hls.map(PathBuf::from),
        filename,
        mime,
    })
}
