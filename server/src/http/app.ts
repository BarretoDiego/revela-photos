import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import type { FototecaConfig, RedundancyAdapterKind } from "../config.js";
import {
  FototecaDatabase,
  type AlbumRow,
  type AssetRow,
  type ShareLinkRow,
  type UploadSessionRow,
  type UserRole,
  type UserRow,
} from "../db/database.js";
import { AssetIngestService, UploadHashMismatchError } from "../media/ingest.js";
import { MediaPipeline } from "../media/pipeline.js";
import { MediaStorage } from "../media/storage.js";
import { seedDemoLibraryIfEmpty } from "../media/demo-seed.js";
import { extractClientIp, isLoopbackAddress, PairingManager } from "../pairing/manager.js";
import { sha256Hex } from "../pairing/pairing-v2.js";
import { RedundancyWorker } from "../redundancy/worker.js";
import type { RedundancyAdapter } from "../redundancy/types.js";

export interface AuthContext {
  user: UserRow;
  role: UserRole;
  deviceId: string | null;
  viaLoopbackAdmin: boolean;
}

export interface FototecaServerContext {
  app: FastifyInstance;
  config: FototecaConfig;
  db: FototecaDatabase;
  storage: MediaStorage;
  pipeline: MediaPipeline;
  ingest: AssetIngestService;
  pairing: PairingManager;
  redundancy: RedundancyWorker;
  close: () => Promise<void>;
}

const CAPABILITIES = [
  "sync",
  "resumable-upload",
  "free-space-verify",
  "streaming-preview",
  "video-hls",
  "google-photos-redundancy",
  "friend-sharing",
  "expiring-share-links",
];

function serializeAsset(row: AssetRow) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    sha256: row.sha256,
    filename: row.original_filename,
    mimeType: row.mime_type,
    mediaType: row.media_type,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    durationSec: row.duration_sec,
    takenAt: row.taken_at,
    createdAt: row.created_at,
    camera: {
      make: row.camera_make,
      model: row.camera_model,
      lens: row.lens_model,
      iso: row.iso,
      fNumber: row.f_number,
      exposureTime: row.exposure_time,
    },
    location:
      row.gps_lat !== null && row.gps_lon !== null
        ? { lat: row.gps_lat, lon: row.gps_lon, placeName: row.place_name }
        : row.place_name
          ? { lat: null, lon: null, placeName: row.place_name }
          : null,
    thumbhash: row.thumbhash_b64,
    favorite: row.favorite === 1,
    syncState: row.sync_state,
    gphotos: {
      mediaId: row.gphotos_media_id,
      backedUpAt: row.gphotos_backed_up_at,
      lastError: row.gphotos_last_error,
      attempts: row.gphotos_attempts,
      nextRetryAt: row.gphotos_next_retry_at,
    },
    originalRelPath: row.original_rel_path,
    urls: {
      thumb: row.thumb_rel_path ? `/v1/assets/${row.id}/thumb` : null,
      preview: row.preview_rel_path || row.thumb_rel_path ? `/v1/assets/${row.id}/preview` : null,
      original: `/v1/assets/${row.id}/original`,
      stream: row.stream_rel_path || row.live_video_rel_path ? `/v1/assets/${row.id}/stream` : null,
      hls: row.hls_rel_path ? `/v1/assets/${row.id}/hls/index.m3u8` : null,
    },
  };
}

