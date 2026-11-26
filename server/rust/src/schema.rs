use std::env;

use rusqlite::{Connection, TransactionBehavior, params};

use crate::pipeline::iso_now;

pub fn initialize(db: &mut Connection) -> rusqlite::Result<()> {
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    transaction.execute_batch(include_str!("schema.sql"))?;
    transaction.execute(
        "INSERT INTO users (id,username,display_name,role,created_at)
         SELECT 'owner-default','owner','Proprietário','owner',?1
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE role='owner')",
        [iso_now()],
    )?;
    let adapter = setting("FOTOTECA_GPHOTOS_ADAPTER", "dry_run");
    let adapter = match adapter.trim() {
        "rclone" => "rclone",
        "gphotos_oauth" => "gphotos_oauth",
        _ => "dry_run",
    };
    transaction.execute(
        "INSERT OR IGNORE INTO redundancy_config (id,enabled,adapter,dry_run,rclone_remote,
         rclone_dest_path,oauth_client_id,rate_limit_per_min,max_retries,batch_size,updated_at)
         VALUES (1,?1,?2,?3,?4,?5,?6,?7,5,10,?8)",
        params![
            flag("FOTOTECA_GPHOTOS_ENABLED", false),
            adapter,
            flag("FOTOTECA_GPHOTOS_DRY_RUN", true),
            setting("FOTOTECA_GPHOTOS_RCLONE_REMOTE", "gphotos:album"),
            setting("FOTOTECA_GPHOTOS_RCLONE_PATH", "Fototeca"),
            setting("FOTOTECA_GPHOTOS_OAUTH_CLIENT_ID", ""),
            env::var("FOTOTECA_GPHOTOS_RATE_LIMIT_PER_MIN")
                .ok()
                .and_then(|value| value.trim().parse::<i64>().ok())
                .filter(|value| *value > 0)
                .unwrap_or(20),
            iso_now(),
        ],
    )?;
    transaction.commit()
}

fn setting(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default.to_owned())
}

pub fn flag(key: &str, default: bool) -> bool {
    env::var(key)
        .ok()
        .filter(|value| !value.is_empty())
        .map_or(default, |value| {
            matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes")
        })
}
