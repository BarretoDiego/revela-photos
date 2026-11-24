import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { FototecaConfig } from "../config.js";
import type { RedundancyConfigRow } from "../db/database.js";
import type { AdapterReadiness, AdapterUploadContext, AdapterUploadResult, RedundancyAdapter } from "./types.js";

/**
 * Google Photos Library API OAuth2 adapter.
 * Credentials are provided strictly via environment variables on the homelab server.
 * When credentials are not configured, reports `configured: false` cleanly without blocking local usage.
 */
export class GooglePhotosOAuthAdapter implements RedundancyAdapter {
  public readonly kind = "gphotos_oauth";
  private cachedAccessToken: { token: string; expiresAt: number } | null = null;

  constructor(private readonly envConfig: FototecaConfig["redundancy"]) {}

  public async checkReady(config: RedundancyConfigRow): Promise<AdapterReadiness> {
    const clientId = config.oauth_client_id || this.envConfig.oauthClientId;
    if (!clientId || !this.envConfig.oauthClientSecret || !this.envConfig.oauthRefreshToken) {
      return {
        ready: false,
        configured: false,
        reason:
          "Credenciais OAuth do Google Photos (CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN) ainda não configuradas no ambiente do homelab.",
      };
    }
    return { ready: true, configured: true };
  }

  private async getAccessToken(clientId: string): Promise<string> {
    if (this.cachedAccessToken && Date.now() < this.cachedAccessToken.expiresAt - 60_000) {
      return this.cachedAccessToken.token;
    }

    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: this.envConfig.oauthClientSecret,
      refresh_token: this.envConfig.oauthRefreshToken,
      grant_type: "refresh_token",
    });

    const resp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    if (!resp.ok) {
      throw new Error(`OAuth token refresh failed (${resp.status})`);
    }
    const data = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error("OAuth response missing access_token");
    }
    this.cachedAccessToken = {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return data.access_token;
  }

  public async uploadAsset(ctx: AdapterUploadContext): Promise<AdapterUploadResult> {
    if (ctx.dryRun) {
      return {
        ok: true,
        remoteId: `dryrun:gphotos:${ctx.asset.sha256.slice(0, 12)}`,
        message: `[dry-run] Google Photos Library API upload simulado para ${ctx.asset.original_filename}`,
      };
    }

    const readiness = await this.checkReady(ctx.config);
    if (!readiness.ready) {
      return { ok: false, retryable: false, message: readiness.reason ?? "OAuth não configurado." };
    }

    try {
      const clientId = ctx.config.oauth_client_id || this.envConfig.oauthClientId;
      const accessToken = await this.getAccessToken(clientId);
      const maxBytes = ctx.asset.media_type === "video" ? 20_000_000_000 : 200_000_000;
      if (ctx.asset.size_bytes > maxBytes) {
        return { ok: false, retryable: false, message: "Arquivo acima do tamanho aceito pelo Google Photos." };
      }
      const source = createReadStream(ctx.originalFilePath);

      // Step 1: Upload raw bytes to obtain uploadToken
      const uploadRequest: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-type": "application/octet-stream",
          "Content-Length": String(ctx.asset.size_bytes),
          "X-Goog-Upload-Content-Type": ctx.asset.mime_type,
          "X-Goog-Upload-Protocol": "raw",
        },
        body: Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>,
        duplex: "half",
        signal: AbortSignal.timeout(15 * 60_000),
      };
      let uploadResp: Response;
      try {
        uploadResp = await fetch("https://photoslibrary.googleapis.com/v1/uploads", uploadRequest);
      } finally {
        source.destroy();
      }
      if (!uploadResp.ok) {
        return {
          ok: false,
          retryable: uploadResp.status >= 500 || uploadResp.status === 429,
          message: `Falha no upload de bytes para Google Photos (HTTP ${uploadResp.status})`,
        };
      }
      const uploadToken = (await uploadResp.text()).trim();
      if (!uploadToken) throw new Error("Google Photos não retornou um token de upload.");

      // Step 2: Create media item in Google Photos library
      const batchResp = await fetch("https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate", {
        method: "POST",
        signal: AbortSignal.timeout(60_000),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          newMediaItems: [
            {
              description: `Fototeca SHA-256:${ctx.asset.sha256.slice(0, 16)}`,
              simpleMediaItem: {
                fileName: ctx.asset.original_filename,
                uploadToken,
              },
            },
          ],
        }),
      });
      if (!batchResp.ok) {
        return {
          ok: false,
          retryable: batchResp.status >= 500 || batchResp.status === 429,
          message: `Falha em mediaItems:batchCreate (HTTP ${batchResp.status})`,
        };
      }
      const batchJson = (await batchResp.json()) as {
        newMediaItemResults?: Array<{
          status?: { code?: number; message?: string };
          mediaItem?: { id?: string };
        }>;
      };
      const item = batchJson.newMediaItemResults?.[0];
      if (!item?.mediaItem?.id) {
        return {
          ok: false,
          retryable: true,
          message: `Google Photos rejeitou o item: ${item?.status?.message ?? "resposta inesperada"}`,
        };
      }
      return {
        ok: true,
        remoteId: item.mediaItem.id,
        message: `Backup confirmado no Google Photos (${item.mediaItem.id})`,
      };
    } catch (err) {
      return {
        ok: false,
        retryable: true,
        message: `Erro Google Photos OAuth: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

export class DryRunRedundancyAdapter implements RedundancyAdapter {
  public readonly kind = "dry_run";

  public async checkReady(): Promise<AdapterReadiness> {
    return { ready: true, configured: true };
  }

  public async uploadAsset(ctx: AdapterUploadContext): Promise<AdapterUploadResult> {
    return {
      ok: true,
      remoteId: `dryrun:${ctx.asset.sha256.slice(0, 16)}`,
      message: `[dry-run] Validado envio de ${ctx.asset.original_filename} (${ctx.asset.size_bytes} bytes)`,
    };
  }
}
