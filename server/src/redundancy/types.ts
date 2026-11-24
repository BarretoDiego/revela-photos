import type { AssetRow, RedundancyConfigRow } from "../db/database.js";

export interface AdapterReadiness {
  ready: boolean;
  configured: boolean;
  reason?: string;
}

export interface AdapterUploadContext {
  asset: AssetRow;
  originalFilePath: string;
  config: RedundancyConfigRow;
  dryRun: boolean;
}

export interface AdapterUploadResult {
  ok: boolean;
  remoteId?: string;
  message: string;
  retryable?: boolean;
}

export interface RedundancyAdapter {
  readonly kind: string;
  checkReady(config: RedundancyConfigRow): Promise<AdapterReadiness>;
  uploadAsset(ctx: AdapterUploadContext): Promise<AdapterUploadResult>;
}
