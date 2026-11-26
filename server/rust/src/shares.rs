use std::{net::SocketAddr, sync::Arc};

use axum::{
    Json,
    extract::{ConnectInfo, Path as RequestPath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    App, albums,
    assets::{MediaAsset, asset_row},
    ingest::{self, Failure},
    media, pipeline,
};

pub async fn create(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async{
        let actor=ingest::actor(&app,peer,&headers).await?;
        let album=body["albumId"].as_str().filter(|v|!v.is_empty()).map(str::to_owned);
        let asset=body["assetId"].as_str().filter(|v|!v.is_empty()).map(str::to_owned);
        if album.is_some()==asset.is_some(){return Err(Failure::Public(StatusCode::BAD_REQUEST,"album_or_asset_required"))}
        let title=body["title"].as_str().map(|v|v.trim().to_owned());
        let allow=body["allowDownload"]!=false;
        let first=app.public_urls.first().cloned();
        albums::db_action(&app,move|db|{
            let tx=db.transaction()?;
            if let Some(id)=album.as_deref(){albums::owns_album(&tx,&actor,id)?}
            if let Some(id)=asset.as_deref(){albums::allowed_asset(&tx,&actor,id)?}
            let hours=match body.get("expiresInHours"){
                Some(value) if !value.is_null()=>value.as_f64(),
                _=>Some(168.0),
            }.filter(|hours|hours.is_finite()&&*hours>0.0&&*hours<=8760.0)
              .ok_or(Failure::Public(StatusCode::BAD_REQUEST,"invalid_share_expiration"))?;
            let mut secret=[0u8;24];
            getrandom::fill(&mut secret).map_err(|_|Failure::Internal)?;
            let token=URL_SAFE_NO_PAD.encode(secret);
            let token_hash=hex::encode(Sha256::digest(token.as_bytes()));
            let now=Utc::now();
            let created=now.to_rfc3339_opts(SecondsFormat::Millis,true);
            let expires=(now+chrono::Duration::milliseconds((hours*3_600_000.0) as i64)).to_rfc3339_opts(SecondsFormat::Millis,true);
            let id=Uuid::new_v4().to_string();
            tx.execute("INSERT INTO share_links (id,token_hash,token_preview,album_id,asset_id,created_by,title,allow_download,expires_at,created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?)",params![id,token_hash,&token[..8],album,asset,actor.owner,title,allow,expires,created])?;
            tx.commit()?;
            let path=format!("/share/{token}");
            let url=first.map(|base|format!("{}{path}",base.trim_end_matches('/')));
            Ok(json!({"id":id,"token":token,"sharePath":path,"shareUrl":url,"apiPath":format!("/v1/public/shares/{token}"),
                "albumId":album,"assetId":asset,"title":title,"allowDownload":allow,"expiresAt":expires,"createdAt":created}))
        }).await
    }.await;
    match result {
        Ok(payload) => (StatusCode::CREATED, Json(payload)).into_response(),
        Err(err) => err.response(),
    }
}

fn expired(value: Option<&str>) -> bool {
    value
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
        .is_some_and(|date| date < Utc::now())
}

pub async fn list(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let actor=ingest::actor(&app,peer,&headers).await?;
        albums::db_action(&app,move|db|{
            let mut statement=db.prepare_cached("SELECT id,token_preview,album_id,asset_id,title,allow_download,expires_at,created_at
                FROM share_links WHERE revoked_at IS NULL AND (?1='owner' OR created_by=?2) ORDER BY created_at DESC")?;
            let pending=statement.query_map((&actor.role,&actor.owner),|row|{
                let expiry=row.get::<_,Option<String>>(6)?;
                Ok(json!({"id":row.get::<_,String>(0)?,"tokenPreview":row.get::<_,String>(1)?,
                    "albumId":row.get::<_,Option<String>>(2)?,"assetId":row.get::<_,Option<String>>(3)?,"title":row.get::<_,Option<String>>(4)?,
                    "allowDownload":row.get::<_,i64>(5)?==1,"expiresAt":expiry,"expired":expired(expiry.as_deref()),"createdAt":row.get::<_,String>(7)?}))
            })?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({"shares":pending}))
        }).await
    }.await;
    albums::json_response(result)
}

pub async fn revoke(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let actor=ingest::actor(&app,peer,&headers).await?;
        let written=app.database.run(move|db|db.execute("UPDATE share_links SET revoked_at=?1 WHERE id=?2 AND (?3='owner' OR created_by=?4)",
            (pipeline::iso_now(),id,actor.role,actor.owner))).await?;
        if written==0{return Err(Failure::Public(StatusCode::NOT_FOUND,"share_not_found"))}
        Ok(json!({"ok":true}))
    }.await;
    albums::json_response(result)
}

