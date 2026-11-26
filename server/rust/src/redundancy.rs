mod providers;

use std::{
    collections::VecDeque,
    env,
    net::SocketAddr,
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{ConnectInfo, State},
    http::HeaderMap,
    response::Response,
};
use chrono::{SecondsFormat, Utc};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tokio::sync::{Mutex, oneshot};

use crate::{
    App, admin,
    albums::{db_action, json_response},
    ingest::{self, Failure},
    pipeline::iso_now,
};

#[derive(Clone)]
struct Config {
    enabled: i64,
    adapter: String,
    dry_run: i64,
    remote: String,
    dest: String,
    client_id: String,
    rate: i64,
    max_retries: i64,
    batch: i64,
    updated: String,
}

impl Config {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        db.query_row(
            "SELECT enabled,adapter,dry_run,rclone_remote,rclone_dest_path,oauth_client_id,
            rate_limit_per_min,max_retries,batch_size,updated_at FROM redundancy_config WHERE id=1",
            [],
            |row| {
                Ok(Self {
                    enabled: row.get(0)?,
                    adapter: row.get(1)?,
                    dry_run: row.get(2)?,
                    remote: row.get(3)?,
                    dest: row.get(4)?,
                    client_id: row.get(5)?,
                    rate: row.get(6)?,
                    max_retries: row.get(7)?,
                    batch: row.get(8)?,
                    updated: row.get(9)?,
                })
            },
        )
    }

    fn output(&self) -> Value {
        json!({"id":1,"enabled":self.enabled,"adapter":self.adapter,"dry_run":self.dry_run,
            "rclone_remote":self.remote,"rclone_dest_path":self.dest,"oauth_client_id":self.client_id,
            "rate_limit_per_min":self.rate,"max_retries":self.max_retries,"batch_size":self.batch,
            "updated_at":self.updated})
    }

    fn patch(self, db: &mut Connection, body: Value) -> rusqlite::Result<Self> {
        let adapter = body["adapter"]
            .as_str()
            .filter(|value| matches!(*value, "dry_run" | "rclone" | "gphotos_oauth"));
        db.execute("UPDATE redundancy_config SET enabled=?1,adapter=?2,dry_run=?3,rclone_remote=?4,
            rclone_dest_path=?5,oauth_client_id=?6,rate_limit_per_min=?7,max_retries=?8,batch_size=?9,
            updated_at=?10 WHERE id=1", params![
            body["enabled"].as_bool().map(i64::from).unwrap_or(self.enabled),
            adapter.unwrap_or(&self.adapter),
            body["dryRun"].as_bool().map(i64::from).unwrap_or(self.dry_run),
            body["rcloneRemote"].as_str().unwrap_or(&self.remote),
            body["rcloneDestPath"].as_str().unwrap_or(&self.dest),
            body["oauthClientId"].as_str().unwrap_or(&self.client_id),
            body["rateLimitPerMin"].as_i64().unwrap_or(self.rate),
            body["maxRetries"].as_i64().unwrap_or(self.max_retries),
            body["batchSize"].as_i64().unwrap_or(self.batch), iso_now(),
        ])?;
        Self::read(db)
    }

    fn mode(&self) -> &str {
        match self.adapter.as_str() {
            "rclone" | "gphotos_oauth" => &self.adapter,
            _ => "dry_run",
        }
    }

    fn simulate(&self) -> bool {
        self.dry_run == 1 || self.mode() == "dry_run"
    }
}

struct Candidate {
    id: String,
    sha: String,
    filename: String,
    mime: String,
    media: String,
    size: i64,
    taken: String,
    relative: String,
    attempts: i64,
}

pub struct Worker {
    provider: providers::Providers,
    cycle: Mutex<()>,
    progress: StdMutex<Progress>,
}

#[derive(Default)]
struct Progress {
    last_cycle: Option<String>,
    summary: Option<Value>,
    dispatch: VecDeque<Instant>,
}

