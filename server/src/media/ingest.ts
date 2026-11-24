import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AssetRow, FototecaDatabase } from "../db/database.js";
import {
  detectMediaType,
  extractImageMetadata,
  extractVideoMetadata,
  inferMimeType,
} from "./metadata.js";
import type { MediaPipeline } from "./pipeline.js";
import type { MediaStorage } from "./storage.js";

export interface IngestFileInput {
  ownerId: string;
  tempFilePath?: string;
  buffer?: Buffer;
  filename: string;
  mimeType?: string;
  expectedSha256?: string;
  takenAt?: string;
  placeName?: string;
  gpsLat?: number;
  gpsLon?: number;
}

export interface IngestResult {
  deduplicated: boolean;
  asset: AssetRow;
}

export class UploadHashMismatchError extends Error {}

export class AssetIngestService {
  private readonly pendingByHash = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: FototecaDatabase,
    private readonly storage: MediaStorage,
    private readonly pipeline: MediaPipeline
  ) {}

  public async ingest(input: IngestFileInput): Promise<IngestResult> {
    const workingTempPath = input.tempFilePath
      ?? path.join(this.storage.paths.uploadsDir, `ingest_${randomUUID()}.bin`);
    if (!input.tempFilePath) {
      if (!input.buffer) throw new Error("Either tempFilePath or buffer is required");
      fs.writeFileSync(workingTempPath, input.buffer);
    }

    try {
      const { sha256, sizeBytes } = input.buffer && !input.tempFilePath
        ? { sha256: this.storage.computeBufferSha256(input.buffer), sizeBytes: input.buffer.length }
        : await this.storage.computeFileSha256(workingTempPath);

      if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
        this.safeUnlink(workingTempPath);
        throw new UploadHashMismatchError("SHA-256 mismatch");
      }

      const previous = this.pendingByHash.get(sha256);
      const current = (async () => {
        await previous?.catch(() => undefined);
        return this.storeVerifiedFile(input, workingTempPath, sha256, sizeBytes);
      })();
      this.pendingByHash.set(sha256, current);

      try {
        const result = await current;
        this.safeUnlink(workingTempPath);
        return result;
      } finally {
        if (this.pendingByHash.get(sha256) === current) this.pendingByHash.delete(sha256);
      }
    } finally {
      if (!input.tempFilePath) this.safeUnlink(workingTempPath);
    }
  }

  private async storeVerifiedFile(
    input: IngestFileInput,
    workingTempPath: string,
    sha256: string,
    sizeBytes: number,
  ): Promise<IngestResult> {
    const existing = this.db.sqlite
      .prepare("SELECT * FROM assets WHERE owner_id = ? AND sha256 = ?")
      .get(input.ownerId, sha256) as unknown as AssetRow | undefined;

    if (existing) {
      if (!await this.storage.verifyOriginalIntegrity(existing.original_rel_path, sha256)) {
        this.storage.writeOriginalFromFile(workingTempPath, existing.original_rel_path);
      }
      if (existing.trashed_at) {
        this.db.sqlite.prepare("UPDATE assets SET trashed_at = NULL WHERE id = ?").run(existing.id);
        existing.trashed_at = null;
      }
      return { deduplicated: true, asset: existing };
    }

    const mimeType = inferMimeType(input.filename, input.mimeType);
    const mediaType = detectMediaType(mimeType, input.filename);

    const metadata =
      mediaType === "video"
        ? await extractVideoMetadata(workingTempPath, input.takenAt)
        : await extractImageMetadata(workingTempPath, input.takenAt);

    const takenAt = metadata.takenAt;
    const shared = this.db.sqlite.prepare("SELECT original_rel_path FROM assets WHERE sha256 = ? LIMIT 1")
      .get(sha256) as { original_rel_path: string } | undefined;
    const originalRelPath = shared?.original_rel_path
      ?? this.storage.computeOriginalRelPath(takenAt, sha256, input.filename);
    if (!shared || !await this.storage.verifyOriginalIntegrity(originalRelPath, sha256)) {
      this.storage.writeOriginalFromFile(workingTempPath, originalRelPath);
    }

    const assetId = randomUUID();
    const derivatives = await this.pipeline.processAsset(assetId, originalRelPath, mediaType);

    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO assets (
          id, owner_id, sha256, original_filename, mime_type, media_type, size_bytes,
          width, height, duration_sec, taken_at, created_at,
          camera_make, camera_model, lens_model, iso, f_number, exposure_time,
          gps_lat, gps_lon, place_name, thumbhash_b64,
          original_rel_path, thumb_rel_path, preview_rel_path, stream_rel_path, hls_rel_path,
          sync_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced_homelab')`
      )
      .run(
        assetId,
        input.ownerId,
        sha256,
        input.filename,
        mimeType,
        mediaType,
        sizeBytes,
        derivatives.width ?? metadata.width,
        derivatives.height ?? metadata.height,
        metadata.durationSec,
        takenAt,
        now,
        metadata.cameraMake,
        metadata.cameraModel,
        metadata.lensModel,
        metadata.iso,
        metadata.fNumber,
        metadata.exposureTime,
        input.gpsLat ?? metadata.gpsLat,
        input.gpsLon ?? metadata.gpsLon,
        input.placeName ?? null,
        derivatives.thumbhashB64,
        originalRelPath,
        derivatives.thumbRelPath,
        derivatives.previewRelPath,
        derivatives.streamRelPath,
        derivatives.hlsRelPath
      );

    const created = this.db.sqlite.prepare("SELECT * FROM assets WHERE id = ?").get(assetId) as unknown as AssetRow;
    return { deduplicated: false, asset: { ...created } };
  }

  private safeUnlink(filePath: string): void {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
}
