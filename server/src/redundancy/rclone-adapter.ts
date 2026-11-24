import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import type { RedundancyConfigRow } from "../db/database.js";
import type { AdapterReadiness, AdapterUploadContext, AdapterUploadResult, RedundancyAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

export class RcloneGooglePhotosAdapter implements RedundancyAdapter {
  public readonly kind = "rclone";

  public async checkReady(config: RedundancyConfigRow): Promise<AdapterReadiness> {
    if (!config.rclone_remote.trim()) {
      return { ready: false, configured: false, reason: "rclone remote não configurado." };
    }
    try {
      await execFileAsync("rclone", ["version"], { timeout: 5_000 });
    } catch {
      return {
        ready: false,
        configured: false,
        reason: "Binário 'rclone' não encontrado no homelab. Instale rclone ou use modo dry-run/OAuth.",
      };
    }

    const remoteRoot = config.rclone_remote.split(":")[0] + ":";
    try {
      const { stdout } = await execFileAsync("rclone", ["listremotes"], { timeout: 5_000 });
      const remotes = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (!remotes.includes(remoteRoot)) {
        return {
          ready: false,
          configured: false,
          reason: `Remote '${remoteRoot}' ainda não configurado em rclone config.`,
        };
      }
      return { ready: true, configured: true };
    } catch (err) {
      return {
        ready: false,
        configured: false,
        reason: `Falha ao listar remotes rclone: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public async uploadAsset(ctx: AdapterUploadContext): Promise<AdapterUploadResult> {
    const destPrefix = ctx.config.rclone_remote.replace(/\/+$/, "");
    const yearMonth = ctx.asset.taken_at.slice(0, 7).replace("-", "/");
    const destRel = path.posix.join(ctx.config.rclone_dest_path || "Fototeca", yearMonth, path.basename(ctx.originalFilePath));
    const target = `${destPrefix}${destPrefix.endsWith(":") ? "" : "/"}${destRel}`;

    if (ctx.dryRun) {
      return {
        ok: true,
        remoteId: `dryrun:rclone:${ctx.asset.sha256.slice(0, 12)}`,
        message: `[dry-run] rclone copyto ${path.basename(ctx.originalFilePath)} -> ${target}`,
      };
    }

    try {
      await execFileAsync("rclone", ["copyto", "--no-traverse", "--gphotos-batch-mode", "sync", ctx.originalFilePath, target], {
        timeout: 180_000,
      });
      return {
        ok: true,
        remoteId: `rclone:${target}`,
        message: `Enviado via rclone para ${target}`,
      };
    } catch (err) {
      return {
        ok: false,
        retryable: true,
        message: `Erro rclone: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
