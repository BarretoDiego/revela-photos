CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'friend')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'friend')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video', 'live_photo')),
  size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_sec REAL,
  taken_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  camera_make TEXT,
  camera_model TEXT,
  lens_model TEXT,
  iso INTEGER,
  f_number REAL,
  exposure_time TEXT,
  gps_lat REAL,
  gps_lon REAL,
  place_name TEXT,
  thumbhash_b64 TEXT,
  original_rel_path TEXT NOT NULL,
  thumb_rel_path TEXT,
  preview_rel_path TEXT,
  stream_rel_path TEXT,
  hls_rel_path TEXT,
  live_video_rel_path TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  trashed_at TEXT,
  sync_state TEXT NOT NULL DEFAULT 'synced_homelab' CHECK (sync_state IN ('local_only', 'synced_homelab', 'backed_up_gphotos')),
  gphotos_media_id TEXT,
  gphotos_backed_up_at TEXT,
  gphotos_last_error TEXT,
  gphotos_attempts INTEGER NOT NULL DEFAULT 0,
  gphotos_next_retry_at TEXT,
  UNIQUE(owner_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_assets_taken_at ON assets(taken_at DESC);
CREATE INDEX IF NOT EXISTS idx_assets_sha256 ON assets(sha256);
CREATE INDEX IF NOT EXISTS idx_assets_sync_state ON assets(sync_state, gphotos_next_retry_at);
CREATE INDEX IF NOT EXISTS idx_assets_gps ON assets(gps_lat, gps_lon);
UPDATE assets SET sync_state = 'synced_homelab', gphotos_media_id = NULL, gphotos_backed_up_at = NULL
WHERE sync_state = 'backed_up_gphotos' AND gphotos_media_id LIKE 'dryrun:%';


CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  received_bytes INTEGER NOT NULL DEFAULT 0,
  chunk_size INTEGER NOT NULL DEFAULT 2097152,
  taken_at TEXT,
  temp_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  cover_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS album_assets (
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  added_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (album_id, asset_id)
);

CREATE TABLE IF NOT EXISTS album_members (
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL DEFAULT 'view' CHECK (permission IN ('view', 'contribute')),
  invited_at TEXT NOT NULL,
  PRIMARY KEY (album_id, user_id)
);

CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_preview TEXT NOT NULL,
  album_id TEXT REFERENCES albums(id) ON DELETE CASCADE,
  asset_id TEXT REFERENCES assets(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT,
  allow_download INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redundancy_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  adapter TEXT NOT NULL DEFAULT 'dry_run',
  dry_run INTEGER NOT NULL DEFAULT 1,
  rclone_remote TEXT NOT NULL DEFAULT 'gphotos:album',
  rclone_dest_path TEXT NOT NULL DEFAULT 'Fototeca',
  oauth_client_id TEXT NOT NULL DEFAULT '',
  rate_limit_per_min INTEGER NOT NULL DEFAULT 20,
  max_retries INTEGER NOT NULL DEFAULT 5,
  batch_size INTEGER NOT NULL DEFAULT 10,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redundancy_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
  adapter TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