struct Share {
    album: Option<String>,
    asset: Option<String>,
    title: Option<String>,
    allow: bool,
    expiry: Option<String>,
}
fn invalid_share() -> Failure {
    Failure::Public(StatusCode::NOT_FOUND, "share_invalid_or_expired")
}
fn lookup(db: &Connection, token: &str) -> Result<Share, Failure> {
    let hash = hex::encode(Sha256::digest(token.as_bytes()));
    db.query_row("SELECT album_id,asset_id,title,allow_download,expires_at FROM share_links WHERE token_hash=?1 AND revoked_at IS NULL",
        [hash],|row| Ok(Share{
            album:row.get(0)?,asset:row.get(1)?,title:row.get(2)?,allow:row.get::<_,i64>(3)?==1,expiry:row.get(4)?,
        })).optional()?.filter(|share|!expired(share.expiry.as_deref())).ok_or_else(invalid_share)
}

fn asset(db: &Connection, id: &str) -> rusqlite::Result<Option<MediaAsset>> {
    db.query_row("SELECT a.*,CASE WHEN a.live_video_rel_path IS NULL THEN a.stream_rel_path ELSE
        (SELECT v.stream_rel_path FROM assets v WHERE v.owner_id=a.owner_id AND v.original_rel_path=a.live_video_rel_path AND v.trashed_at IS NULL LIMIT 1)
        END AS playback_path FROM assets a WHERE id=?1 AND trashed_at IS NULL",[id],|row|asset_row(row,true)).optional()
}

pub async fn detail(
    State(app): State<Arc<App>>,
    RequestPath(token): RequestPath<String>,
) -> Response {
    let result=albums::db_action(&app,move|db|{
        let tx=db.transaction()?;
        let share=lookup(&tx,&token)?;
        let mut assets=Vec::new();
        let mut title=share.title;
        if let Some(id)=share.album{
            if title.is_none(){
                let album=tx.query_row("SELECT title FROM albums WHERE id=?1",[&id],|row|row.get::<_,String>(0)).optional()?;
                title=album.or_else(||Some("Álbum compartilhado".to_owned()));
            }
            assets=albums::album_assets(&tx,&id)?;
        }else if let Some(id)=share.asset{
            if let Some(item)=asset(&tx,&id)?{assets.push(item)}
            if title.is_none(){
                title=Some(assets.first().map_or("Foto compartilhada",|value|value.filename.as_str()).to_owned());
            }
        }
        let public=assets.into_iter().map(|value|{
            let mut data=value.metadata;
            let id=data["id"].as_str().unwrap_or_default();
            let prefix=format!("/v1/public/shares/{token}/assets/{id}");
            let can_stream=!data["urls"]["stream"].is_null();
            data["originalRelPath"]=Value::Null;
            data["gphotos"]=json!({"mediaId":null,"backedUpAt":null,"lastError":null,"attempts":0,"nextRetryAt":null});
            data["urls"]=json!({
                "thumb":value.thumb.map(|_|format!("{prefix}/thumb")),
                "preview":value.preview.map(|_|format!("{prefix}/preview")),
                "original":share.allow.then(||format!("{prefix}/original")),
                "stream":can_stream.then(||format!("{prefix}/stream")),"hls":null,
            });
            data
        }).collect::<Vec<_>>();
        tx.commit()?;
        Ok(json!({"title":title,"allowDownload":share.allow,"expiresAt":share.expiry,"assets":public}))
    }).await;
    albums::json_response(result)
}

pub async fn public_media(
    State(app): State<Arc<App>>,
    RequestPath((token, id, variant)): RequestPath<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = albums::db_action(&app, move |db| {
        let tx = db.transaction()?;
        let share = lookup(&tx, &token)?;
        let allowed = if share.asset.as_ref() == Some(&id) {
            true
        } else if let Some(album) = share.album {
            tx.query_row(
                "SELECT 1 FROM album_assets WHERE album_id=?1 AND asset_id=?2",
                (&album, &id),
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .is_some()
        } else {
            false
        };
        if !allowed {
            return Err(Failure::Public(StatusCode::NOT_FOUND, "asset_not_in_share"));
        }
        let found = asset(&tx, &id)?.ok_or_else(albums::missing_asset)?;
        tx.commit()?;
        Ok((found, share.allow))
    })
    .await;
    let (asset, allowed) = match result {
        Ok(value) => value,
        Err(err) => return err.response(),
    };
    let (relative, mime, name) = match variant.as_str() {
        "thumb" => (asset.thumb.as_deref(), "image/webp", None),
        "preview" => (asset.preview.as_deref(), "image/webp", None),
        "stream" => (asset.stream.as_deref(), "video/mp4", None),
        "original" if allowed => (
            Some(asset.original.as_path()),
            asset.mime.as_str(),
            Some(asset.filename.as_str()),
        ),
        _ => return crate::error(StatusCode::FORBIDDEN, "variant_not_allowed"),
    };
    let Some(relative) = relative else {
        return crate::error(StatusCode::NOT_FOUND, "derivative_unavailable");
    };
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    media::stream(&app.root, relative, mime, name, range).await
}
