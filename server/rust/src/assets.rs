use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use rusqlite::{Connection, OpenFlags, OptionalExtension, Row};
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
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.query_row("SELECT 1 FROM assets LIMIT 1", [], |row| {
            row.get::<_, i32>(0)
        })
        .optional()?;
        Ok(Self {
            connection: Mutex::new(conn),
        })
    }

    pub async fn asset(
        self: Arc<Self>,
        id: String,
        token: Option<String>,
        allow_local: bool,
        include_metadata: bool,
    ) -> Result<AssetAccess, ()> {
        tokio::task::spawn_blocking(move || {
            let connection = self.connection.lock().map_err(|_| ())?;
            let auth = if let Some(token) = token {
                let hash = hex::encode(Sha256::digest(token.as_bytes()));
                connection.query_row(
                    "SELECT d.user_id, d.role FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ?1 AND d.revoked_at IS NULL",
                    [hash], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                ).optional().map_err(|_| ())?
            } else if allow_local {
                Some((String::new(), "owner".to_owned()))
            } else {
                None
            };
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
            Ok(asset.map_or(AssetAccess::Missing, |asset| AssetAccess::Found(Box::new(asset))))
        }).await.map_err(|_| ())?
    }
}

pub enum AssetAccess {
    Found(Box<MediaAsset>),
    Missing,
    Unauthorized,
}

fn asset_row(row: &Row<'_>, include_metadata: bool) -> rusqlite::Result<MediaAsset> {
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
