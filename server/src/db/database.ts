import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { FototecaConfig, RedundancyAdapterKind } from "../config.js";

export type UserRole = "owner" | "friend";
export type SyncState = "local_only" | "synced_homelab" | "backed_up_gphotos";
export type MediaType = "image" | "video" | "live_photo";

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  created_at: string;
}

export interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  platform: string;
  role: UserRole;
  token_hash: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export interface AssetRow {
  id: string;
  owner_id: string;
  sha256: string;
  original_filename: string;
  mime_type: string;
  media_type: MediaType;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  taken_at: string;
  created_at: string;
  camera_make: string | null;
  camera_model: string | null;
  lens_model: string | null;
  iso: number | null;
  f_number: number | null;
  exposure_time: string | null;
  gps_lat: number | null;
  gps_lon: number | null;
  place_name: string | null;
  thumbhash_b64: string | null;
  original_rel_path: string;
  thumb_rel_path: string | null;
  preview_rel_path: string | null;
  stream_rel_path: string | null;
  hls_rel_path: string | null;
  live_video_rel_path: string | null;
  favorite: number;
  trashed_at: string | null;
  sync_state: SyncState;
  gphotos_media_id: string | null;
  gphotos_backed_up_at: string | null;
  gphotos_last_error: string | null;
  gphotos_attempts: number;
  gphotos_next_retry_at: string | null;
}

export interface AlbumRow {
  id: string;
  owner_id: string;
  title: string;
  description: string | null;
  cover_asset_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShareLinkRow {
  id: string;
  token_hash: string;
  token_preview: string;
  album_id: string | null;
  asset_id: string | null;
  created_by: string;
  title: string | null;
  allow_download: number;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface RedundancyConfigRow {
  id: number;
  enabled: number;
  adapter: RedundancyAdapterKind;
  dry_run: number;
  rclone_remote: string;
  rclone_dest_path: string;
  oauth_client_id: string;
  rate_limit_per_min: number;
  max_retries: number;
  batch_size: number;
  updated_at: string;
}

export interface RedundancyLogRow {
  id: number;
  asset_id: string | null;
  adapter: string;
  status: string;
  message: string;
  dry_run: number;
  created_at: string;
}

export interface UploadSessionRow {
  id: string;
  owner_id: string;
  sha256: string;
  filename: string;
  mime_type: string;
  total_bytes: number;
  received_bytes: number;
  chunk_size: number;
  taken_at: string | null;
  temp_path: string;
  status: string;
  created_at: string;
  expires_at: string;
}

export class FototecaDatabase {
  public readonly sqlite: DatabaseSync;
  public readonly dbPath: string;
  public readonly devicesJsonPath: string;

  constructor(private readonly config: FototecaConfig) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    this.dbPath = path.join(config.dataDir, "fototeca.sqlite");
    this.devicesJsonPath = path.join(config.dataDir, "devices.json");
    this.sqlite = new DatabaseSync(this.dbPath);
    this.migrate();
    this.ensureDefaultOwner();
    this.ensureRedundancyConfig();
    this.exportDevicesJsonAtomic();
  }

  private migrate(): void {
    this.sqlite.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;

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
    `);
  }

  private ensureDefaultOwner(): void {
    const existing = this.sqlite
      .prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1")
      .get() as { id: string } | undefined;
    if (!existing) {
      const now = new Date().toISOString();
      this.sqlite
        .prepare(
          "INSERT INTO users (id, username, display_name, role, created_at) VALUES (?, ?, ?, 'owner', ?)"
        )
        .run("owner-default", "owner", "Proprietário", now);
    }
  }

  private ensureRedundancyConfig(): void {
    const existing = this.sqlite.prepare("SELECT id FROM redundancy_config WHERE id = 1").get();
    if (!existing) {
      const r = this.config.redundancy;
      this.sqlite
        .prepare(
          `INSERT INTO redundancy_config (
            id, enabled, adapter, dry_run, rclone_remote, rclone_dest_path,
            oauth_client_id, rate_limit_per_min, max_retries, batch_size, updated_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          r.enabled ? 1 : 0,
          r.adapter,
          r.dryRun ? 1 : 0,
          r.rcloneRemote,
          r.rcloneDestPath,
          r.oauthClientId,
          r.rateLimitPerMin,
          r.maxRetries,
          r.batchSize,
          new Date().toISOString()
        );
    }
  }

  public getDefaultOwner(): UserRow {
    const row = this.sqlite
      .prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY created_at ASC LIMIT 1")
      .get() as unknown as UserRow;
    return { ...row };
  }

  public getUserById(id: string): UserRow | undefined {
    const row = this.sqlite.prepare("SELECT * FROM users WHERE id = ?").get(id) as unknown as UserRow | undefined;
    return row ? { ...row } : undefined;
  }

  public listUsers(): UserRow[] {
    const rows = this.sqlite.prepare("SELECT * FROM users ORDER BY role DESC, created_at ASC").all() as unknown as UserRow[];
    return rows.map((r) => ({ ...r }));
  }

  public createUser(username: string, displayName: string, role: UserRole): UserRow {
    const id = randomUUID();
    const now = new Date().toISOString();
    const cleanUsername = username.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32) || `user-${id.slice(0, 6)}`;
    this.sqlite
      .prepare("INSERT INTO users (id, username, display_name, role, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, cleanUsername, displayName.trim() || cleanUsername, role, now);
    return this.getUserById(id)!;
  }

