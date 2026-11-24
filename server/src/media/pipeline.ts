import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";
import { rgbaToThumbHash } from "thumbhash";
import type { MediaType } from "../db/database.js";
import type { MediaStorage } from "./storage.js";

const execFileAsync = promisify(execFile);

export interface DerivativeResult {
  width: number | null;
  height: number | null;
  thumbhashB64: string | null;
  thumbRelPath: string | null;
  previewRelPath: string | null;
  streamRelPath: string | null;
  hlsRelPath: string | null;
}

export class MediaPipeline {
  private ffmpegAvailable: boolean | null = null;

  constructor(private readonly storage: MediaStorage) {}

  public async checkFfmpegAvailable(): Promise<boolean> {
    if (this.ffmpegAvailable !== null) return this.ffmpegAvailable;
    try {
      await execFileAsync("ffmpeg", ["-version"], { timeout: 5_000 });
      this.ffmpegAvailable = true;
    } catch {
      this.ffmpegAvailable = false;
    }
    return this.ffmpegAvailable;
  }

  /**
   * Generates lightweight streaming derivatives without touching the original file:
   * - ThumbHash micro placeholder (base64)
   * - 320px WebP grid thumbnail
   * - 1600px WebP HD preview
   * - For videos: lightweight 720p MP4 + adaptive HLS playlist (if ffmpeg is installed)
   */
  public async processAsset(
    assetId: string,
    originalRelPath: string,
    mediaType: MediaType
  ): Promise<DerivativeResult> {
    const originalAbs = this.storage.resolveRelPath(originalRelPath);

    if (mediaType === "video") {
      return this.processVideo(assetId, originalAbs);
    }
    const image = await this.processImage(assetId, originalAbs);
    if (image.thumbRelPath) return image;

    // RAW typically embeds a JPEG preview. HEIC can require a system HEVC decoder.
    const extension = path.extname(originalAbs).toLowerCase();
    if (![".heic", ".heif", ".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf", ".orf", ".rw2"].includes(extension)) {
      return image;
    }
    const staging = fs.mkdtempSync(path.join(this.storage.paths.uploadsDir, "preview_"));
    const fallback = path.join(staging, "still.jpg");
    try {
      if (extension === ".heic" || extension === ".heif") {
        await execFileAsync("heif-convert", [originalAbs, fallback], { timeout: 60_000 });
      } else {
        for (const tag of ["JpgFromRaw", "PreviewImage"]) {
          const { stdout } = await execFileAsync("exiftool", ["-b", `-${tag}`, originalAbs], {
            encoding: "buffer", maxBuffer: 48 * 1024 * 1024, timeout: 30_000,
          });
          if (!stdout.length) continue;
          fs.writeFileSync(fallback, stdout);
          break;
        }
      }
      return fs.existsSync(fallback) ? await this.processImage(assetId, fallback) : image;
    } catch {
      return image;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  private async processImage(assetId: string, imagePath: string): Promise<DerivativeResult> {
    const thumbRelPath = path.posix.join("cache", "thumbs", `${assetId}.webp`);
    const previewRelPath = path.posix.join("cache", "previews", `${assetId}.webp`);
    const thumbAbs = this.storage.resolveRelPath(thumbRelPath);
    const previewAbs = this.storage.resolveRelPath(previewRelPath);

    fs.mkdirSync(path.dirname(thumbAbs), { recursive: true });
    fs.mkdirSync(path.dirname(previewAbs), { recursive: true });

    try {
      const base = sharp(imagePath, { failOn: "none" }).rotate();
      const meta = await base.metadata();

      // 1. Grid thumbnail (320px WebP)
      await base
        .clone()
        .resize({ width: 320, height: 320, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 78, effort: 4 })
        .toFile(thumbAbs);

      // 2. HD preview (1600px WebP)
      await base
        .clone()
        .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 84, effort: 4 })
        .toFile(previewAbs);

      // 3. ThumbHash micro placeholder (max 100x100 RGBA)
      const { data, info } = await base
        .clone()
        .resize({ width: 64, height: 64, fit: "inside", withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const hashBytes = rgbaToThumbHash(info.width, info.height, data);
      const thumbhashB64 = Buffer.from(hashBytes).toString("base64");

      return {
        width: meta.width ?? null,
        height: meta.height ?? null,
        thumbhashB64,
        thumbRelPath,
        previewRelPath,
        streamRelPath: null,
        hlsRelPath: null,
      };
    } catch {
      // RAW or unsupported codec fallback: keep original intact even if sharp cannot decode it
      return {
        width: null,
        height: null,
        thumbhashB64: null,
        thumbRelPath: null,
        previewRelPath: null,
        streamRelPath: null,
        hlsRelPath: null,
      };
    }
  }

  private async processVideo(assetId: string, videoPath: string): Promise<DerivativeResult> {
    const hasFfmpeg = await this.checkFfmpegAvailable();
    if (!hasFfmpeg) {
      return {
        width: null,
        height: null,
        thumbhashB64: null,
        thumbRelPath: null,
        previewRelPath: null,
        streamRelPath: null,
        hlsRelPath: null,
      };
    }

    const streamDirRel = path.posix.join("cache", "streams", assetId);
    const streamDirAbs = this.storage.resolveRelPath(streamDirRel);
    fs.mkdirSync(streamDirAbs, { recursive: true });

    const posterAbs = path.join(streamDirAbs, "poster.jpg");
    let thumbhashB64: string | null = null;
    let thumbRelPath: string | null = null;
    let previewRelPath: string | null = null;
    let width: number | null = null;
    let height: number | null = null;

    // Extract poster frame
    try {
      await execFileAsync(
        "ffmpeg",
        ["-y", "-i", videoPath, "-frames:v", "1", "-q:v", "2", posterAbs],
        { timeout: 20_000 }
      );
      if (fs.existsSync(posterAbs)) {
        const posterRes = await this.processImage(assetId, posterAbs);
        thumbhashB64 = posterRes.thumbhashB64;
        thumbRelPath = posterRes.thumbRelPath;
        previewRelPath = posterRes.previewRelPath;
        width = posterRes.width;
        height = posterRes.height;
        fs.unlinkSync(posterAbs);
      }
    } catch {
      // Transcoding can still succeed if the poster frame fails.
      fs.rmSync(posterAbs, { force: true });
    }

    // Transcode lightweight streaming MP4 (720p max, faststart)
    let streamRelPath: string | null = path.posix.join(streamDirRel, "stream.mp4");
    const streamAbs = this.storage.resolveRelPath(streamRelPath);
    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-i",
          videoPath,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
          "-vf",
          "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          "-pix_fmt",
          "yuv420p",
          "-force_key_frames",
          "expr:gte(t,n_forced*4)",
          "-maxrate",
          "2500k",
          "-bufsize",
          "5000k",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "24",
          "-movflags",
          "+faststart",
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          streamAbs,
        ],
        { timeout: 120_000 }
      );
      if (!fs.existsSync(streamAbs)) streamRelPath = null;
    } catch {
      streamRelPath = null;
    }

