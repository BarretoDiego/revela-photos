import type { FototecaConfig } from "../config.js";
import type { AssetRow, FototecaDatabase } from "../db/database.js";
import type { MediaStorage } from "../media/storage.js";
import { DryRunRedundancyAdapter, GooglePhotosOAuthAdapter } from "./gphotos-oauth-adapter.js";
import { RcloneGooglePhotosAdapter } from "./rclone-adapter.js";
import type { AdapterReadiness, RedundancyAdapter } from "./types.js";

export interface RedundancyCycleSummary {
  ran: boolean;
  reason?: string;
  processed: number;
  succeeded: number;
  failed: number;
  dryRun: boolean;
  adapter: string;
}

export class RedundancyWorker {
  private readonly adapters: Map<string, RedundancyAdapter>;
  private timer: NodeJS.Timeout | null = null;
  private activeCycle: Promise<RedundancyCycleSummary> | null = null;
  private lastCycleAt: string | null = null;
  private lastSummary: RedundancyCycleSummary | null = null;
  private recentDispatchTimestamps: number[] = [];

  constructor(
    private readonly config: FototecaConfig,
    private readonly db: FototecaDatabase,
    private readonly storage: MediaStorage,
    customAdapters?: RedundancyAdapter[]
  ) {
    this.adapters = new Map<string, RedundancyAdapter>([
      ["dry_run", new DryRunRedundancyAdapter()],
      ["rclone", new RcloneGooglePhotosAdapter()],
      ["gphotos_oauth", new GooglePhotosOAuthAdapter(config.redundancy)],
    ]);
    if (customAdapters) {
      for (const adapter of customAdapters) {
        this.adapters.set(adapter.kind, adapter);
      }
    }
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runCycle(false).catch((error) => console.error("Fototeca redundancy cycle failed", error));
    }, this.config.redundancy.pollIntervalMs);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.activeCycle?.catch(() => undefined);
  }

  private getAdapter(kind: string): RedundancyAdapter {
    return this.adapters.get(kind) ?? this.adapters.get("dry_run")!;
  }

  private canDispatch(rateLimitPerMin: number): boolean {
    const cutoff = Date.now() - 60_000;
    this.recentDispatchTimestamps = this.recentDispatchTimestamps.filter((ts) => ts > cutoff);
    return this.recentDispatchTimestamps.length < Math.max(1, rateLimitPerMin);
  }

  public async getStatus(): Promise<{
    config: ReturnType<FototecaDatabase["getRedundancyConfig"]>;
    readiness: AdapterReadiness;
    running: boolean;
    lastCycleAt: string | null;
    lastSummary: RedundancyCycleSummary | null;
    counts: {
      total: number;
      localOnly: number;
      syncedHomelab: number;
      backedUpGphotos: number;
      failedPendingRetry: number;
      failedExhausted: number;
    };
    recentLogs: ReturnType<FototecaDatabase["listRedundancyLogs"]>;
  }> {
    const cfg = this.db.getRedundancyConfig();
    const adapter = this.getAdapter(cfg.adapter);
    const readiness = await adapter.checkReady(cfg);

    const rows = this.db.sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN sync_state = 'local_only' THEN 1 ELSE 0 END) AS localOnly,
           SUM(CASE WHEN sync_state = 'synced_homelab' THEN 1 ELSE 0 END) AS syncedHomelab,
           SUM(CASE WHEN sync_state = 'backed_up_gphotos' THEN 1 ELSE 0 END) AS backedUpGphotos,
           SUM(CASE WHEN sync_state = 'synced_homelab' AND gphotos_last_error IS NOT NULL AND gphotos_attempts < ? THEN 1 ELSE 0 END) AS failedPendingRetry,
           SUM(CASE WHEN sync_state = 'synced_homelab' AND gphotos_attempts >= ? THEN 1 ELSE 0 END) AS failedExhausted
         FROM assets
         WHERE trashed_at IS NULL`
      )
      .get(cfg.max_retries, cfg.max_retries) as Record<string, number | null>;

    return {
      config: cfg,
      readiness,
      running: this.activeCycle !== null,
      lastCycleAt: this.lastCycleAt,
      lastSummary: this.lastSummary,
      counts: {
        total: Number(rows.total ?? 0),
        localOnly: Number(rows.localOnly ?? 0),
        syncedHomelab: Number(rows.syncedHomelab ?? 0),
        backedUpGphotos: Number(rows.backedUpGphotos ?? 0),
        failedPendingRetry: Number(rows.failedPendingRetry ?? 0),
        failedExhausted: Number(rows.failedExhausted ?? 0),
      },
      recentLogs: this.db.listRedundancyLogs(40),
    };
  }

  public retryFailed(): number {
    const res = this.db.sqlite
      .prepare(
        `UPDATE assets
         SET gphotos_attempts = 0, gphotos_next_retry_at = NULL, gphotos_last_error = NULL
         WHERE sync_state = 'synced_homelab' AND (gphotos_last_error IS NOT NULL OR gphotos_attempts > 0)`
      )
      .run();
    return Number(res.changes);
  }

  public async runCycle(manualTrigger = false): Promise<RedundancyCycleSummary> {
    const cfg = this.db.getRedundancyConfig();
    const dryRun = cfg.dry_run === 1 || cfg.adapter === "dry_run";
    const adapter = this.getAdapter(cfg.adapter);

    if (this.activeCycle) {
      return { ran: false, reason: "already_running", processed: 0, succeeded: 0, failed: 0, dryRun, adapter: adapter.kind };
    }
    if (!manualTrigger && cfg.enabled !== 1) {
      return { ran: false, reason: "disabled", processed: 0, succeeded: 0, failed: 0, dryRun, adapter: adapter.kind };
    }

    this.activeCycle = this.processCycle(cfg, adapter, dryRun);
    try {
      return await this.activeCycle;
    } finally {
      this.activeCycle = null;
    }
  }

  private async processCycle(
    cfg: ReturnType<FototecaDatabase["getRedundancyConfig"]>,
    adapter: RedundancyAdapter,
    dryRun: boolean,
  ): Promise<RedundancyCycleSummary> {
    let processed = 0;
    let succeeded = 0;
    let failed = 0;

    if (!dryRun) {
      const readiness = await adapter.checkReady(cfg);
      if (!readiness.ready) {
        this.db.addRedundancyLog({
          adapter: adapter.kind,
          status: "skipped",
          message: readiness.reason ?? "Adaptador não está pronto.",
          dryRun,
        });
        const summary: RedundancyCycleSummary = {
          ran: false,
          reason: readiness.reason ?? "adapter_not_ready",
          processed: 0,
          succeeded: 0,
          failed: 0,
          dryRun,
          adapter: adapter.kind,
        };
        this.lastCycleAt = new Date().toISOString();
        this.lastSummary = summary;
        return summary;
      }
    }

    const nowIso = new Date().toISOString();
    const candidates = this.db.sqlite
      .prepare(
        `SELECT * FROM assets
         WHERE trashed_at IS NULL
           AND sync_state = 'synced_homelab'
           AND gphotos_attempts < ?
           AND (gphotos_next_retry_at IS NULL OR gphotos_next_retry_at <= ?)
         ORDER BY taken_at ASC
         LIMIT ?`
      )
      .all(cfg.max_retries, nowIso, cfg.batch_size) as unknown as AssetRow[];

    for (const asset of candidates) {
      if (!this.canDispatch(cfg.rate_limit_per_min)) {
        this.db.addRedundancyLog({
          adapter: adapter.kind,
          status: "rate_limited",
          message: `Limite de taxa (${cfg.rate_limit_per_min}/min) atingido; restante adiado para o próximo ciclo.`,
          dryRun,
        });
        break;
      }

      const originalFilePath = this.storage.resolveRelPath(asset.original_rel_path);
      if (!await this.storage.verifyOriginalIntegrity(asset.original_rel_path, asset.sha256)) {
        const message = "Arquivo original ausente ou com SHA-256 divergente.";
        if (!dryRun) this.markFailure(asset, message, false, cfg.max_retries);
        this.db.addRedundancyLog({ assetId: asset.id, adapter: adapter.kind, status: "error", message, dryRun });
        failed += 1;
        processed += 1;
        continue;
      }

      this.recentDispatchTimestamps.push(Date.now());
      processed += 1;

      const result = await adapter.uploadAsset({
        asset,
        originalFilePath,
        config: cfg,
        dryRun,
      });

      if (result.ok) {
        succeeded += 1;
        if (!dryRun) {
          this.db.sqlite
            .prepare(
              `UPDATE assets
               SET sync_state = 'backed_up_gphotos',
                   gphotos_media_id = ?,
                   gphotos_backed_up_at = ?,
                   gphotos_last_error = NULL,
                   gphotos_next_retry_at = NULL
               WHERE id = ?`
            )
            .run(result.remoteId ?? null, new Date().toISOString(), asset.id);
        }

        this.db.addRedundancyLog({
          assetId: asset.id,
          adapter: adapter.kind,
          status: dryRun ? "dry_run_ok" : "backed_up",
          message: result.message,
          dryRun,
        });
      } else {
        failed += 1;
        if (!dryRun) this.markFailure(asset, result.message, result.retryable !== false, cfg.max_retries);
        this.db.addRedundancyLog({
          assetId: asset.id,
          adapter: adapter.kind,
          status: "error",
          message: result.message,
          dryRun,
        });
      }
    }

    const summary: RedundancyCycleSummary = {
      ran: true,
      processed,
      succeeded,
      failed,
      dryRun,
      adapter: adapter.kind,
    };
    this.lastCycleAt = new Date().toISOString();
    this.lastSummary = summary;
    return summary;
  }

  private markFailure(asset: AssetRow, message: string, retryable: boolean, maxRetries: number): void {
    const attempts = retryable ? asset.gphotos_attempts + 1 : maxRetries;
    // Exponential backoff: 30s, 60s, 120s, 240s, capped at 1h
    const delayMs = Math.min(3_600_000, 30_000 * 2 ** (attempts - 1));
    const nextRetry = retryable ? new Date(Date.now() + delayMs).toISOString() : null;
    this.db.sqlite
      .prepare(
        `UPDATE assets
         SET gphotos_attempts = ?, gphotos_last_error = ?, gphotos_next_retry_at = ?
         WHERE id = ?`
      )
      .run(attempts, message, nextRetry, asset.id);
  }
}
