import path from "node:path";
import { fileURLToPath } from "node:url";

export type RedundancyAdapterKind = "dry_run" | "rclone" | "gphotos_oauth";

export interface FototecaConfig {
  host: string;
  port: number;
  dataDir: string;
  serverName: string;
  publicUrls: string[];
  lanTlsFp?: string;
  webDistDir: string;
  demoMode: boolean;
  version: string;
  redundancy: {
    enabled: boolean;
    adapter: RedundancyAdapterKind;
    dryRun: boolean;
    rcloneRemote: string;
    rcloneDestPath: string;
    oauthClientId: string;
    oauthClientSecret: string;
    oauthRefreshToken: string;
    rateLimitPerMin: number;
    pollIntervalMs: number;
    maxRetries: number;
    batchSize: number;
  };
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function parseIntSafe(value: string | undefined, fallback: number, min = 1): number {
  const n = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

export function loadConfig(overrides: Partial<FototecaConfig> = {}): FototecaConfig {
  const cwd = process.cwd();
  const dataDir = path.resolve(overrides.dataDir ?? process.env.FOTOTECA_DATA_DIR ?? path.join(cwd, "data"));
  const publicUrlsRaw = process.env.FOTOTECA_PUBLIC_URLS ?? "";
  const publicUrls =
    overrides.publicUrls ??
    publicUrlsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const adapterEnv = (process.env.FOTOTECA_GPHOTOS_ADAPTER ?? "dry_run").trim() as RedundancyAdapterKind;
  const adapter: RedundancyAdapterKind =
    adapterEnv === "rclone" || adapterEnv === "gphotos_oauth" || adapterEnv === "dry_run"
      ? adapterEnv
      : "dry_run";

  const defaultWebDist = fileURLToPath(new URL("../../web/dist", import.meta.url));

  return {
    host: overrides.host ?? process.env.FOTOTECA_HOST ?? "127.0.0.1",
    port: overrides.port ?? parseIntSafe(process.env.FOTOTECA_PORT, 4880, 0),
    dataDir,
    serverName: overrides.serverName ?? (process.env.FOTOTECA_SERVER_NAME?.trim() || "Fototeca HomeLab"),
    publicUrls,
    lanTlsFp: overrides.lanTlsFp ?? (process.env.FOTOTECA_LAN_TLS_FP?.trim().toLowerCase() || undefined),
    webDistDir: overrides.webDistDir ?? path.resolve(process.env.FOTOTECA_WEB_DIST ?? defaultWebDist),
    demoMode: overrides.demoMode ?? parseBool(process.env.FOTOTECA_DEMO_MODE, false),
    version: overrides.version ?? "0.1.0",
    redundancy: {
      enabled: overrides.redundancy?.enabled ?? parseBool(process.env.FOTOTECA_GPHOTOS_ENABLED, false),
      adapter: overrides.redundancy?.adapter ?? adapter,
      dryRun: overrides.redundancy?.dryRun ?? parseBool(process.env.FOTOTECA_GPHOTOS_DRY_RUN, true),
      rcloneRemote: overrides.redundancy?.rcloneRemote ?? (process.env.FOTOTECA_GPHOTOS_RCLONE_REMOTE || "gphotos:album"),
      rcloneDestPath: overrides.redundancy?.rcloneDestPath ?? (process.env.FOTOTECA_GPHOTOS_RCLONE_PATH || "Fototeca"),
      oauthClientId: overrides.redundancy?.oauthClientId ?? (process.env.FOTOTECA_GPHOTOS_OAUTH_CLIENT_ID || ""),
      oauthClientSecret: overrides.redundancy?.oauthClientSecret ?? (process.env.FOTOTECA_GPHOTOS_OAUTH_CLIENT_SECRET || ""),
      oauthRefreshToken: overrides.redundancy?.oauthRefreshToken ?? (process.env.FOTOTECA_GPHOTOS_OAUTH_REFRESH_TOKEN || ""),
      rateLimitPerMin: overrides.redundancy?.rateLimitPerMin ?? parseIntSafe(process.env.FOTOTECA_GPHOTOS_RATE_LIMIT_PER_MIN, 20, 1),
      pollIntervalMs: overrides.redundancy?.pollIntervalMs ?? parseIntSafe(process.env.FOTOTECA_GPHOTOS_POLL_MS, 30_000, 500),
      maxRetries: overrides.redundancy?.maxRetries ?? 5,
      batchSize: overrides.redundancy?.batchSize ?? 10,
    },
  };
}