    // Two H.264 renditions use aligned four-second keyframes for adaptive switching.
    let hlsRelPath: string | null = null;
    if (streamRelPath) {
      const hlsOptions = [
        "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_flags", "independent_segments", "-f", "hls",
      ];
      try {
        await execFileAsync("ffmpeg", [
          "-y", "-i", streamAbs, "-c", "copy", ...hlsOptions, path.join(streamDirAbs, "high.m3u8"),
        ], { timeout: 60_000 });
        await execFileAsync("ffmpeg", [
          "-y", "-i", streamAbs,
          "-vf", "scale=w='min(640,iw)':h='min(360,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-maxrate", "700k", "-bufsize", "1400k",
          "-force_key_frames", "expr:gte(t,n_forced*4)", "-c:a", "aac", "-b:a", "64k",
          ...hlsOptions, path.join(streamDirAbs, "low.m3u8"),
        ], { timeout: 120_000 });
        hlsRelPath = path.posix.join(streamDirRel, "index.m3u8");
        fs.writeFileSync(this.storage.resolveRelPath(hlsRelPath), [
          "#EXTM3U",
          "#EXT-X-STREAM-INF:BANDWIDTH=800000",
          "low.m3u8",
          "#EXT-X-STREAM-INF:BANDWIDTH=2900000",
          "high.m3u8",
          "",
        ].join("\n"));
      } catch {
        hlsRelPath = null;
      }
    }

    return {
      width,
      height,
      thumbhashB64,
      thumbRelPath,
      previewRelPath,
      streamRelPath,
      hlsRelPath,
    };
  }
}