impl Worker {
    pub fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            provider: providers::Providers::new()?,
            cycle: Mutex::new(()),
            progress: StdMutex::default(),
        })
    }

    pub async fn wait_idle(&self) {
        drop(self.cycle.lock().await);
    }

    fn progress(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn record(&self, summary: Value) -> Value {
        let mut progress = self.progress();
        progress.last_cycle = Some(iso_now());
        progress.summary = Some(summary.clone());
        summary
    }

    fn rate_limited(&self, limit: i64) -> bool {
        let mut progress = self.progress();
        let now = Instant::now();
        while progress
            .dispatch
            .front()
            .is_some_and(|time| now.duration_since(*time) >= Duration::from_secs(60))
        {
            progress.dispatch.pop_front();
        }
        progress.dispatch.len() as i64 >= limit.max(1)
    }

    async fn status(&self, app: &App) -> Result<Value, Failure> {
        let cfg = config(app).await?;
        let readiness = self.provider.readiness(&cfg).await;
        let running = self.cycle.try_lock().is_err();
        let (last_cycle, summary) = {
            let progress = self.progress();
            (progress.last_cycle.clone(), progress.summary.clone())
        };
        let max_retries = cfg.max_retries;
        let (counts, logs) = db_action(app, move |db| {
            let counts = db.query_row("SELECT COUNT(*),
               COUNT(*) FILTER(WHERE sync_state='local_only'), COUNT(*) FILTER(WHERE sync_state='synced_homelab'),
               COUNT(*) FILTER(WHERE sync_state='backed_up_gphotos'),
               COUNT(*) FILTER(WHERE sync_state='synced_homelab' AND gphotos_last_error IS NOT NULL AND gphotos_attempts<?1),
               COUNT(*) FILTER(WHERE sync_state='synced_homelab' AND gphotos_attempts>=?1)
               FROM assets WHERE trashed_at IS NULL",[max_retries], |row| Ok(json!({
                   "total":row.get::<_,i64>(0)?,"localOnly":row.get::<_,i64>(1)?,"syncedHomelab":row.get::<_,i64>(2)?,
                   "backedUpGphotos":row.get::<_,i64>(3)?,"failedPendingRetry":row.get::<_,i64>(4)?,"failedExhausted":row.get::<_,i64>(5)?,
               })))?;
            let mut stmt = db.prepare("SELECT id,asset_id,adapter,status,message,dry_run,created_at
                FROM redundancy_logs ORDER BY id DESC LIMIT 40")?;
            let logs = stmt.query_map([], |row| Ok(json!({
                "id":row.get::<_,i64>(0)?,"asset_id":row.get::<_,Option<String>>(1)?,
                "adapter":row.get::<_,String>(2)?,"status":row.get::<_,String>(3)?,"message":row.get::<_,String>(4)?,
                "dry_run":row.get::<_,i64>(5)?,"created_at":row.get::<_,String>(6)?,
            })))?.collect::<Result<Vec<_>,_>>()?;
            Ok((counts, logs))
        }).await?;
        Ok(
            json!({"config":cfg.output(),"readiness":readiness,"running":running,
            "lastCycleAt":last_cycle,"lastSummary":summary,"counts":counts,"recentLogs":logs}),
        )
    }

    async fn run(&self, app: &App, manual: bool) -> Result<Value, Failure> {
        let cfg = config(app).await?;
        let Ok(_cycle) = self.cycle.try_lock() else {
            return Ok(skipped(&cfg, "already_running"));
        };
        if !manual && cfg.enabled != 1 {
            return Ok(skipped(&cfg, "disabled"));
        }
        let dry_run = cfg.simulate();
        if !dry_run {
            let readiness = self.provider.readiness(&cfg).await;
            if readiness["ready"] == false {
                let reason = readiness["reason"]
                    .as_str()
                    .unwrap_or("adapter_not_ready")
                    .to_owned();
                log(app, &cfg, "skipped", reason.clone()).await?;
                return Ok(self.record(skipped(&cfg, &reason)));
            }
        }

        let retries = cfg.max_retries;
        let batch = cfg.batch.max(0);
        let items = db_action(app, move |db| {
            let mut stmt = db.prepare("SELECT id,sha256,original_filename,mime_type,media_type,size_bytes,
                taken_at,original_rel_path,gphotos_attempts FROM assets
                WHERE trashed_at IS NULL AND sync_state='synced_homelab' AND gphotos_attempts<?1
                AND (gphotos_next_retry_at IS NULL OR gphotos_next_retry_at<=?2) ORDER BY taken_at ASC LIMIT ?3")?;
            Ok(stmt.query_map((retries, iso_now(), batch), |row| Ok(Candidate {
                id: row.get(0)?, sha: row.get(1)?, filename: row.get(2)?, mime: row.get(3)?,
                media: row.get(4)?, size: row.get(5)?, taken: row.get(6)?,
                relative: row.get(7)?, attempts: row.get(8)?,
            }))?.collect::<Result<Vec<_>,_>>()?)
        }).await?;
        let (mut processed, mut succeeded, mut failed) = (0, 0, 0);
        for asset in items {
            if self.rate_limited(cfg.rate) {
                log(
                    app,
                    &cfg,
                    "rate_limited",
                    format!(
                        "Limite de taxa ({}/min) atingido; restante adiado para o próximo ciclo.",
                        cfg.rate
                    ),
                )
                .await?;
                break;
            }
            let verified =
                ingest::verify(app.root.clone(), asset.relative.clone(), asset.sha.clone()).await;
            let attempt = if verified {
                let root = app.root.clone();
                let relative = asset.relative.clone();
                let path = tokio::task::spawn_blocking(move || {
                    crate::storage::safe_existing(&root, relative.as_ref())
                })
                .await
                .map_err(|_| Failure::Internal)?;
                match path {
                    Ok(path) => {
                        self.progress().dispatch.push_back(Instant::now());
                        self.provider.upload(&cfg, &asset, &path).await
                    }
                    Err(_) => Err(providers::UploadError::integrity()),
                }
            } else {
                Err(providers::UploadError::integrity())
            };
            processed += 1;
            if attempt.is_ok() {
                succeeded += 1;
            } else {
                failed += 1;
            }
            save_result(app, &cfg, asset, attempt).await?;
        }
        Ok(self.record(
            json!({"ran":true,"processed":processed,"succeeded":succeeded,
            "failed":failed,"dryRun":dry_run,"adapter":cfg.mode()}),
        ))
    }
}