  public createDevice(params: {
    userId: string;
    name: string;
    platform: string;
    role: UserRole;
    tokenHash: string;
  }): DeviceRow {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.sqlite
      .prepare(
        `INSERT INTO devices (id, user_id, name, platform, role, token_hash, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, params.userId, params.name, params.platform, params.role, params.tokenHash, now, now);
    this.exportDevicesJsonAtomic();
    return this.getDeviceById(id)!;
  }

  public getDeviceById(id: string): DeviceRow | undefined {
    const row = this.sqlite.prepare("SELECT * FROM devices WHERE id = ?").get(id) as unknown as DeviceRow | undefined;
    return row ? { ...row } : undefined;
  }

  public findActiveDeviceByTokenHash(tokenHash: string): (DeviceRow & { user: UserRow }) | undefined {
    const row = this.sqlite
      .prepare("SELECT * FROM devices WHERE token_hash = ? AND revoked_at IS NULL")
      .get(tokenHash) as unknown as DeviceRow | undefined;
    if (!row) return undefined;
    const user = this.getUserById(row.user_id);
    if (!user) return undefined;
    this.sqlite
      .prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
      .run(new Date().toISOString(), row.id);
    return { ...row, user };
  }

  public listDevices(): Array<Omit<DeviceRow, "token_hash"> & { display_name: string; username: string }> {
    const rows = this.sqlite
      .prepare(
        `SELECT d.id, d.user_id, d.name, d.platform, d.role, d.created_at, d.last_seen_at, d.revoked_at,
                u.display_name, u.username
         FROM devices d
         JOIN users u ON u.id = d.user_id
         ORDER BY d.revoked_at IS NOT NULL ASC, d.created_at DESC`
      )
      .all() as unknown as Array<Omit<DeviceRow, "token_hash"> & { display_name: string; username: string }>;
    return rows.map((r) => ({ ...r }));
  }

  public revokeDevice(deviceId: string): boolean {
    const res = this.sqlite
      .prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), deviceId);
    if (res.changes > 0) {
      this.exportDevicesJsonAtomic();
      return true;
    }
    return false;
  }

  /**
   * Mirrors active device token hashes to `devices.json` (mode 0600, atomic rename)
   * per Suite Pairing v2 specification (`docs/pairing-protocol.md`).
   */
  public exportDevicesJsonAtomic(): void {
    const rows = this.sqlite
      .prepare(
        "SELECT id, user_id, name, platform, role, token_hash, created_at, revoked_at FROM devices ORDER BY created_at ASC"
      )
      .all() as unknown as DeviceRow[];
    const payload = JSON.stringify(
      {
        version: 2,
        updatedAt: new Date().toISOString(),
        devices: rows.map((r) => ({
          id: r.id,
          userId: r.user_id,
          name: r.name,
          platform: r.platform,
          role: r.role,
          tokenHash: r.token_hash,
          createdAt: r.created_at,
          revokedAt: r.revoked_at,
        })),
      },
      null,
      2
    );
    const tmpPath = `${this.devicesJsonPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.devicesJsonPath);
  }

  public getRedundancyConfig(): RedundancyConfigRow {
    const row = this.sqlite
      .prepare("SELECT * FROM redundancy_config WHERE id = 1")
      .get() as unknown as RedundancyConfigRow;
    return { ...row };
  }

  public updateRedundancyConfig(patch: Partial<{
    enabled: boolean;
    adapter: RedundancyAdapterKind;
    dryRun: boolean;
    rcloneRemote: string;
    rcloneDestPath: string;
    oauthClientId: string;
    rateLimitPerMin: number;
    maxRetries: number;
    batchSize: number;
  }>): RedundancyConfigRow {
    const current = this.getRedundancyConfig();
    const next = {
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : current.enabled,
      adapter: patch.adapter ?? current.adapter,
      dry_run: patch.dryRun !== undefined ? (patch.dryRun ? 1 : 0) : current.dry_run,
      rclone_remote: patch.rcloneRemote ?? current.rclone_remote,
      rclone_dest_path: patch.rcloneDestPath ?? current.rclone_dest_path,
      oauth_client_id: patch.oauthClientId ?? current.oauth_client_id,
      rate_limit_per_min: patch.rateLimitPerMin ?? current.rate_limit_per_min,
      max_retries: patch.maxRetries ?? current.max_retries,
      batch_size: patch.batchSize ?? current.batch_size,
      updated_at: new Date().toISOString(),
    };
    this.sqlite
      .prepare(
        `UPDATE redundancy_config SET
          enabled = ?, adapter = ?, dry_run = ?, rclone_remote = ?, rclone_dest_path = ?,
          oauth_client_id = ?, rate_limit_per_min = ?, max_retries = ?, batch_size = ?, updated_at = ?
         WHERE id = 1`
      )
      .run(
        next.enabled,
        next.adapter,
        next.dry_run,
        next.rclone_remote,
        next.rclone_dest_path,
        next.oauth_client_id,
        next.rate_limit_per_min,
        next.max_retries,
        next.batch_size,
        next.updated_at
      );
    return this.getRedundancyConfig();
  }

  public addRedundancyLog(entry: {
    assetId?: string | null;
    adapter: string;
    status: string;
    message: string;
    dryRun: boolean;
  }): void {
    this.sqlite
      .prepare(
        `INSERT INTO redundancy_logs (asset_id, adapter, status, message, dry_run, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.assetId ?? null,
        entry.adapter,
        entry.status,
        entry.message,
        entry.dryRun ? 1 : 0,
        new Date().toISOString()
      );
  }

  public listRedundancyLogs(limit = 50): RedundancyLogRow[] {
    const rows = this.sqlite
      .prepare("SELECT * FROM redundancy_logs ORDER BY id DESC LIMIT ?")
      .all(limit) as unknown as RedundancyLogRow[];
    return rows.map((r) => ({ ...r }));
  }

  public close(): void {
    this.sqlite.close();
  }
}
