#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    Json,
    extract::{ConnectInfo, Path as RequestPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use rusqlite::{Connection, Row, TransactionBehavior};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    App,
    albums::{db_action, json_response},
    assets::Database,
    ingest::{Failure, actor},
    pipeline::iso_now,
};

pub async fn require_owner(
    app: &App,
    peer: SocketAddr,
    headers: &HeaderMap,
) -> Result<(), Failure> {
    let actor = actor(app, peer, headers).await?;
    if actor.role != "owner" {
        return Err(Failure::Public(StatusCode::FORBIDDEN, "owner_required"));
    }
    Ok(())
}

fn user(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":row.get::<_,String>(0)?,
        "username":row.get::<_,String>(1)?,
        "displayName":row.get::<_,String>(2)?,
        "role":row.get::<_,String>(3)?,
        "createdAt":row.get::<_,String>(4)?,
    }))
}

pub async fn list_users(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        require_owner(&app, peer, &headers).await?;
        db_action(&app, |db| {
            let mut statement = db.prepare(
                "SELECT id,username,display_name,role,created_at
                FROM users ORDER BY role DESC,created_at ASC",
            )?;
            let users = statement
                .query_map([], user)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(json!({"users":users}))
        })
        .await
    }
    .await;
    json_response(result)
}

pub async fn create_user(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let result = async {
        require_owner(&app, peer, &headers).await?;
        let username = body["username"].as_str().unwrap_or_default();
        let display = body["displayName"].as_str().unwrap_or_default();
        if display.trim().is_empty() && username.trim().is_empty() {
            return Err(Failure::Public(
                StatusCode::BAD_REQUEST,
                "display_name_required",
            ));
        }
        let role = if body["role"] == "owner" {
            "owner"
        } else {
            "friend"
        };
        let username = if username.is_empty() {
            display
        } else {
            username
        }
        .to_owned();
        let display = if display.is_empty() {
            username.clone()
        } else {
            display.to_owned()
        };
        db_action(&app, move |db| insert_user(db, &username, &display, role)).await
    }
    .await;
    match result {
        Ok(data) => (StatusCode::CREATED, Json(data)).into_response(),
        Err(error) => error.response(),
    }
}

pub fn insert_user(
    db: &Connection,
    username: &str,
    display: &str,
    role: &str,
) -> Result<Value, Failure> {
    let id = Uuid::new_v4().to_string();
    let mut username = username
        .to_lowercase()
        .chars()
        .filter(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || "._-".contains(*ch))
        .take(32)
        .collect::<String>();
    if username.is_empty() {
        username = format!("user-{}", &id[..6]);
    }
    let display = if display.trim().is_empty() {
        &username
    } else {
        display.trim()
    };
    let now = iso_now();
    db.execute(
        "INSERT INTO users (id,username,display_name,role,created_at)
        VALUES (?1,?2,?3,?4,?5)",
        (&id, &username, display, role, &now),
    )?;
    Ok(json!({"id":id,"username":username,"displayName":display,"role":role,"createdAt":now}))
}

pub async fn list_devices(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let result =
        async {
            require_owner(&app, peer, &headers).await?;
            db_action(&app, |db| {
                let mut statement = db.prepare(
                    "SELECT d.id,d.user_id,d.name,d.platform,d.role,d.created_at,
                d.last_seen_at,d.revoked_at,u.display_name,u.username
                FROM devices d JOIN users u ON u.id=d.user_id
                ORDER BY d.revoked_at IS NOT NULL ASC, d.created_at DESC",
                )?;
                let devices = statement.query_map([], |row| Ok(json!({
                "id":row.get::<_,String>(0)?,"user_id":row.get::<_,String>(1)?,
                "name":row.get::<_,String>(2)?,"platform":row.get::<_,String>(3)?,
                "role":row.get::<_,String>(4)?,"created_at":row.get::<_,String>(5)?,
                "last_seen_at":row.get::<_,Option<String>>(6)?,
                "revoked_at":row.get::<_,Option<String>>(7)?,
                "display_name":row.get::<_,String>(8)?,"username":row.get::<_,String>(9)?,
            })))?.collect::<Result<Vec<_>, _>>()?;
                Ok(json!({"devices":devices}))
            })
            .await
        }
        .await;
    json_response(result)
}

pub async fn revoke_device(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RequestPath(id): RequestPath<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        require_owner(&app, peer, &headers).await?;
        let root = app.root.clone();
        db_action(&app, move |db| {
            let transaction = db.transaction()?;
            let changed = transaction.execute(
                "UPDATE devices SET revoked_at=?1
                WHERE id=?2 AND revoked_at IS NULL",
                (iso_now(), id),
            )?;
            if changed == 0 {
                return Err(Failure::Public(StatusCode::NOT_FOUND, "device_not_found"));
            }
            transaction.commit()?;
            export_devices(db, &root)?;
            Ok(json!({"ok":true}))
        })
        .await
    }
    .await;
    json_response(result)
}

pub fn export_devices(db: &mut Connection, root: &Path) -> Result<(), Failure> {
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    write_devices(&transaction, root)?;
    transaction.commit()?;
    Ok(())
}

fn write_devices(db: &Connection, root: &Path) -> Result<(), Failure> {
    let mut statement = db.prepare(
        "SELECT id,user_id,name,platform,role,token_hash,created_at,revoked_at
        FROM devices ORDER BY created_at ASC",
    )?;
    let devices = statement
        .query_map([], |row| {
            Ok(json!({
                "id":row.get::<_,String>(0)?,"userId":row.get::<_,String>(1)?,
                "name":row.get::<_,String>(2)?,"platform":row.get::<_,String>(3)?,
                "role":row.get::<_,String>(4)?,"tokenHash":row.get::<_,String>(5)?,
                "createdAt":row.get::<_,String>(6)?,"revokedAt":row.get::<_,Option<String>>(7)?,
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let tmp = root.join(format!(".devices.{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&tmp)?;
        write!(
            file,
            "{:#}",
            json!({"version":2,"updatedAt":iso_now(),"devices":devices})
        )?;
        file.sync_all()?;
        fs::rename(&tmp, root.join("devices.json"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result.map_err(|error: io::Error| error.into())
}

pub async fn issue_owner_token(
    database: Arc<Database>,
    root: PathBuf,
    arguments: &[String],
) -> Result<String, Failure> {
    let name = arguments
        .join(" ")
        .trim()
        .chars()
        .take(100)
        .collect::<String>();
    let name = if name.is_empty() {
        "Navegador do dono".to_owned()
    } else {
        name
    };
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| Failure::Internal)?;
    let token = hex::encode(random);
    let hash = hex::encode(Sha256::digest(token.as_bytes()));
    database.run(move |db| {
        Ok((|| {
            let tx = db.transaction()?;
            let owner: String = tx.query_row(
                "SELECT id FROM users WHERE role='owner' ORDER BY created_at ASC LIMIT 1",
                [],
                |row| row.get(0),
            )?;
            let id = Uuid::new_v4().to_string();
            tx.execute("INSERT INTO devices (id,user_id,name,platform,role,token_hash,created_at,last_seen_at)
                VALUES (?1,?2,?3,'web','owner',?4,?5,?5)",(&id,owner,name,hash,iso_now()))?;
            tx.commit()?;
            if let Err(error) = export_devices(db, &root) {
                db.execute("DELETE FROM devices WHERE id=?1",[&id])?;
                return Err(error);
            }
            Ok(())
        })())
    }).await??;
    Ok(token)
}