async fn config(app: &App) -> Result<Config, Failure> {
    db_action(app, |db| Ok(Config::read(db)?)).await
}

fn skipped(cfg: &Config, why: &str) -> Value {
    json!({"ran":false,"reason":why,"processed":0,"succeeded":0,"failed":0,
        "dryRun":cfg.simulate(),"adapter":cfg.mode()})
}

async fn log(
    app: &App,
    cfg: &Config,
    status: &'static str,
    message: String,
) -> Result<(), Failure> {
    let dry = cfg.simulate();
    let adapter = cfg.mode().to_owned();
    db_action(app, move |db| {
        db.execute(
            "INSERT INTO redundancy_logs (asset_id,adapter,status,message,dry_run,created_at)
            VALUES (NULL,?1,?2,?3,?4,?5)",
            (adapter, status, message, dry, iso_now()),
        )?;
        Ok(())
    })
    .await
}

async fn save_result(
    app: &App,
    cfg: &Config,
    asset: Candidate,
    result: providers::UploadResult,
) -> Result<(), Failure> {
    let dry = cfg.simulate();
    let kind = cfg.mode().to_owned();
    let max = cfg.max_retries;
    db_action(app, move |db| {
        let tx = db.transaction()?;
        let now = iso_now();
        let (status, message) = match result {
            Ok((remote, message)) => {
                if !dry {
                    tx.execute("UPDATE assets SET sync_state='backed_up_gphotos',gphotos_media_id=?1,gphotos_backed_up_at=?2,
                        gphotos_last_error=NULL,gphotos_next_retry_at=NULL WHERE id=?3", (remote,&now,&asset.id))?;
                }
                (if dry {"dry_run_ok"} else {"backed_up"}, message)
            }
            Err(error) => {
                if !dry {
                    let attempts = if error.retry {asset.attempts.saturating_add(1)} else {max};
                    let delay = 30_i64 * (1i64 << attempts.saturating_sub(1).clamp(0,7));
                    let next = error.retry.then(|| (Utc::now() + chrono::Duration::seconds(delay.min(3600)))
                        .to_rfc3339_opts(SecondsFormat::Millis,true));
                    tx.execute("UPDATE assets SET gphotos_attempts=?1,gphotos_last_error=?2,gphotos_next_retry_at=?3
                        WHERE id=?4", (attempts,&error.message,next,&asset.id))?;
                }
                ("error",error.message)
            }
        };
        tx.execute("INSERT INTO redundancy_logs (asset_id,adapter,status,message,dry_run,created_at)
            VALUES (?1,?2,?3,?4,?5,?6)", (asset.id,kind,status,message,dry,now))?;
        tx.commit()?;
        Ok(())
    }).await
}

pub fn start(app: Arc<App>, mut stop: oneshot::Receiver<()>) -> tokio::task::JoinHandle<()> {
    let milliseconds = env::var("FOTOTECA_GPHOTOS_POLL_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value >= 500)
        .unwrap_or(30_000);
    let duration = Duration::from_millis(milliseconds);
    tokio::spawn(async move {
        let mut interval =
            tokio::time::interval_at(tokio::time::Instant::now() + duration, duration);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = &mut stop => return,
                _ = interval.tick() => {},
            }
            if let Err(error) = app.redundancy.run(&app, false).await {
                eprintln!("Revela redundancy cycle error: {error:?}");
            }
        }
    })
}

pub async fn status(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            app.redundancy.status(&app).await
        }
        .await,
    )
}

pub async fn patch(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            let updated = db_action(&app, move |db| {
                Ok(Config::read(db)?.patch(db, body.map_or(Value::Null, |Json(v)| v))?)
            })
            .await?;
            Ok(json!({"config":updated.output(),"status":app.redundancy.status(&app).await?}))
        }
        .await,
    )
}

pub async fn run(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            // Let a started cycle finish even if the administrative HTTP client disconnects.
            tokio::spawn(async move {
                let summary = app.redundancy.run(&app, true).await?;
                Ok(json!({"summary":summary,"status":app.redundancy.status(&app).await?}))
            })
            .await
            .map_err(|_| Failure::Internal)?
        }
        .await,
    )
}

pub async fn retry_failed(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    json_response(
        async {
            admin::require_owner(&app, peer, &headers).await?;
            let reset_count = db_action(&app, |db| {
                Ok(db.execute(
                    "UPDATE assets SET gphotos_attempts=0,
            gphotos_next_retry_at=NULL,gphotos_last_error=NULL WHERE sync_state='synced_homelab'
            AND (gphotos_last_error IS NOT NULL OR gphotos_attempts>0)",
                    [],
                )?)
            })
            .await?;
            Ok(json!({"ok":true,"resetCount":reset_count}))
        }
        .await,
    )
}
