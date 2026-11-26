use std::{net::SocketAddr, sync::Arc};

use axum::{
    Json,
    extract::{ConnectInfo, Path as RequestPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    App,
    assets::asset_row,
    ingest::{self, Actor, Failure},
    pipeline,
};

pub fn json_response(result: Result<Value, Failure>) -> Response {
    match result {
        Ok(data) => Json(data).into_response(),
        Err(err) => err.response(),
    }
}

pub async fn db_action<T, F>(app: &App, f: F) -> Result<T, Failure>
where
    T: Send + 'static,
    F: FnOnce(&mut Connection) -> Result<T, Failure> + Send + 'static,
{
    app.database.run(move |db| Ok(f(db))).await?
}

pub fn missing_album() -> Failure {
    Failure::Public(StatusCode::NOT_FOUND, "album_not_found")
}
pub fn missing_asset() -> Failure {
    Failure::Public(StatusCode::NOT_FOUND, "asset_not_found")
}

struct Album {
    id: String,
    owner: String,
    title: String,
    description: Option<String>,
    cover: Option<String>,
    created: String,
    updated: String,
}
fn album_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Album> {
    Ok(Album {
        id: row.get(0)?,
        owner: row.get(1)?,
        title: row.get(2)?,
        description: row.get(3)?,
        cover: row.get(4)?,
        created: row.get(5)?,
        updated: row.get(6)?,
    })
}

fn lookup(db: &Connection, actor: &Actor, id: &str, owner_only: bool) -> Result<Album, Failure> {
    db.query_row(
        "SELECT id,owner_id,title,description,cover_asset_id,created_at,updated_at
        FROM albums WHERE id=?1 AND (?2='owner' OR owner_id=?3 OR (?4=0 AND EXISTS(
         SELECT 1 FROM album_members am WHERE am.album_id=albums.id AND am.user_id=?3)))",
        (id, &actor.role, &actor.owner, owner_only),
        album_row,
    )
    .optional()?
    .ok_or_else(missing_album)
}
pub fn owns_album(db: &Connection, actor: &Actor, id: &str) -> Result<(), Failure> {
    lookup(db, actor, id, true).map(|_| ())
}

fn members(db: &Connection, id: &str) -> rusqlite::Result<Vec<Value>> {
    let mut statement = db.prepare_cached(
        "SELECT u.id,u.username,u.display_name,am.permission
       FROM album_members am JOIN users u ON u.id=am.user_id WHERE am.album_id=?",
    )?;
    statement
        .query_map([id], |row| {
            Ok(json!({
                "userId":row.get::<_,String>(0)?,"username":row.get::<_,String>(1)?,
                "displayName":row.get::<_,String>(2)?,"permission":row.get::<_,String>(3)?,
            }))
        })?
        .collect()
}

pub fn album_assets(db: &Connection, id: &str) -> rusqlite::Result<Vec<crate::assets::MediaAsset>> {
    let mut statement=db.prepare_cached("SELECT a.*, a.stream_rel_path AS playback_path FROM assets a
        JOIN album_assets aa ON aa.asset_id=a.id WHERE aa.album_id=?1 AND a.trashed_at IS NULL ORDER BY a.taken_at DESC")?;
    statement
        .query_map([id], |row| asset_row(row, true))?
        .collect()
}

pub fn allowed_asset(db: &Connection, actor: &Actor, id: &str) -> Result<(), Failure> {
    db.query_row(
        "SELECT 1 FROM assets WHERE id=?1 AND trashed_at IS NULL AND (?2='owner' OR owner_id=?3)",
        (id, &actor.role, &actor.owner),
        |row| row.get::<_, i64>(0),
    )
    .optional()?
    .ok_or_else(missing_asset)
    .map(|_| ())
}

fn addable_ids(body: &Value) -> Result<Vec<String>, Failure> {
    body["assetIds"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|raw| raw.as_str().map(str::to_owned).ok_or_else(missing_asset))
        .collect()
}

pub async fn list(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let actor=ingest::actor(&app,peer,&headers).await?;
        db_action(&app,move|db|{
            let tx=db.transaction()?;
            let entries={let mut statement=tx.prepare("SELECT al.id,al.owner_id,al.title,al.description,
                COALESCE(al.cover_asset_id,(SELECT aa.asset_id FROM album_assets aa WHERE aa.album_id=al.id ORDER BY aa.added_at DESC LIMIT 1)),
                al.created_at,al.updated_at,(SELECT count(*) FROM album_assets aa WHERE aa.album_id=al.id) AS asset_count
                FROM albums al WHERE ?1='owner' OR al.owner_id=?2 OR EXISTS (
                SELECT 1 FROM album_members am WHERE am.album_id=al.id AND am.user_id=?2) ORDER BY al.updated_at DESC")?;
                statement.query_map((&actor.role,&actor.owner),|row|Ok((album_row(row)?,row.get::<_,i64>(7)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            let result=entries.into_iter().map(|(album,assets)|{
                let membership=members(&tx,&album.id)?;
                Ok(json!({"id":album.id,"ownerId":album.owner,"title":album.title,"description":album.description,
                    "coverAssetId":album.cover,"assetCount":assets,"memberCount":membership.len(),"shared":!membership.is_empty()||album.owner!=actor.owner,
                    "members":membership,"createdAt":album.created,"updatedAt":album.updated}))
            }).collect::<rusqlite::Result<Vec<_>>>()?;
            tx.commit()?;
            Ok(json!({"albums":result}))
        }).await
    }.await;
    json_response(result)
}

pub async fn detail(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let actor=ingest::actor(&app,peer,&headers).await?;
        db_action(&app,move|db|{
            let tx=db.transaction()?;
            let album=lookup(&tx,&actor,&id,false)?;
            let assets=album_assets(&tx,&id)?.into_iter().map(|asset|asset.metadata).collect::<Vec<_>>();
            let cover=album.cover.or_else(||assets.first().and_then(|first|first["id"].as_str()).map(str::to_owned));
            let membership=members(&tx,&id)?;
            tx.commit()?;
            Ok(json!({
                "album":{"id":album.id,"ownerId":album.owner,"title":album.title,"description":album.description,
                    "coverAssetId":cover,"createdAt":album.created,"updatedAt":album.updated,"members":membership},
                "assets":assets,
            }))
        }).await
    }.await;
    json_response(result)
}

pub async fn create(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async {
        let actor=ingest::actor(&app,peer,&headers).await?;
        let title=body["title"].as_str().map(str::trim).filter(|value|!value.is_empty())
            .ok_or(Failure::Public(StatusCode::BAD_REQUEST,"title_required"))?.to_owned();
        let description=body["description"].as_str().map(|v|v.trim().to_owned());
        let assets=addable_ids(&body)?;
        db_action(&app,move|db|{
            let tx=db.transaction()?;
            for asset in &assets{allowed_asset(&tx,&actor,asset)?;}
            let id=Uuid::new_v4().to_string();
            let now=pipeline::iso_now();
            tx.execute("INSERT INTO albums (id,owner_id,title,description,cover_asset_id,created_at,updated_at)
                VALUES (?1,?2,?3,?4,?5,?6,?6)",(&id,&actor.owner,&title,&description,assets.first(),&now))?;
            add_assets_to(&tx,&actor,&id,&assets,&now)?;
            tx.commit()?;
            Ok(json!({"id":id,"title":title,"description":description,"createdAt":now}))
        }).await
    }.await;
    match result {
        Ok(response) => (StatusCode::CREATED, Json(response)).into_response(),
        Err(err) => err.response(),
    }
}

fn add_assets_to(
    db: &Connection,
    actor: &Actor,
    album: &str,
    ids: &[String],
    time: &str,
) -> rusqlite::Result<()> {
    let mut statement=db.prepare_cached("INSERT OR IGNORE INTO album_assets (album_id,asset_id,added_at,added_by) VALUES (?1,?2,?3,?4)")?;
    for asset in ids {
        statement.execute((album, asset, time, &actor.owner))?;
    }
    Ok(())
}

pub async fn add_assets(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async{
        let actor=ingest::actor(&app,peer,&headers).await?;
        db_action(&app,move|db|{
            let tx=db.transaction()?;
            let album=lookup(&tx,&actor,&id,false)?;
            if actor.role!="owner"&&album.owner!=actor.owner{
                let allowed=tx.query_row("SELECT 1 FROM album_members WHERE album_id=?1 AND user_id=?2 AND permission='contribute'",
                    (&id,&actor.owner),|row|row.get::<_,i64>(0)).optional()?;
                if allowed.is_none(){return Err(Failure::Public(StatusCode::FORBIDDEN,"contribute_required"))}
            }
            let assets=addable_ids(&body)?;
            for asset in &assets{allowed_asset(&tx,&actor,asset)?;}
            let now=pipeline::iso_now();
            add_assets_to(&tx,&actor,&id,&assets,&now)?;
            tx.execute("UPDATE albums SET updated_at=?1 WHERE id=?2",(now,id))?;
            tx.commit()?;
            Ok(json!({"ok":true,"added":assets.len()}))
        }).await
    }.await;
    json_response(result)
}

pub async fn add_member(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result=async{
        let actor=ingest::actor(&app,peer,&headers).await?;
        db_action(&app,move|db|{
            let tx=db.transaction()?;
            owns_album(&tx,&actor,&id)?;
            let uid=body["userId"].as_str().unwrap_or_default();
            let existing=tx.query_row("SELECT 1 FROM users WHERE id=?1",[uid],|row|row.get::<_,i64>(0)).optional()?;
            if uid.is_empty()||existing.is_none(){return Err(Failure::Public(StatusCode::BAD_REQUEST,"user_not_found"))}
            let permission=if body["permission"]=="contribute"{"contribute"}else{"view"};
            tx.execute("INSERT INTO album_members(album_id,user_id,permission,invited_at) VALUES (?1,?2,?3,?4)
                ON CONFLICT(album_id,user_id) DO UPDATE SET permission=excluded.permission",
                (&id,uid,permission,pipeline::iso_now()))?;
            tx.commit()?;
            Ok(json!({"ok":true}))
        }).await
    }.await;
    json_response(result)
}

async fn remove_album_child(
    app: &App,
    actor: Actor,
    album: String,
    query: &'static str,
    child: String,
) -> Result<Value, Failure> {
    db_action(app, move |db| {
        let tx = db.transaction()?;
        owns_album(&tx, &actor, &album)?;
        tx.execute(query, (album, child))?;
        tx.commit()?;
        Ok(json!({"ok":true}))
    })
    .await
}

pub async fn remove_member(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath((id, user)): RequestPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let actor = ingest::actor(&app, peer, &headers).await?;
        remove_album_child(
            &app,
            actor,
            id,
            "DELETE FROM album_members WHERE album_id=?1 AND user_id=?2",
            user,
        )
        .await
    }
    .await;
    json_response(result)
}

pub async fn remove_asset(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath((id, asset)): RequestPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let actor = ingest::actor(&app, peer, &headers).await?;
        remove_album_child(
            &app,
            actor,
            id,
            "DELETE FROM album_assets WHERE album_id=?1 AND asset_id=?2",
            asset,
        )
        .await
    }
    .await;
    json_response(result)
}

pub async fn remove(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let actor = ingest::actor(&app, peer, &headers).await?;
        db_action(&app, move |db| {
            let written = db.execute(
                "DELETE FROM albums WHERE id=?1 AND (?2='owner' OR owner_id=?3)",
                (id, actor.role, actor.owner),
            )?;
            if written == 0 {
                return Err(missing_album());
            }
            Ok(json!({"ok":true}))
        })
        .await
    }
    .await;
    json_response(result)
}
