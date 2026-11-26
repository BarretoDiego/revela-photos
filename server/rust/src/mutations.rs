use std::{collections::HashSet, net::SocketAddr, sync::Arc};

use axum::{
    Json,
    extract::{ConnectInfo, Path as RequestPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

use crate::{
    App,
    assets::asset_row,
    ingest::{self, Failure},
    pipeline, storage,
};

fn missing() -> Failure {
    Failure::Public(StatusCode::NOT_FOUND, "asset_not_found")
}
fn respond(result: Result<Value, Failure>) -> Response {
    match result {
        Ok(data) => Json(data).into_response(),
        Err(err) => err.response(),
    }
}

pub async fn edit_asset(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async{
        let user=ingest::actor(&app,peer,&headers).await?;
        let result=app.database.run(move |db|{
            let tx=db.transaction()?;
            let current=tx.query_row(
                "SELECT favorite,place_name FROM assets WHERE id=?1 AND trashed_at IS NULL AND (?2='owner' OR owner_id=?3)",
                (&id,&user.role,&user.owner),|row|Ok((row.get::<_,i64>(0)?,row.get::<_,Option<String>>(1)?)),
            ).optional()?;
            let Some((favorite,place))=current else{return Ok(None)};
            let favorite=body.get("favorite").map(|v|i64::from(truthy(v))).unwrap_or(favorite);
            let place=body.get("placeName").map(|v|v.as_str().map(str::to_owned)).unwrap_or(place);
            tx.execute("UPDATE assets SET favorite=?1,place_name=?2 WHERE id=?3",(favorite,place,&id))?;
            let metadata=tx.query_row("SELECT *,stream_rel_path AS playback_path FROM assets WHERE id=?1",
                [&id],|row|asset_row(row,true).map(|data|data.metadata))?;
            tx.commit()?;
            Ok(Some(metadata))
        }).await?.ok_or_else(missing)?;
        Ok(json!({"asset":result}))
    }.await;
    respond(result)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

pub async fn trash_asset(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let user = ingest::actor(&app, peer, &headers).await?;
        let changed = app
            .database
            .run(move |db| {
                db.execute(
                    "UPDATE assets SET trashed_at=?1 WHERE id=?2 AND (?3='owner' OR owner_id=?4)",
                    (pipeline::iso_now(), id, user.role, user.owner),
                )
            })
            .await?;
        if changed == 0 {
            return Err(missing());
        }
        Ok(json!({"ok":true}))
    }
    .await;
    respond(result)
}

pub async fn link_live_photo(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async{
        let user=ingest::actor(&app,peer,&headers).await?;
        let invalid=||Failure::Public(StatusCode::BAD_REQUEST,"invalid_live_photo");
        let still=body["imageSha256"].as_str().ok_or_else(invalid)?.to_owned();
        let motion=body["videoSha256"].as_str().ok_or_else(invalid)?.to_owned();
        let changed=app.database.run(move|db|db.execute(
            "UPDATE assets AS still SET media_type='live_photo',live_video_rel_path=(
                SELECT original_rel_path FROM assets vid WHERE vid.sha256=?1 AND vid.owner_id=?2 AND vid.media_type='video' AND vid.trashed_at IS NULL
              ) WHERE still.sha256=?3 AND still.owner_id=?2 AND still.trashed_at IS NULL AND still.media_type<>'video'
               AND EXISTS (SELECT 1 FROM assets vid WHERE vid.sha256=?1 AND vid.owner_id=?2 AND vid.media_type='video' AND vid.trashed_at IS NULL)",
            (motion,user.owner,still),
        )).await?;
        if changed==0{return Err(Failure::Public(StatusCode::NOT_FOUND,"live_photo_components_not_found"))}
        Ok(json!({"ok":true}))
    }.await;
    respond(result)
}

#[derive(Default)]
struct StoredHash {
    id: String,
    size: i64,
    state: String,
    taken: String,
    path: String,
}

fn find_hash(db: &Connection, owner: &str, hash: &str) -> rusqlite::Result<Option<StoredHash>> {
    db.query_row(
        "SELECT id,size_bytes,sync_state,taken_at,original_rel_path FROM assets
        WHERE owner_id=?1 AND sha256=?2 AND trashed_at IS NULL LIMIT 1",
        (owner, hash),
        |row| {
            Ok(StoredHash {
                id: row.get(0)?,
                size: row.get(1)?,
                state: row.get(2)?,
                taken: row.get(3)?,
                path: row.get(4)?,
            })
        },
    )
    .optional()
}

pub async fn check_hashes(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async{
        let user=ingest::actor(&app,peer,&headers).await?;
        let mut unique=HashSet::new();
        let hashes:Vec<String>=body["hashes"].as_array().into_iter().flatten()
            .filter_map(|value|value.as_str().and_then(ingest::clean_hash))
            .filter(|hash|unique.insert(hash.clone())).collect();
        let count=hashes.len();
        let rows=app.database.run(move|db|hashes.into_iter().map(|hash|
            find_hash(db,&user.owner,&hash).map(|row|(hash,row))
        ).collect::<rusqlite::Result<Vec<_>>>()).await?;
        let root=app.root.clone();
        tokio::task::spawn_blocking(move||{
            let mut existing=serde_json::Map::new();
            let mut missing=Vec::new();
            for (hash,row) in rows{
                if let Some(row)=row
                    && row.state!="local_only"
                    && storage::safe_existing(&root,std::path::Path::new(&row.path))
                        .and_then(|path|path.metadata()).is_ok_and(|meta|meta.is_file()&&meta.len()==row.size as u64)
                {
                    existing.insert(hash,json!({"assetId":row.id,"sizeBytes":row.size,"syncState":row.state,"takenAt":row.taken}));
                }else{
                    missing.push(hash);
                }
            }
            Ok(json!({"checked":count,"existing":existing,"missing":missing}))
        }).await.map_err(|_|Failure::Internal)?
    }.await;
    respond(result)
}

pub async fn free_space(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Response {
    let result=async{
        let user=ingest::actor(&app,peer,&headers).await?;
        let values=body["items"].take().as_array_mut().map(std::mem::take).unwrap_or_default();
        if values.len()>500{return Err(Failure::Public(StatusCode::BAD_REQUEST,"too_many_items"))}
        let rows=app.database.run(move |db|values.into_iter().map(|value|{
            let hash=value["sha256"].as_str().map(|v|v.trim().to_ascii_lowercase()).unwrap_or_default();
            let found=if ingest::clean_hash(&hash).is_some(){find_hash(db,&user.owner,&hash)?}else{None};
            Ok((hash,value["sizeBytes"].as_i64(),found))
        }).collect::<rusqlite::Result<Vec<_>>>()).await?;
        let root=app.root.clone();
        tokio::task::spawn_blocking(move ||{
            let mut safe=Vec::new();
            let mut unsafe_items=Vec::new();
            let mut total=0;
            for (sha,size,found) in rows{
                let reason=match found{
                    _ if ingest::clean_hash(&sha).is_none()=>"invalid_sha256",
                    Some(row) if row.state=="local_only"=>"not_in_homelab",
                    Some(row) if Some(row.size)!=size=>"size_mismatch",
                    Some(row) if !storage::integrity(&root,&row.path,&sha)=>"integrity_check_failed",
                    Some(row)=>{
                        total+=row.size;
                        safe.push(json!({"sha256":sha,"assetId":row.id,"sizeBytes":row.size,"syncState":row.state}));
                        continue;
                    }
                    None=>"not_in_homelab",
                };
                unsafe_items.push(json!({"sha256":sha,"reason":reason}));
            }
            Ok(json!({"safeToDelete":safe,"unsafe":unsafe_items,"totalReclaimableBytes":total}))
        }).await.map_err(|_|Failure::Internal)?
    }.await;
    respond(result)
}
