import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import exifr from "exifr";
import type { MediaType } from "../db/database.js";

const execFileAsync = promisify(execFile);

export interface ExtractedMetadata {
  takenAt: string;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  cameraMake: string | null;
  cameraModel: string | null;
  lensModel: string | null;
  iso: number | null;
  fNumber: number | null;
  exposureTime: string | null;
  gpsLat: number | null;
  gpsLon: number | null;
}

const IMAGE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".heic",
  ".heif",
  ".avif",
  ".tif",
  ".tiff",
  ".dng",
  ".cr2",
  ".cr3",
  ".nef",
  ".arw",
  ".raf",
  ".orf",
  ".rw2",
]);

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".3gp"]);

export function detectMediaType(mimeType: string, filename: string): MediaType {
  const lowerMime = (mimeType || "").toLowerCase();
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  if (lowerMime.startsWith("video/") || VIDEO_EXTENSIONS.has(ext)) {
    return "video";
  }
  if (lowerMime.startsWith("image/") || IMAGE_EXTENSIONS.has(ext)) {
    return "image";
  }
  return "image";
}

export function inferMimeType(filename: string, provided?: string): string {
  if (provided && provided !== "application/octet-stream") return provided;
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".avif": "image/avif",
    ".dng": "image/x-adobe-dng",
    ".cr2": "image/x-canon-cr2",
    ".cr3": "image/x-canon-cr3",
    ".nef": "image/x-nikon-nef",
    ".arw": "image/x-sony-arw",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".webm": "video/webm",
  };
  return map[ext] ?? "application/octet-stream";
}

function formatExposureTime(val: unknown): string | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return null;
  if (val >= 1) return `${val.toFixed(1)}s`;
  const denom = Math.round(1 / val);
  return `1/${denom}s`;
}

function parseIsoDate(raw: unknown): string | null {
  if (!raw) return null;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString();
  }
  if (typeof raw === "string") {
    const normalized = raw.replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3");
    const d = new Date(normalized);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

export async function extractImageMetadata(filePath: string, fallbackTakenAt?: string): Promise<ExtractedMetadata> {
  const fallback = parseIsoDate(fallbackTakenAt) ?? new Date().toISOString();
  try {
    // exifr 7 passes a path to FileHandle.stat in its chunked reader.
    const parsed = await exifr.parse(await readFile(filePath), {
      tiff: true,
      exif: true,
      gps: true,
      ifd0: {},
    });
    if (!parsed || typeof parsed !== "object") {
      return emptyMetadata(fallback);
    }
    const takenAt =
      parseIsoDate(parsed.DateTimeOriginal) ??
      parseIsoDate(parsed.CreateDate) ??
      parseIsoDate(parsed.ModifyDate) ??
      fallback;

    const lat = typeof parsed.latitude === "number" && Number.isFinite(parsed.latitude) ? parsed.latitude : null;
    const lon = typeof parsed.longitude === "number" && Number.isFinite(parsed.longitude) ? parsed.longitude : null;

    return {
      takenAt,
      width: typeof parsed.ExifImageWidth === "number" ? parsed.ExifImageWidth : null,
      height: typeof parsed.ExifImageHeight === "number" ? parsed.ExifImageHeight : null,
      durationSec: null,
      cameraMake: typeof parsed.Make === "string" ? parsed.Make.trim() : null,
      cameraModel: typeof parsed.Model === "string" ? parsed.Model.trim() : null,
      lensModel: typeof parsed.LensModel === "string" ? parsed.LensModel.trim() : null,
      iso: typeof parsed.ISO === "number" ? Math.round(parsed.ISO) : null,
      fNumber: typeof parsed.FNumber === "number" ? Number(parsed.FNumber.toFixed(2)) : null,
      exposureTime: formatExposureTime(parsed.ExposureTime),
      gpsLat: lat,
      gpsLon: lon,
    };
  } catch {
    return emptyMetadata(fallback);
  }
}

export async function extractVideoMetadata(filePath: string, fallbackTakenAt?: string): Promise<ExtractedMetadata> {
  const fallback = parseIsoDate(fallbackTakenAt) ?? new Date().toISOString();
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: 10_000 }
    );
    const info = JSON.parse(stdout) as {
      streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string }>;
      format?: { duration?: string; tags?: Record<string, string> };
    };
    const videoStream = info.streams?.find((s) => s.codec_type === "video");
    const tags = info.format?.tags ?? {};
    const durationRaw = info.format?.duration ?? videoStream?.duration;
    const durationSec = durationRaw ? Number.parseFloat(durationRaw) : null;

    // Parse ISO 6709 location tag if present (e.g., "+23.5505-046.6333/")
    let gpsLat: number | null = null;
    let gpsLon: number | null = null;
    const loc = tags["com.apple.quicktime.location.ISO6709"] ?? tags.location;
    if (typeof loc === "string") {
      const m = loc.match(/([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
      if (m) {
        gpsLat = Number.parseFloat(m[1]!);
        gpsLon = Number.parseFloat(m[2]!);
      }
    }

    return {
      takenAt: parseIsoDate(tags.creation_time) ?? fallback,
      width: typeof videoStream?.width === "number" ? videoStream.width : null,
      height: typeof videoStream?.height === "number" ? videoStream.height : null,
      durationSec: durationSec !== null && Number.isFinite(durationSec) ? Number(durationSec.toFixed(2)) : null,
      cameraMake: tags["com.apple.quicktime.make"] ?? null,
      cameraModel: tags["com.apple.quicktime.model"] ?? null,
      lensModel: null,
      iso: null,
      fNumber: null,
      exposureTime: null,
      gpsLat,
      gpsLon,
    };
  } catch {
    return emptyMetadata(fallback);
  }
}

function emptyMetadata(takenAt: string): ExtractedMetadata {
  return {
    takenAt,
    width: null,
    height: null,
    durationSec: null,
    cameraMake: null,
    cameraModel: null,
    lensModel: null,
    iso: null,
    fNumber: null,
    exposureTime: null,
    gpsLat: null,
    gpsLon: null,
  };
}