function sendFileWithRange(
  req: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  mimeType: string,
  options: { downloadFilename?: string } = {}
) {
  if (!fs.existsSync(filePath)) {
    return reply.code(404).send({ error: "file_not_found" });
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;

  reply.header("Accept-Ranges", "bytes");
  reply.header("Cache-Control", "private, no-store");
  reply.header("Content-Type", mimeType);
  if (options.downloadFilename) {
    const name = encodeURIComponent(Buffer.from(options.downloadFilename).toString("utf8")).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    reply.header("Content-Disposition", `attachment; filename*=UTF-8''${name}`);
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    const suffix = match && !match[1] && match[2] ? Number(match[2]) : undefined;
    const start = suffix !== undefined ? Math.max(0, total - suffix) : Number(match?.[1]);
    const end = suffix !== undefined || !match?.[2] ? total - 1 : Math.min(Number(match[2]), total - 1);
    if (!match || (!match[1] && suffix === undefined) || !Number.isSafeInteger(start) || start > end) {
      reply.header("Content-Range", `bytes */${total}`);
      return reply.code(416).send();
    }
    reply.code(206);
    reply.header("Content-Range", `bytes ${start}-${end}/${total}`);
    reply.header("Content-Length", String(end - start + 1));
    return reply.send(fs.createReadStream(filePath, { start, end }));
  }

  reply.header("Content-Length", String(total));
  return reply.send(fs.createReadStream(filePath));
}

export async function createFototecaServer(
  config: FototecaConfig,
  options: { customRedundancyAdapters?: RedundancyAdapter[]; startWorker?: boolean } = {}
): Promise<FototecaServerContext> {
  const db = new FototecaDatabase(config);
  const storage = new MediaStorage(config.dataDir);
  const expired = db.sqlite.prepare("SELECT id FROM upload_sessions WHERE status = 'open' AND expires_at <= ?")
    .all(new Date().toISOString()) as Array<{ id: string }>;
  const removeExpired = db.sqlite.prepare("DELETE FROM upload_sessions WHERE id = ?");
  for (const { id } of expired) {
    if (!/^[0-9a-f-]{36}$/.test(id)) continue;
    fs.rmSync(path.join(storage.paths.uploadsDir, `chunk_${id}.part`), { force: true });
    removeExpired.run(id);
  }
  const pipeline = new MediaPipeline(storage);
  const ingest = new AssetIngestService(db, storage, pipeline);
  const pairing = new PairingManager(config, db);
  const redundancy = new RedundancyWorker(config, db, storage, options.customRedundancyAdapters);

  if (config.demoMode) {
    await seedDemoLibraryIfEmpty(db, ingest);
  }

  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024 * 1024, // 256 MB for direct single-shot photos/chunks
  });

  await app.register(cors, {
    origin: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Authorization",
      "Content-Type",
      "X-Pair-Secret",
      "X-File-Name",
      "X-File-Sha256",
      "X-Taken-At",
      "X-Place-Name",
      "X-Upload-Offset",
      "Range",
    ],
  });

  // Accept raw binary payloads for direct and chunked uploads
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser(/^image\/.*/, { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser(/^video\/.*/, { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  const startedAt = Date.now();

  // --- Auth helpers ---
  function resolveAuth(req: FastifyRequest, allowLoopbackOwner = false): AuthContext | null {
    const authHeader = req.headers.authorization;
    const mediaRequest = (req.method === "GET" || req.method === "HEAD")
      && /^\/v1\/assets\/[^/]+\/(?:thumb|preview|original|stream|hls\/[^/?]+)(?:\?|$)/.test(req.url);
    const tokenParam = (req.query as { token?: unknown }).token;
    const queryToken = mediaRequest && typeof tokenParam === "string" ? tokenParam : undefined;
    const rawToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : queryToken;

    if (rawToken) {
      const device = db.findActiveDeviceByTokenHash(sha256Hex(rawToken));
      if (device) {
        return {
          user: device.user,
          role: device.role,
          deviceId: device.id,
          viaLoopbackAdmin: false,
        };
      }
      return null;
    }

    // Per Suite Pairing v2 spec: admin/local routes accept 127.0.0.1 when no proxy forwarded header overrides it
    const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
    const origin = req.headers.origin;
    const localOrigin = !origin || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin);
    const isDirectLoopback = isLoopbackAddress(req.ip) && !req.headers["x-forwarded-for"]
      && localHost.test(req.headers.host ?? "") && localOrigin;
    if (allowLoopbackOwner && isDirectLoopback) {
      return {
        user: db.getDefaultOwner(),
        role: "owner",
        deviceId: null,
        viaLoopbackAdmin: true,
      };
    }

    return null;
  }

  function requireAuth(req: FastifyRequest, reply: FastifyReply, allowLoopback = false): AuthContext | null {
    const ctx = resolveAuth(req, allowLoopback);
    if (!ctx) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    return ctx;
  }

  function requireOwner(req: FastifyRequest, reply: FastifyReply): AuthContext | null {
    const ctx = resolveAuth(req, true);
    if (!ctx) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (ctx.role !== "owner") {
      reply.code(403).send({ error: "owner_required" });
      return null;
    }
    return ctx;
  }

  function canAccessAsset(auth: AuthContext, asset: AssetRow): boolean {
    if (auth.role === "owner") return true;
    if (asset.owner_id === auth.user.id) return true;
    const shared = db.sqlite
      .prepare(
        `SELECT 1 FROM album_assets aa
         JOIN album_members am ON am.album_id = aa.album_id
         WHERE aa.asset_id = ? AND am.user_id = ?
         LIMIT 1`
      )
      .get(asset.id, auth.user.id);
    return Boolean(shared);
  }

  function canAccessAlbum(auth: AuthContext, album: AlbumRow): boolean {
    if (auth.role === "owner") return true;
    if (album.owner_id === auth.user.id) return true;
    const member = db.sqlite
      .prepare("SELECT 1 FROM album_members WHERE album_id = ? AND user_id = ?")
      .get(album.id, auth.user.id);
    return Boolean(member);
  }

  // =========================================================================
  // 1. Discovery & Health (Suite Standard)
  // =========================================================================
  app.get("/healthz", async () => {
    return {
      ok: true,
      app: "fototeca",
      version: config.version,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    };
  });

  app.get("/.well-known/suite-service.json", async () => ({
    suite: "barreto-suite",
    schemaVersion: 1,
    app: "fototeca",
    displayName: "Fototeca",
    version: config.version,
    pairing: {
      version: 2,
      scheme: "fototeca://pair",
      claimPath: "/v1/pair/claim",
    },
    capabilities: CAPABILITIES,
    healthPath: "/healthz",
    license: "AGPL-3.0-or-later",
  }));

  // =========================================================================
  // 2. Pairing v2 (Exact Dita / Suite Protocol)
  // =========================================================================
  app.post("/v1/pair/claim", async (req, reply) => {
    const body = (req.body ?? {}) as {
      secret?: string;
      device?: string;
      platform?: string;
      nonce?: string;
    };
    const clientIp = extractClientIp(req.ip, req.headers["x-forwarded-for"]);
    const res = pairing.submitClaim({
      secret: body.secret ?? "",
      device: body.device ?? "",
      platform: body.platform ?? "unknown",
      nonce: body.nonce ?? "",
      clientIp,
    });
    if (!res.ok) {
      return reply.code(res.statusCode).send({ error: res.error });
    }
    return reply.code(res.statusCode).send(res.body);
  });

  app.get("/v1/pair/claim/:requestId", async (req, reply) => {
    const { requestId } = req.params as { requestId: string };
    const headerSecret = typeof req.headers["x-pair-secret"] === "string" ? req.headers["x-pair-secret"] : undefined;
    const clientIp = extractClientIp(req.ip, req.headers["x-forwarded-for"]);
    const res = pairing.pollClaim(requestId, headerSecret, clientIp);
    if (!res.ok) {
      return reply.code(res.statusCode).send({ error: res.error });
    }
    return reply.send(res.body);
  });

  app.post("/v1/pair/claim/:requestId/ack", async (req, reply) => {
    const { requestId } = req.params as { requestId: string };
    const headerSecret = typeof req.headers["x-pair-secret"] === "string" ? req.headers["x-pair-secret"] : undefined;
    const res = pairing.ackClaim(requestId, headerSecret);
    if (!res.ok) {
      return reply.code(res.statusCode).send({ error: res.error });
    }
    return reply.send({ ok: true });
  });

  app.get("/v1/pair", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    return {
      name: config.serverName,
      app: "fototeca",
      version: config.version,
      deviceId: auth.deviceId,
      role: auth.role,
      viaLoopbackAdmin: auth.viaLoopbackAdmin,
      user: {
        id: auth.user.id,
        username: auth.user.username,
        displayName: auth.user.display_name,
        role: auth.user.role,
      },
      capabilities: CAPABILITIES,
    };
  });

  // Admin Pairing & Device Management (127.0.0.1 or owner token)
  app.post("/v1/admin/pair/session", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as { urls?: string[] };
    if (body.urls !== undefined && (!Array.isArray(body.urls) || body.urls.some((url) => typeof url !== "string"))) {
      return reply.code(400).send({ error: "Informe uma lista de URLs HTTPS." });
    }
    try {
      return await pairing.createSession(body.urls);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid_pairing_routes" });
    }
  });

  app.get("/v1/admin/pair/pending", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    return { pending: pairing.listPendingClaims() };
  });

  app.post("/v1/admin/pair/pending/:requestId/approve", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const { requestId } = req.params as { requestId: string };
    const body = (req.body ?? {}) as { role?: UserRole; userId?: string; friendName?: string };
    const res = pairing.approveClaim(requestId, body);
    if (!res.ok) return reply.code(res.statusCode).send({ error: res.error });
    return {
      ok: true,
      deviceId: res.deviceId,
      role: res.role,
      user: {
        id: res.user.id,
        username: res.user.username,
        displayName: res.user.display_name,
        role: res.user.role,
      },
    };
  });

  app.post("/v1/admin/pair/pending/:requestId/deny", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const { requestId } = req.params as { requestId: string };
    const res = pairing.denyClaim(requestId);
    if (!res.ok) return reply.code(res.statusCode).send({ error: res.error });
    return { ok: true };
  });

  app.get("/v1/admin/devices", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    return { devices: db.listDevices() };
  });

  app.delete("/v1/admin/devices/:deviceId", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const { deviceId } = req.params as { deviceId: string };
    const revoked = db.revokeDevice(deviceId);
    if (!revoked) return reply.code(404).send({ error: "device_not_found" });
    return { ok: true };
  });

  app.get("/v1/admin/users", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    return {
      users: db.listUsers().map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.display_name,
        role: u.role,
        createdAt: u.created_at,
      })),
    };
  });

  app.post("/v1/admin/users", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as { username?: string; displayName?: string; role?: UserRole };
    if (!body.displayName?.trim() && !body.username?.trim()) {
      return reply.code(400).send({ error: "display_name_required" });
    }
    const role: UserRole = body.role === "owner" ? "owner" : "friend";
    const user = db.createUser(body.username || body.displayName || "friend", body.displayName || body.username || "Amigo", role);
    return reply.code(201).send({
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      createdAt: user.created_at,
    });
  });

  // =========================================================================
  // 3. Auto-Sync, Batch Hash Check, Resumable Chunked Upload & Free Space
  // =========================================================================
  app.post("/v1/sync/check-hashes", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const body = (req.body ?? {}) as { hashes?: string[] };
    const hashes = Array.isArray(body.hashes)
      ? [...new Set(body.hashes.map((h) => String(h).trim().toLowerCase()).filter((h) => /^[0-9a-f]{64}$/.test(h)))]
      : [];

    const existing: Record<string, { assetId: string; syncState: string; sizeBytes: number; takenAt: string }> = {};
    const missing: string[] = [];

    const stmt = db.sqlite.prepare(
      "SELECT id, sha256, sync_state, size_bytes, taken_at, original_rel_path FROM assets WHERE owner_id = ? AND sha256 = ? AND trashed_at IS NULL LIMIT 1"
    );
    for (const h of hashes) {
      const row = stmt.get(auth.user.id, h) as
        | { id: string; sha256: string; sync_state: string; size_bytes: number; taken_at: string; original_rel_path: string }
        | undefined;
      const stat = row && fs.statSync(storage.resolveRelPath(row.original_rel_path), { throwIfNoEntry: false });
      if (row && stat?.isFile() && stat.size === row.size_bytes && row.sync_state !== "local_only") {
        existing[h] = {
          assetId: row.id,
          syncState: row.sync_state,
          sizeBytes: row.size_bytes,
          takenAt: row.taken_at,
        };
      } else {
        missing.push(h);
      }
    }

    return { checked: hashes.length, existing, missing };
  });

  /**
   * Safe "Liberar espaço no aparelho" endpoint:
   * Only returns hashes whose original file exists on disk AND passes live SHA-256 verification.
   */
  app.post("/v1/sync/verify-free-space", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const body = (req.body ?? {}) as { items?: Array<{ sha256: string; sizeBytes?: number }> };
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length > 500) return reply.code(400).send({ error: "too_many_items" });

    const safeToDelete: Array<{ sha256: string; assetId: string; sizeBytes: number; syncState: string }> = [];
    const unsafe: Array<{ sha256: string; reason: string }> = [];

    const stmt = db.sqlite.prepare(
      "SELECT id, sha256, size_bytes, sync_state, original_rel_path FROM assets WHERE owner_id = ? AND sha256 = ? AND trashed_at IS NULL LIMIT 1"
    );

    for (const item of items) {
      const hash = typeof item?.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
      if (!/^[0-9a-f]{64}$/.test(hash)) {
        unsafe.push({ sha256: hash, reason: "invalid_sha256" });
        continue;
      }
      const row = stmt.get(auth.user.id, hash) as
        | { id: string; sha256: string; size_bytes: number; sync_state: string; original_rel_path: string }
        | undefined;
      if (!row || row.sync_state === "local_only") {
        unsafe.push({ sha256: hash, reason: "not_in_homelab" });
        continue;
      }
      if (row.size_bytes !== item.sizeBytes) {
        unsafe.push({ sha256: hash, reason: "size_mismatch" });
        continue;
      }
      const intact = await storage.verifyOriginalIntegrity(row.original_rel_path, row.sha256);
      if (!intact) {
        unsafe.push({ sha256: hash, reason: "integrity_check_failed" });
        continue;
      }
      safeToDelete.push({
        sha256: hash,
        assetId: row.id,
        sizeBytes: row.size_bytes,
        syncState: row.sync_state,
      });
    }

    const totalReclaimableBytes = safeToDelete.reduce((sum, s) => sum + s.sizeBytes, 0);
    return { safeToDelete, unsafe, totalReclaimableBytes };
  });

  // Single-shot upload (ideal for Web PWA drag-and-drop & small files)
  app.post("/v1/sync/live-photos", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { imageSha256, videoSha256 } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof imageSha256 !== "string" || typeof videoSha256 !== "string") {
      return reply.code(400).send({ error: "invalid_live_photo" });
    }
    const find = db.sqlite.prepare(
      "SELECT * FROM assets WHERE owner_id = ? AND sha256 = ? AND trashed_at IS NULL",
    );
    const still = find.get(auth.user.id, imageSha256) as unknown as AssetRow | undefined;
    const video = find.get(auth.user.id, videoSha256) as unknown as AssetRow | undefined;
    if (!still || still.media_type === "video" || video?.media_type !== "video") {
      return reply.code(404).send({ error: "live_photo_components_not_found" });
    }
    db.sqlite.prepare("UPDATE assets SET media_type = 'live_photo', live_video_rel_path = ? WHERE id = ?")
      .run(video.original_rel_path, still.id);
    return { ok: true };
  });

  app.post("/v1/assets/upload", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;

    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return reply.code(400).send({ error: "empty_upload_body" });
    }

    const rawFilename =
      (typeof req.headers["x-file-name"] === "string" && decodeURIComponent(req.headers["x-file-name"])) ||
      "photo.jpg";
    const expectedSha256 =
      typeof req.headers["x-file-sha256"] === "string" ? req.headers["x-file-sha256"].trim().toLowerCase() : undefined;
    const takenAt = typeof req.headers["x-taken-at"] === "string" ? req.headers["x-taken-at"] : undefined;
    const placeName =
      typeof req.headers["x-place-name"] === "string" ? decodeURIComponent(req.headers["x-place-name"]) : undefined;
    const mimeType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;

    try {
      const result = await ingest.ingest({
        ownerId: auth.user.id,
        buffer,
        filename: rawFilename,
        mimeType,
        expectedSha256,
        takenAt,
        placeName,
      });
      return reply.code(result.deduplicated ? 200 : 201).send({
        deduplicated: result.deduplicated,
        asset: serializeAsset(result.asset),
      });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "ingest_failed" });
    }
  });

  // Resumable chunked upload: init -> patch chunks -> complete
  const finishingUploads = new Map<string, Promise<Awaited<ReturnType<AssetIngestService["ingest"]>>>>();

  app.post("/v1/uploads/init", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const body = (req.body ?? {}) as {
      filename?: string;
      mimeType?: string;
      totalBytes?: number;
      sha256?: string;
      takenAt?: string;
      chunkSize?: number;
    };

    const sha256 = typeof body.sha256 === "string" ? body.sha256.trim().toLowerCase() : "";
    if (typeof body.filename !== "string" || !body.filename.trim() || !Number.isSafeInteger(body.totalBytes)
      || !body.totalBytes || body.totalBytes <= 0 || !/^[0-9a-f]{64}$/.test(sha256)
      || (body.chunkSize !== undefined && !Number.isSafeInteger(body.chunkSize))) {
      return reply.code(400).send({ error: "invalid_upload_init" });
    }

    // Immediate deduplication shortcut before uploading any bytes!
    const existing = db.sqlite
      .prepare("SELECT * FROM assets WHERE owner_id = ? AND sha256 = ? AND trashed_at IS NULL LIMIT 1")
      .get(auth.user.id, sha256) as unknown as AssetRow | undefined;
    if (existing && existing.size_bytes === body.totalBytes
      && await storage.verifyOriginalIntegrity(existing.original_rel_path, sha256)) {
      return { deduplicated: true, asset: serializeAsset(existing) };
    }

    // Resume existing open upload session for same (owner, sha256) if still on disk
    const existingSession = db.sqlite
      .prepare("SELECT * FROM upload_sessions WHERE owner_id = ? AND sha256 = ? AND status = 'open' AND expires_at > ? LIMIT 1")
      .get(auth.user.id, sha256, new Date().toISOString()) as unknown as UploadSessionRow | undefined;

    if (existingSession && fs.existsSync(existingSession.temp_path)) {
      if (existingSession.total_bytes !== body.totalBytes) return reply.code(409).send({ error: "upload_size_mismatch" });
      const stat = fs.statSync(existingSession.temp_path);
      return {
        deduplicated: false,
        resumed: true,
        uploadId: existingSession.id,
        receivedBytes: stat.size,
        totalBytes: existingSession.total_bytes,
        chunkSize: existingSession.chunk_size,
      };
    }

    const uploadId = randomUUID();
    const tempPath = path.join(storage.paths.uploadsDir, `chunk_${uploadId}.part`);
    fs.writeFileSync(tempPath, Buffer.alloc(0));
    const chunkSize = Math.min(Math.max(body.chunkSize ?? 2 * 1024 * 1024, 64 * 1024), 16 * 1024 * 1024);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();

    db.sqlite
      .prepare(
        `INSERT INTO upload_sessions (
          id, owner_id, sha256, filename, mime_type, total_bytes, received_bytes,
          chunk_size, taken_at, temp_path, status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'open', ?, ?)`
      )
      .run(
        uploadId,
        auth.user.id,
        sha256,
        body.filename,
        body.mimeType || "application/octet-stream",
        body.totalBytes,
        chunkSize,
        body.takenAt ?? null,
        tempPath,
        now.toISOString(),
        expiresAt
      );

    return reply.code(201).send({
      deduplicated: false,
      resumed: false,
      uploadId,
      receivedBytes: 0,
      totalBytes: body.totalBytes,
      chunkSize,
    });
  });

  app.patch("/v1/uploads/:uploadId", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { uploadId } = req.params as { uploadId: string };
    const session = db.sqlite
      .prepare("SELECT * FROM upload_sessions WHERE id = ? AND owner_id = ? AND status = 'open'")
      .get(uploadId, auth.user.id) as unknown as UploadSessionRow | undefined;
    if (!session || !fs.existsSync(session.temp_path)) return reply.code(404).send({ error: "upload_session_not_found" });
    if (session.expires_at <= new Date().toISOString()) return reply.code(410).send({ error: "upload_expired" });
    if (finishingUploads.has(uploadId)) return reply.code(409).send({ error: "upload_finalizing" });

    const chunk = req.body;
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
      return reply.code(400).send({ error: "empty_chunk" });
    }

    const offsetHeader = req.headers["x-upload-offset"];
    const expectedOffset = typeof offsetHeader === "string" && /^\d+$/.test(offsetHeader) ? Number(offsetHeader) : NaN;
    const currentSize = fs.statSync(session.temp_path).size;
    if (expectedOffset !== currentSize) {
      return reply.code(409).send({
        error: "offset_mismatch",
        expectedOffset: currentSize,
      });
    }
    if (chunk.length > session.chunk_size) return reply.code(413).send({ error: "chunk_too_large" });
    if (currentSize + chunk.length > session.total_bytes) {
      return reply.code(400).send({ error: "chunk_exceeds_total_bytes" });
    }

    fs.appendFileSync(session.temp_path, chunk);
    const newReceived = currentSize + chunk.length;
    db.sqlite.prepare("UPDATE upload_sessions SET received_bytes = ? WHERE id = ?").run(newReceived, session.id);

    return {
      uploadId: session.id,
      receivedBytes: newReceived,
      totalBytes: session.total_bytes,
      complete: newReceived === session.total_bytes,
    };
  });

  app.post("/v1/uploads/:uploadId/complete", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { uploadId } = req.params as { uploadId: string };
    const session = db.sqlite
      .prepare("SELECT * FROM upload_sessions WHERE id = ? AND owner_id = ?")
      .get(uploadId, auth.user.id) as unknown as UploadSessionRow | undefined;
    if (!session) return reply.code(404).send({ error: "upload_session_not_found" });

    if (session.status === "completed") {
      const asset = db.sqlite.prepare("SELECT * FROM assets WHERE owner_id = ? AND sha256 = ? AND trashed_at IS NULL")
        .get(auth.user.id, session.sha256) as unknown as AssetRow | undefined;
      if (asset) return { deduplicated: true, asset: serializeAsset(asset) };
    }
    if (session.status !== "open") return reply.code(404).send({ error: "upload_session_not_found" });

    let completion = finishingUploads.get(uploadId);
    if (!completion) {
      if (session.expires_at <= new Date().toISOString()) return reply.code(410).send({ error: "upload_expired" });
      const currentSize = fs.existsSync(session.temp_path) ? fs.statSync(session.temp_path).size : 0;
      if (currentSize !== session.total_bytes) {
        return reply.code(400).send({ error: "incomplete_upload", receivedBytes: currentSize });
      }
      completion = ingest.ingest({
        ownerId: auth.user.id,
        tempFilePath: session.temp_path,
        filename: session.filename,
        mimeType: session.mime_type,
        expectedSha256: session.sha256,
        takenAt: session.taken_at ?? undefined,
      }).then((result) => {
        db.sqlite.prepare("UPDATE upload_sessions SET status = 'completed' WHERE id = ?").run(uploadId);
        return result;
      }).catch((error: unknown) => {
        if (error instanceof UploadHashMismatchError) {
          db.sqlite.prepare("UPDATE upload_sessions SET status = 'failed' WHERE id = ?").run(uploadId);
        }
        throw error;
      }).finally(() => finishingUploads.delete(uploadId));
      finishingUploads.set(uploadId, completion);
    }
    try {
      const result = await completion;
      return reply.code(result.deduplicated ? 200 : 201).send({
        deduplicated: result.deduplicated,
        asset: serializeAsset(result.asset),
      });
    } catch (error) {
      if (error instanceof UploadHashMismatchError) return reply.code(400).send({ error: "sha256_mismatch" });
      throw error;
    }
  });

  // =========================================================================
  // 4. Timeline, Assets, Places & Lightweight Streaming
  // =========================================================================
  app.get("/v1/assets", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const limit = Math.min(Math.max(Number.parseInt(q.limit ?? "120", 10) || 120, 1), 500);
    const offset = Math.max(Number.parseInt(q.offset ?? "0", 10) || 0, 0);

    const clauses: string[] = ["a.trashed_at IS NULL"];
    const params: Array<string | number> = [];

    if (auth.role !== "owner") {
      clauses.push(
        "(a.owner_id = ? OR EXISTS (SELECT 1 FROM album_assets aa JOIN album_members am ON am.album_id = aa.album_id WHERE aa.asset_id = a.id AND am.user_id = ?))"
      );
      params.push(auth.user.id, auth.user.id);
    }

    if (q.year && /^\d{4}$/.test(q.year)) {
      clauses.push("substr(a.taken_at, 1, 4) = ?");
      params.push(q.year);
    }
    if (q.month && /^\d{4}-\d{2}$/.test(q.month)) {
      clauses.push("substr(a.taken_at, 1, 7) = ?");
      params.push(q.month);
    }
    if (q.mediaType === "image" || q.mediaType === "video" || q.mediaType === "live_photo") {
      clauses.push("a.media_type = ?");
      params.push(q.mediaType);
    }
    if (q.favorite === "1" || q.favorite === "true") {
      clauses.push("a.favorite = 1");
    }
    if (q.hasLocation === "1" || q.hasLocation === "true") {
      clauses.push("a.gps_lat IS NOT NULL AND a.gps_lon IS NOT NULL");
    }
    if (q.syncState === "local_only" || q.syncState === "synced_homelab" || q.syncState === "backed_up_gphotos") {
      clauses.push("a.sync_state = ?");
      params.push(q.syncState);
    }
    if (q.albumId) {
      clauses.push("EXISTS (SELECT 1 FROM album_assets aa WHERE aa.asset_id = a.id AND aa.album_id = ?)");
      params.push(q.albumId);
    }
    if (q.search?.trim()) {
      const like = `%${q.search.trim()}%`;
      clauses.push(
        "(a.original_filename LIKE ? OR a.place_name LIKE ? OR a.camera_model LIKE ? OR a.camera_make LIKE ?)"
      );
      params.push(like, like, like, like);
    }

    const where = clauses.join(" AND ");
    const totalRow = db.sqlite
      .prepare(`SELECT COUNT(*) AS c FROM assets a WHERE ${where}`)
      .get(...params) as { c: number };

    const rows = db.sqlite
      .prepare(`SELECT a.* FROM assets a WHERE ${where} ORDER BY a.taken_at DESC, a.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as AssetRow[];

    return {
      total: totalRow.c,
      limit,
      offset,
      assets: rows.map(serializeAsset),
    };
  });

  app.get("/v1/timeline/buckets", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;

    const sql =
      auth.role === "owner"
        ? `SELECT substr(taken_at, 1, 7) AS month, COUNT(*) AS count
           FROM assets WHERE trashed_at IS NULL
           GROUP BY month ORDER BY month DESC`
        : `SELECT substr(a.taken_at, 1, 7) AS month, COUNT(*) AS count
           FROM assets a
           WHERE a.trashed_at IS NULL AND (
             a.owner_id = ? OR EXISTS (
               SELECT 1 FROM album_assets aa JOIN album_members am ON am.album_id = aa.album_id
               WHERE aa.asset_id = a.id AND am.user_id = ?
             )
           )
           GROUP BY month ORDER BY month DESC`;

    const rows =
      auth.role === "owner"
        ? (db.sqlite.prepare(sql).all() as Array<{ month: string; count: number }>)
        : (db.sqlite.prepare(sql).all(auth.user.id, auth.user.id) as Array<{ month: string; count: number }>);

    return { buckets: rows.map((r) => ({ month: r.month, year: r.month.slice(0, 4), count: r.count })) };
  });

  app.get("/v1/places", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;

    const sql =
      auth.role === "owner"
        ? `SELECT * FROM assets WHERE trashed_at IS NULL AND gps_lat IS NOT NULL AND gps_lon IS NOT NULL ORDER BY taken_at DESC LIMIT 500`
        : `SELECT a.* FROM assets a WHERE a.trashed_at IS NULL AND a.gps_lat IS NOT NULL AND a.gps_lon IS NOT NULL
           AND (a.owner_id = ? OR EXISTS (SELECT 1 FROM album_assets aa JOIN album_members am ON am.album_id = aa.album_id WHERE aa.asset_id = a.id AND am.user_id = ?))
           ORDER BY a.taken_at DESC LIMIT 500`;

    const rows = (
      auth.role === "owner"
        ? db.sqlite.prepare(sql).all()
        : db.sqlite.prepare(sql).all(auth.user.id, auth.user.id)
    ) as unknown as AssetRow[];

    // Group by rounded 0.05 deg (~5km) cell or place_name
    const groups = new Map<
      string,
      { key: string; name: string; lat: number; lon: number; count: number; coverAssetId: string; assetIds: string[] }
    >();

    for (const row of rows) {
      const lat = row.gps_lat!;
      const lon = row.gps_lon!;
      const cellKey = row.place_name?.trim() || `${lat.toFixed(1)},${lon.toFixed(1)}`;
      const existing = groups.get(cellKey);
      if (existing) {
        existing.count += 1;
        existing.assetIds.push(row.id);
      } else {
        groups.set(cellKey, {
          key: cellKey,
          name: row.place_name?.trim() || `${lat.toFixed(3)}, ${lon.toFixed(3)}`,
          lat,
          lon,
          count: 1,
          coverAssetId: row.id,
          assetIds: [row.id],
        });
      }
    }

    return { places: [...groups.values()].sort((a, b) => b.count - a.count) };
  });

  app.get("/v1/assets/:id", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL").get(id) as unknown as
      | AssetRow
      | undefined;
    if (!row || !canAccessAsset(auth, row)) {
      return reply.code(404).send({ error: "asset_not_found" });
    }
    return { asset: serializeAsset(row) };
  });

  app.patch("/v1/assets/:id", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL").get(id) as unknown as
      | AssetRow
      | undefined;
    if (!row || (auth.role !== "owner" && row.owner_id !== auth.user.id)) {
      return reply.code(404).send({ error: "asset_not_found" });
    }
    const body = (req.body ?? {}) as { favorite?: boolean; placeName?: string | null };
    const nextFav = body.favorite !== undefined ? (body.favorite ? 1 : 0) : row.favorite;
    const nextPlace = body.placeName !== undefined ? body.placeName : row.place_name;
    db.sqlite.prepare("UPDATE assets SET favorite = ?, place_name = ? WHERE id = ?").run(nextFav, nextPlace, id);
    const updated = db.sqlite.prepare("SELECT * FROM assets WHERE id = ?").get(id) as unknown as AssetRow;
    return { asset: serializeAsset(updated) };
  });

  app.delete("/v1/assets/:id", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ?").get(id) as unknown as AssetRow | undefined;
    if (!row || (auth.role !== "owner" && row.owner_id !== auth.user.id)) {
      return reply.code(404).send({ error: "asset_not_found" });
    }
    db.sqlite.prepare("UPDATE assets SET trashed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    return { ok: true };
  });

  function motionStream(row: AssetRow): string | null {
    if (!row.live_video_rel_path) return row.stream_rel_path;
    const motion = db.sqlite.prepare(
      "SELECT stream_rel_path FROM assets WHERE owner_id = ? AND original_rel_path = ? AND trashed_at IS NULL",
    ).get(row.owner_id, row.live_video_rel_path) as { stream_rel_path: string | null } | undefined;
    return motion?.stream_rel_path ?? null;
  }

  function sendDerivative(req: FastifyRequest, reply: FastifyReply, row: AssetRow, variant: string) {
    const rel = variant === "thumb" ? row.thumb_rel_path
      : variant === "preview" ? (row.preview_rel_path ?? row.thumb_rel_path)
        : motionStream(row);
    if (!rel) return reply.code(404).send({ error: "derivative_unavailable" });
    return sendFileWithRange(req, reply, storage.resolveRelPath(rel), variant === "stream" ? "video/mp4" : "image/webp");
  }

  for (const variant of ["thumb", "preview", "stream"]) {
    app.get(`/v1/assets/:id/${variant}`, async (req, reply) => {
      const auth = requireAuth(req, reply, true);
      if (!auth) return;
      const { id } = req.params as { id: string };
      const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL")
        .get(id) as unknown as AssetRow | undefined;
      if (!row || !canAccessAsset(auth, row)) return reply.code(404).send({ error: "asset_not_found" });
      return sendDerivative(req, reply, row, variant);
    });
  }

  app.get("/v1/assets/:id/hls/:segment", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id, segment } = req.params as { id: string; segment: string };
    if (!/^[\w.-]+\.(m3u8|ts|m4s)$/.test(segment)) {
      return reply.code(400).send({ error: "invalid_hls_segment" });
    }
    const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL").get(id) as unknown as
      | AssetRow
      | undefined;
    if (!row || !canAccessAsset(auth, row) || !row.hls_rel_path) {
      return reply.code(404).send({ error: "hls_not_available" });
    }
    const hlsDir = path.posix.dirname(row.hls_rel_path);
    const full = storage.resolveRelPath(path.posix.join(hlsDir, segment));
    if (!segment.endsWith(".m3u8")) return sendFileWithRange(req, reply, full, "video/mp2t");
    if (!fs.existsSync(full)) return reply.code(404).send({ error: "file_not_found" });
    const playlist = fs.readFileSync(full, "utf8");
    const token = (req.query as { token?: string }).token;
    const body = typeof token === "string" && !req.headers.authorization
      ? playlist.replace(/^[\w.-]+\.(m3u8|ts|m4s)$/gm, (entry) => `${entry}?token=${encodeURIComponent(token)}`)
      : playlist;
    return reply.header("Cache-Control", "private, no-store").type("application/vnd.apple.mpegurl").send(body);
  });

  app.get("/v1/assets/:id/original", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL").get(id) as unknown as
      | AssetRow
      | undefined;
    if (!row || !canAccessAsset(auth, row)) return reply.code(404).send({ error: "asset_not_found" });
    return sendFileWithRange(req, reply, storage.resolveRelPath(row.original_rel_path), row.mime_type, {
      downloadFilename: row.original_filename,
    });
  });

  // =========================================================================
  // 5. Albums, Friend Sharing & Expiring Share Links
  // =========================================================================
  app.get("/v1/albums", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;

    const rows = (
      auth.role === "owner"
        ? db.sqlite
            .prepare(
              `SELECT al.*,
                      (SELECT COUNT(*) FROM album_assets aa WHERE aa.album_id = al.id) AS asset_count,
                      (SELECT COUNT(*) FROM album_members am WHERE am.album_id = al.id) AS member_count,
                      COALESCE(al.cover_asset_id, (SELECT aa.asset_id FROM album_assets aa WHERE aa.album_id = al.id ORDER BY aa.added_at DESC LIMIT 1)) AS effective_cover_id
               FROM albums al ORDER BY al.updated_at DESC`
            )
            .all()
        : db.sqlite
            .prepare(
              `SELECT al.*,
                      (SELECT COUNT(*) FROM album_assets aa WHERE aa.album_id = al.id) AS asset_count,
                      (SELECT COUNT(*) FROM album_members am WHERE am.album_id = al.id) AS member_count,
                      COALESCE(al.cover_asset_id, (SELECT aa.asset_id FROM album_assets aa WHERE aa.album_id = al.id ORDER BY aa.added_at DESC LIMIT 1)) AS effective_cover_id
               FROM albums al
               WHERE al.owner_id = ? OR EXISTS (SELECT 1 FROM album_members am WHERE am.album_id = al.id AND am.user_id = ?)
               ORDER BY al.updated_at DESC`
            )
            .all(auth.user.id, auth.user.id)
    ) as unknown as Array<AlbumRow & { asset_count: number; member_count: number; effective_cover_id: string | null }>;

    const membersStmt = db.sqlite.prepare(
      `SELECT u.id, u.username, u.display_name, am.permission
       FROM album_members am JOIN users u ON u.id = am.user_id
       WHERE am.album_id = ?`
    );

    return {
      albums: rows.map((r) => ({
        id: r.id,
        ownerId: r.owner_id,
        title: r.title,
        description: r.description,
        coverAssetId: r.effective_cover_id,
        assetCount: r.asset_count,
        memberCount: r.member_count,
        shared: r.member_count > 0 || r.owner_id !== auth.user.id,
        members: (membersStmt.all(r.id) as Array<{ id: string; username: string; display_name: string; permission: string }>).map(
          (m) => ({
            userId: m.id,
            username: m.username,
            displayName: m.display_name,
            permission: m.permission,
          })
        ),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  });

  function canAddAssets(auth: AuthContext, ids: string[]): boolean {
    const find = db.sqlite.prepare("SELECT owner_id FROM assets WHERE id = ? AND trashed_at IS NULL");
    return ids.every((id) => {
      if (typeof id !== "string") return false;
      const asset = find.get(id) as { owner_id: string } | undefined;
      return Boolean(asset && (auth.role === "owner" || asset.owner_id === auth.user.id));
    });
  }

  app.post("/v1/albums", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const body = (req.body ?? {}) as { title?: string; description?: string; assetIds?: string[] };
    const title = body.title?.trim();
    if (!title) return reply.code(400).send({ error: "title_required" });
    if (Array.isArray(body.assetIds) && !canAddAssets(auth, body.assetIds)) {
      return reply.code(404).send({ error: "asset_not_found" });
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const firstAsset = Array.isArray(body.assetIds) && body.assetIds.length > 0 ? body.assetIds[0]! : null;

    db.sqlite
      .prepare(
        "INSERT INTO albums (id, owner_id, title, description, cover_asset_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(id, auth.user.id, title, body.description?.trim() ?? null, firstAsset, now, now);

    if (Array.isArray(body.assetIds)) {
      const insertStmt = db.sqlite.prepare(
        "INSERT OR IGNORE INTO album_assets (album_id, asset_id, added_at, added_by) VALUES (?, ?, ?, ?)"
      );
      for (const assetId of body.assetIds) {
        insertStmt.run(id, assetId, now, auth.user.id);
      }
    }

    return reply.code(201).send({ id, title, description: body.description?.trim() ?? null, createdAt: now });
  });

  app.get("/v1/albums/:id", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(id) as unknown as AlbumRow | undefined;
    if (!album || !canAccessAlbum(auth, album)) {
      return reply.code(404).send({ error: "album_not_found" });
    }
    const assets = db.sqlite
      .prepare(
        `SELECT a.* FROM assets a
         JOIN album_assets aa ON aa.asset_id = a.id
         WHERE aa.album_id = ? AND a.trashed_at IS NULL
         ORDER BY a.taken_at DESC`
      )
      .all(id) as unknown as AssetRow[];
    const members = db.sqlite
      .prepare(
        `SELECT u.id, u.username, u.display_name, am.permission
         FROM album_members am JOIN users u ON u.id = am.user_id
         WHERE am.album_id = ?`
      )
      .all(id) as Array<{ id: string; username: string; display_name: string; permission: string }>;

    return {
      album: {
        id: album.id,
        ownerId: album.owner_id,
        title: album.title,
        description: album.description,
        coverAssetId: album.cover_asset_id ?? assets[0]?.id ?? null,
        createdAt: album.created_at,
        updatedAt: album.updated_at,
        members: members.map((m) => ({
          userId: m.id,
          username: m.username,
          displayName: m.display_name,
          permission: m.permission,
        })),
      },
      assets: assets.map(serializeAsset),
    };
  });

  app.post("/v1/albums/:id/assets", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(id) as unknown as AlbumRow | undefined;
    if (!album || !canAccessAlbum(auth, album)) return reply.code(404).send({ error: "album_not_found" });

    if (auth.role !== "owner" && album.owner_id !== auth.user.id) {
      const contributor = db.sqlite.prepare(
        "SELECT 1 FROM album_members WHERE album_id = ? AND user_id = ? AND permission = 'contribute'",
      ).get(id, auth.user.id);
      if (!contributor) return reply.code(403).send({ error: "contribute_required" });
    }

    const body = (req.body ?? {}) as { assetIds?: string[] };
    const assetIds = Array.isArray(body.assetIds) ? body.assetIds : [];
    if (!canAddAssets(auth, assetIds)) return reply.code(404).send({ error: "asset_not_found" });
    const now = new Date().toISOString();
    const stmt = db.sqlite.prepare(
      "INSERT OR IGNORE INTO album_assets (album_id, asset_id, added_at, added_by) VALUES (?, ?, ?, ?)"
    );
    for (const assetId of assetIds) {
      stmt.run(id, assetId, now, auth.user.id);
    }
    db.sqlite.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").run(now, id);
    return { ok: true, added: assetIds.length };
  });

  app.delete("/v1/albums/:id/assets/:assetId", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id, assetId } = req.params as { id: string; assetId: string };
    const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(id) as unknown as AlbumRow | undefined;
    if (!album || (auth.role !== "owner" && album.owner_id !== auth.user.id)) {
      return reply.code(404).send({ error: "album_not_found" });
    }
    db.sqlite.prepare("DELETE FROM album_assets WHERE album_id = ? AND asset_id = ?").run(id, assetId);
    return { ok: true };
  });

  app.post("/v1/albums/:id/members", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(id) as unknown as AlbumRow | undefined;
    if (!album || (auth.role !== "owner" && album.owner_id !== auth.user.id)) {
      return reply.code(404).send({ error: "album_not_found" });
    }
    const body = (req.body ?? {}) as { userId?: string; permission?: "view" | "contribute" };
    if (!body.userId || !db.getUserById(body.userId)) {
      return reply.code(400).send({ error: "user_not_found" });
    }
    const perm = body.permission === "contribute" ? "contribute" : "view";
    db.sqlite
      .prepare(
        `INSERT INTO album_members (album_id, user_id, permission, invited_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(album_id, user_id) DO UPDATE SET permission = excluded.permission`
      )
      .run(id, body.userId, perm, new Date().toISOString());
    return { ok: true };
  });

  app.delete("/v1/albums/:id/members/:userId", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id, userId } = req.params as { id: string; userId: string };
    const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(id) as unknown as AlbumRow | undefined;
    if (!album || (auth.role !== "owner" && album.owner_id !== auth.user.id)) {
      return reply.code(404).send({ error: "album_not_found" });
    }
    db.sqlite.prepare("DELETE FROM album_members WHERE album_id = ? AND user_id = ?").run(id, userId);
    return { ok: true };
  });

  app.delete("/v1/albums/:id", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(id) as unknown as AlbumRow | undefined;
    if (!album || (auth.role !== "owner" && album.owner_id !== auth.user.id)) {
      return reply.code(404).send({ error: "album_not_found" });
    }
    db.sqlite.prepare("DELETE FROM albums WHERE id = ?").run(id);
    return { ok: true };
  });

  // Expiring Share Links
  app.post("/v1/shares", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const body = (req.body ?? {}) as {
      albumId?: string;
      assetId?: string;
      title?: string;
      expiresInHours?: number | null;
      allowDownload?: boolean;
    };
    if (Boolean(body.albumId) === Boolean(body.assetId)) {
      return reply.code(400).send({ error: "album_or_asset_required" });
    }
    if (body.albumId) {
      const album = db.sqlite.prepare("SELECT owner_id FROM albums WHERE id = ?").get(body.albumId) as
        { owner_id: string } | undefined;
      if (!album || (auth.role !== "owner" && album.owner_id !== auth.user.id)) {
        return reply.code(404).send({ error: "album_not_found" });
      }
    }
    if (body.assetId && !canAddAssets(auth, [body.assetId])) {
      return reply.code(404).send({ error: "asset_not_found" });
    }

    const token = randomBytes(24).toString("base64url");
    const tokenHash = sha256Hex(token);
    const id = randomUUID();
    const now = new Date();
    const hours = body.expiresInHours ?? 168;
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
      return reply.code(400).send({ error: "invalid_share_expiration" });
    }
    const expiresAt = new Date(now.getTime() + hours * 3_600_000).toISOString();

    db.sqlite
      .prepare(
        `INSERT INTO share_links (
          id, token_hash, token_preview, album_id, asset_id, created_by, title, allow_download, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        tokenHash,
        token.slice(0, 8),
        body.albumId ?? null,
        body.assetId ?? null,
        auth.user.id,
        body.title?.trim() ?? null,
        body.allowDownload === false ? 0 : 1,
        expiresAt,
        now.toISOString()
      );

    return reply.code(201).send({
      id,
      token,
      sharePath: `/share/${token}`,
      shareUrl: config.publicUrls[0] ? `${config.publicUrls[0].replace(/\/+$/, "")}/share/${token}` : null,
      apiPath: `/v1/public/shares/${token}`,
      albumId: body.albumId ?? null,
      assetId: body.assetId ?? null,
      title: body.title?.trim() ?? null,
      allowDownload: body.allowDownload !== false,
      expiresAt,
      createdAt: now.toISOString(),
    });
  });

  app.get("/v1/shares", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const rows = db.sqlite
      .prepare(
        `SELECT * FROM share_links
         WHERE revoked_at IS NULL AND (? = 'owner' OR created_by = ?)
         ORDER BY created_at DESC`
      )
      .all(auth.role, auth.user.id) as unknown as ShareLinkRow[];
    return {
      shares: rows.map((r) => ({
        id: r.id,
        tokenPreview: r.token_preview,
        albumId: r.album_id,
        assetId: r.asset_id,
        title: r.title,
        allowDownload: r.allow_download === 1,
        expiresAt: r.expires_at,
        expired: r.expires_at ? Date.now() > new Date(r.expires_at).getTime() : false,
        createdAt: r.created_at,
      })),
    };
  });

  app.delete("/v1/shares/:id", async (req, reply) => {
    const auth = requireAuth(req, reply, true);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const res = db.sqlite
      .prepare("UPDATE share_links SET revoked_at = ? WHERE id = ? AND (? = 'owner' OR created_by = ?)")
      .run(new Date().toISOString(), id, auth.role, auth.user.id);
    if (res.changes === 0) return reply.code(404).send({ error: "share_not_found" });
    return { ok: true };
  });

  function resolveValidShare(token: string): ShareLinkRow | null {
    const row = db.sqlite
      .prepare("SELECT * FROM share_links WHERE token_hash = ? AND revoked_at IS NULL")
      .get(sha256Hex(token)) as unknown as ShareLinkRow | undefined;
    if (!row) return null;
    if (row.expires_at && Date.now() > new Date(row.expires_at).getTime()) return null;
    return { ...row };
  }

  app.get("/v1/public/shares/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    const share = resolveValidShare(token);
    if (!share) return reply.code(404).send({ error: "share_invalid_or_expired" });

    let assets: AssetRow[] = [];
    let title = share.title;
    if (share.album_id) {
      const album = db.sqlite.prepare("SELECT * FROM albums WHERE id = ?").get(share.album_id) as unknown as
        | AlbumRow
        | undefined;
      title = title ?? album?.title ?? "Álbum compartilhado";
      assets = db.sqlite
        .prepare(
          `SELECT a.* FROM assets a
           JOIN album_assets aa ON aa.asset_id = a.id
           WHERE aa.album_id = ? AND a.trashed_at IS NULL
           ORDER BY a.taken_at DESC`
        )
        .all(share.album_id) as unknown as AssetRow[];
    } else if (share.asset_id) {
      const asset = db.sqlite
        .prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL")
        .get(share.asset_id) as unknown as AssetRow | undefined;
      if (asset) assets = [asset];
      title = title ?? asset?.original_filename ?? "Foto compartilhada";
    }

    return {
      title,
      allowDownload: share.allow_download === 1,
      expiresAt: share.expires_at,
      assets: assets.map((a) => ({
        ...serializeAsset(a),
        originalRelPath: null,
        gphotos: { mediaId: null, backedUpAt: null, lastError: null, attempts: 0, nextRetryAt: null },
        urls: {
          thumb: a.thumb_rel_path ? `/v1/public/shares/${token}/assets/${a.id}/thumb` : null,
          preview: a.preview_rel_path || a.thumb_rel_path ? `/v1/public/shares/${token}/assets/${a.id}/preview` : null,
          original: share.allow_download === 1 ? `/v1/public/shares/${token}/assets/${a.id}/original` : null,
          stream: a.stream_rel_path || a.live_video_rel_path ? `/v1/public/shares/${token}/assets/${a.id}/stream` : null,
          hls: null,
        },
      })),
    };
  });

  app.get("/v1/public/shares/:token/assets/:assetId/:variant", async (req, reply) => {
    const { token, assetId, variant } = req.params as { token: string; assetId: string; variant: string };
    const share = resolveValidShare(token);
    if (!share) return reply.code(404).send({ error: "share_invalid_or_expired" });

    let allowed = false;
    if (share.asset_id === assetId) allowed = true;
    else if (share.album_id) {
      const inAlbum = db.sqlite
        .prepare("SELECT 1 FROM album_assets WHERE album_id = ? AND asset_id = ?")
        .get(share.album_id, assetId);
      allowed = Boolean(inAlbum);
    }
    if (!allowed) return reply.code(404).send({ error: "asset_not_in_share" });

    const row = db.sqlite.prepare("SELECT * FROM assets WHERE id = ? AND trashed_at IS NULL").get(assetId) as unknown as
      | AssetRow
      | undefined;
    if (!row) return reply.code(404).send({ error: "asset_not_found" });

    if (["thumb", "preview", "stream"].includes(variant)) {
      return sendDerivative(req, reply, row, variant);
    }
    if (variant === "original" && share.allow_download === 1) {
      return sendFileWithRange(req, reply, storage.resolveRelPath(row.original_rel_path), row.mime_type, {
        downloadFilename: row.original_filename,
      });
    }
    return reply.code(403).send({ error: "variant_not_allowed" });
  });

  // =========================================================================
  // 6. Google Photos Redundancy Admin API
  // =========================================================================
  app.get("/v1/admin/redundancy/status", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    return redundancy.getStatus();
  });

  app.patch("/v1/admin/redundancy/config", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as {
      enabled?: boolean;
      adapter?: RedundancyAdapterKind;
      dryRun?: boolean;
      rcloneRemote?: string;
      rcloneDestPath?: string;
      oauthClientId?: string;
      rateLimitPerMin?: number;
      maxRetries?: number;
      batchSize?: number;
    };
    const updated = db.updateRedundancyConfig(body);
    return { config: updated, status: await redundancy.getStatus() };
  });

  app.post("/v1/admin/redundancy/run", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const summary = await redundancy.runCycle(true);
    return { summary, status: await redundancy.getStatus() };
  });

  app.post("/v1/admin/redundancy/retry-failed", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    const resetCount = redundancy.retryFailed();
    return { ok: true, resetCount };
  });

  // =========================================================================
  // 7. Serve built Web PWA SPA (if present)
  // =========================================================================
  if (fs.existsSync(config.webDistDir)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: "/",
      wildcard: false,
    });

    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/v1/") || req.url.startsWith("/.well-known/") || req.url === "/healthz") {
        return reply.code(404).send({ error: "not_found" });
      }
      const indexHtml = path.join(config.webDistDir, "index.html");
      if (fs.existsSync(indexHtml)) {
        return reply.type("text/html").send(fs.createReadStream(indexHtml));
      }
      return reply.code(404).send({ error: "not_found" });
    });
  }

  if (options.startWorker !== false) {
    redundancy.start();
  }

  return {
    app,
    config,
    db,
    storage,
    pipeline,
    ingest,
    pairing,
    redundancy,
    close: async () => {
      await app.close();
      await redundancy.stop();
      db.close();
    },
  };
}
