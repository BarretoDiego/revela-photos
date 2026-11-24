import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import sharp from "sharp";
import { loadConfig } from "../src/config.js";
import { createFototecaServer } from "../src/http/app.js";
import { generateNonce, sha256Hex } from "../src/pairing/pairing-v2.js";

async function createSampleJpeg(color: { r: number; g: number; b: number }, width = 1800, height = 1200): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: color },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

test("Suite discovery manifest, upload, SHA-256 dedup, derivatives, resumable upload, free-space verify & friend sharing", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-e2e-"));
  const ctx = await createFototecaServer(loadConfig({ dataDir: tmpDir, publicUrls: ["https://lab.mesh.example.com:8480"] }), { startWorker: false });

  try {
    // 1. Discovery manifest matches Barreto Suite schema v1
    const manifestRes = await ctx.app.inject({ method: "GET", url: "/.well-known/suite-service.json" });
    assert.equal(manifestRes.statusCode, 200);
    const manifest = manifestRes.json();
    assert.equal(manifest.suite, "barreto-suite");
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.app, "fototeca");
    assert.equal(manifest.pairing.version, 2);
    assert.equal(manifest.pairing.scheme, "fototeca://pair");
    assert.equal(manifest.pairing.claimPath, "/v1/pair/claim");
    assert.equal(manifest.license, "AGPL-3.0-or-later");

    const healthRes = await ctx.app.inject({ method: "GET", url: "/healthz" });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.json().ok, true);

    // 2. Single-shot upload + derivative generation (thumb 320px WebP, preview 1600px WebP, thumbhash)
    const img1 = await sharp({ create: { width: 2000, height: 1400, channels: 3, background: "#1e78c8" } })
      .jpeg({ quality: 90 }).withExif({
        IFD0: { Make: "Fototeca", Model: "Synthetic camera" },
        IFD3: { GPSLatitudeRef: "S", GPSLatitude: "23/1 30/1 0/1", GPSLongitudeRef: "W", GPSLongitude: "46/1 30/1 0/1" },
      }).toBuffer();
    const sha1 = sha256Hex(img1);

    const up1 = await ctx.app.inject({
      method: "POST",
      url: "/v1/assets/upload",
      headers: {
        "content-type": "image/jpeg",
        "x-file-name": encodeURIComponent("viagem_serra.jpg"),
        "x-file-sha256": sha1,
        "x-taken-at": "2026-08-15T14:30:00.000Z",
        "x-place-name": encodeURIComponent("Campos do Jordão"),
      },
      payload: img1,
    });
    assert.equal(up1.statusCode, 201);
    const body1 = up1.json();
    assert.equal(body1.deduplicated, false);
    assert.equal(body1.asset.sha256, sha1);
    assert.equal(body1.asset.syncState, "synced_homelab");
    assert.equal(body1.asset.originalRelPath, `library/2026/08/${sha1}_viagem_serra.jpg`);
    assert.equal(body1.asset.camera.model, "Synthetic camera");
    assert.equal(body1.asset.location.lat, -23.5);
    assert.equal(body1.asset.location.lon, -46.5);
    assert.ok(body1.asset.thumbhash && body1.asset.thumbhash.length > 10);

    // Verify 320px WebP thumbnail & 1600px WebP preview & untouched original bytes
    const thumbRes = await ctx.app.inject({ method: "GET", url: `/v1/assets/${body1.asset.id}/thumb` });
    assert.equal(thumbRes.statusCode, 200);
    assert.equal(thumbRes.headers["content-type"], "image/webp");
    const thumbMeta = await sharp(thumbRes.rawPayload).metadata();
    assert.ok((thumbMeta.width ?? 0) <= 320);

    const previewRes = await ctx.app.inject({ method: "GET", url: `/v1/assets/${body1.asset.id}/preview` });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(previewRes.headers["content-type"], "image/webp");
    const previewMeta = await sharp(previewRes.rawPayload).metadata();
    assert.ok((previewMeta.width ?? 0) <= 1600 && (previewMeta.width ?? 0) > 320);

    const origRes = await ctx.app.inject({ method: "GET", url: `/v1/assets/${body1.asset.id}/original` });
    assert.equal(origRes.statusCode, 200);
    assert.equal(sha256Hex(origRes.rawPayload), sha1, "Original bytes must remain 100% untouched");

    // 3. Re-uploading identical bytes deduplicates cleanly
    const dupRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/assets/upload",
      headers: {
        "content-type": "image/jpeg",
        "x-file-name": "copia_mesma_foto.jpg",
      },
      payload: img1,
    });
    assert.equal(dupRes.statusCode, 200);
    assert.equal(dupRes.json().deduplicated, true);
    assert.equal(dupRes.json().asset.id, body1.asset.id);

    // 4. Resumable chunked upload flow
    const img2 = await createSampleJpeg({ r: 210, g: 90, b: 60 }, 1600, 1200);
    const sha2 = sha256Hex(img2);
    const splitAt = Math.floor(img2.length / 2);

    const initRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/uploads/init",
      payload: {
        filename: "chunked_sunset.jpg",
        mimeType: "image/jpeg",
        totalBytes: img2.length,
        sha256: sha2,
        takenAt: "2026-09-01T18:00:00.000Z",
      },
    });
    assert.equal(initRes.statusCode, 201);
    const { uploadId } = initRes.json() as { uploadId: string };

    const p1 = await ctx.app.inject({
      method: "PATCH",
      url: `/v1/uploads/${uploadId}`,
      headers: { "content-type": "application/octet-stream", "x-upload-offset": "0" },
      payload: img2.subarray(0, splitAt),
    });
    assert.equal(p1.statusCode, 200);
    assert.equal(p1.json().complete, false);

    const resumed = await ctx.app.inject({
      method: "POST", url: "/v1/uploads/init",
      payload: { filename: "chunked_sunset.jpg", totalBytes: img2.length, sha256: sha2 },
    });
    assert.equal(resumed.json().uploadId, uploadId);
    assert.equal(resumed.json().receivedBytes, splitAt);

    const staleOffset = await ctx.app.inject({
      method: "PATCH", url: `/v1/uploads/${uploadId}`,
      headers: { "content-type": "application/octet-stream", "x-upload-offset": "0" },
      payload: img2.subarray(0, splitAt),
    });
    assert.equal(staleOffset.statusCode, 409);
    assert.equal(staleOffset.json().expectedOffset, splitAt);

    const p2 = await ctx.app.inject({
      method: "PATCH",
      url: `/v1/uploads/${uploadId}`,
      headers: { "content-type": "application/octet-stream", "x-upload-offset": String(splitAt) },
      payload: img2.subarray(splitAt),
    });
    assert.equal(p2.statusCode, 200);
    assert.equal(p2.json().complete, true);

    const complete = () => ctx.app.inject({ method: "POST", url: `/v1/uploads/${uploadId}/complete` });
    const [completeRes, parallelComplete] = await Promise.all([complete(), complete()]);
    assert.equal(completeRes.statusCode, 201);
    const asset2 = completeRes.json().asset;
    assert.equal(asset2.sha256, sha2);
    assert.equal(parallelComplete.json().asset.id, asset2.id);
    const repeatedComplete = await complete();
    assert.equal(repeatedComplete.statusCode, 200);
    assert.equal(repeatedComplete.json().asset.id, asset2.id);

    // 5. Batch check-hashes & safe verify-free-space
    const missingSha = "f".repeat(64);
    const checkRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/sync/check-hashes",
      payload: { hashes: [sha1, sha2, missingSha] },
    });
    assert.equal(checkRes.statusCode, 200);
    assert.ok(checkRes.json().existing[sha1]);
    assert.ok(checkRes.json().existing[sha2]);
    assert.deepEqual(checkRes.json().missing, [missingSha]);

    const freeRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/sync/verify-free-space",
      payload: {
        items: [
          { sha256: sha1, sizeBytes: img1.length },
          { sha256: missingSha, sizeBytes: 1234 },
        ],
      },
    });
    assert.equal(freeRes.statusCode, 200);
    assert.equal(freeRes.json().safeToDelete.length, 1);
    assert.equal(freeRes.json().safeToDelete[0].sha256, sha1);
    assert.equal(freeRes.json().unsafe.length, 1);
    assert.equal(freeRes.json().unsafe[0].reason, "not_in_homelab");

    const originalPath = ctx.storage.resolveRelPath(asset2.originalRelPath);
    fs.writeFileSync(originalPath, Buffer.alloc(img2.length, 0x42));
    const corruptionCheck = await ctx.app.inject({
      method: "POST", url: "/v1/sync/verify-free-space", payload: { items: [{ sha256: sha2, sizeBytes: img2.length }] },
    });
    assert.equal(corruptionCheck.json().safeToDelete.length, 0);
    assert.equal(corruptionCheck.json().unsafe[0].reason, "integrity_check_failed");
    const repairUpload = await ctx.app.inject({
      method: "POST", url: "/v1/assets/upload", payload: img2,
      headers: { "content-type": "image/jpeg", "x-file-name": "repair.jpg" },
    });
    assert.equal(repairUpload.json().asset.id, asset2.id);
    assert.equal(sha256Hex(fs.readFileSync(originalPath)), sha2);

    // 6. Friend isolation + shared album + expiring share link
    const pairSession = (await ctx.app.inject({ method: "POST", url: "/v1/admin/pair/session", payload: {} })).json() as {
      secret: string;
    };
    const fClaim = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/pair/claim",
        payload: { secret: pairSession.secret, device: "Ana iPhone", platform: "ios", nonce: generateNonce() },
      })
    ).json() as { requestId: string };
    const fApprove = (
      await ctx.app.inject({
        method: "POST",
        url: `/v1/admin/pair/pending/${fClaim.requestId}/approve`,
        payload: { role: "friend", friendName: "Ana" },
      })
    ).json() as { user: { id: string } };
    const fPoll = (
      await ctx.app.inject({
        method: "GET",
        url: `/v1/pair/claim/${fClaim.requestId}`,
        headers: { "x-pair-secret": pairSession.secret },
      })
    ).json() as { token: string };

    // Friend cannot access admin routes
    const friendAdminAttempt = await ctx.app.inject({
      method: "GET",
      url: "/v1/admin/devices",
      headers: { authorization: `Bearer ${fPoll.token}`, "x-forwarded-for": "100.64.5.9" },
    });
    assert.equal(friendAdminAttempt.statusCode, 403);

    // Friend initially sees 0 private owner assets
    const friendAssetsBefore = await ctx.app.inject({
      method: "GET",
      url: "/v1/assets",
      headers: { authorization: `Bearer ${fPoll.token}`, "x-forwarded-for": "100.64.5.9" },
    });
    assert.equal(friendAssetsBefore.json().assets.length, 0);

    const privateShare = await ctx.app.inject({
      method: "POST", url: "/v1/shares",
      headers: { authorization: `Bearer ${fPoll.token}` },
      payload: { assetId: asset2.id, expiresInHours: 24 },
    });
    assert.equal(privateShare.statusCode, 404);

    const unrelatedBrowser = await ctx.app.inject({
      method: "GET", url: "/v1/admin/devices", headers: { origin: "https://unrelated.example.com" },
    });
    assert.equal(unrelatedBrowser.statusCode, 401);

    // Owner creates album with asset1 and shares with Ana
    const albumRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/albums",
      payload: { title: "Férias na Serra", assetIds: [body1.asset.id] },
    });
    const albumId = albumRes.json().id as string;
    await ctx.app.inject({
      method: "POST",
      url: `/v1/albums/${albumId}/members`,
      payload: { userId: fApprove.user.id, permission: "view" },
    });

    // Friend now sees ONLY the shared asset (asset1), still NOT private asset2
    const friendAssetsAfter = await ctx.app.inject({
      method: "GET",
      url: "/v1/assets",
      headers: { authorization: `Bearer ${fPoll.token}`, "x-forwarded-for": "100.64.5.9" },
    });
    assert.equal(friendAssetsAfter.json().assets.length, 1);
    assert.equal(friendAssetsAfter.json().assets[0].id, body1.asset.id);

    // Expiring share link works publicly without Bearer token
    const shareRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/shares",
      payload: { albumId, expiresInHours: 24, allowDownload: true },
    });
    assert.equal(shareRes.statusCode, 201);
    const { id: shareId, token: shareToken, shareUrl } = shareRes.json() as { id: string; token: string; shareUrl: string };
    assert.equal(shareUrl, `https://lab.mesh.example.com:8480/share/${shareToken}`);

    const publicRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/public/shares/${shareToken}`,
      headers: { "x-forwarded-for": "100.64.5.20" },
    });
    assert.equal(publicRes.statusCode, 200);
    assert.equal(publicRes.json().assets.length, 1);
    assert.equal(publicRes.json().assets[0].id, body1.asset.id);
    ctx.db.sqlite.prepare("UPDATE share_links SET expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", shareId);
    const expiredShare = await ctx.app.inject({ url: `/v1/public/shares/${shareToken}` });
    assert.equal(expiredShare.statusCode, 404);
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("FFmpeg MOV ingest, video poster, adaptive HLS, MP4 range, and Live Photo integrity", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-video-"));
  const ctx = await createFototecaServer(loadConfig({ dataDir: tmpDir }), { startWorker: false });

  try {
    const fixture = path.join(tmpDir, "motion.mov");
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=800x480:rate=24",
      "-t", "4.5", "-metadata", "creation_time=2026-05-08T12:00:00Z",
      "-c:v", "libx264", "-preset", "ultrafast", fixture,
    ]);
    const bytes = fs.readFileSync(fixture);
    const hash = sha256Hex(bytes);
    const upload = await ctx.app.inject({
      method: "POST", url: "/v1/assets/upload", payload: bytes,
      headers: { "content-type": "application/octet-stream", "x-file-name": "motion.mov", "x-file-sha256": hash },
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const asset = upload.json().asset;
    assert.equal(asset.mimeType, "video/quicktime");
    assert.equal(asset.takenAt, "2026-05-08T12:00:00.000Z");
    assert.ok(asset.thumbhash);
    assert.ok(asset.durationSec > 4);
    const poster = await ctx.app.inject({ url: asset.urls.thumb });
    assert.equal(poster.statusCode, 200);
    assert.equal((await sharp(poster.rawPayload).metadata()).width, 320);

    const ranged = await ctx.app.inject({ url: asset.urls.stream, headers: { range: "bytes=0-63" } });
    assert.equal(ranged.statusCode, 206, ranged.body);
    assert.equal(ranged.headers["content-type"], "video/mp4");
    assert.equal(ranged.rawPayload.length, 64);
    assert.equal(ranged.rawPayload.subarray(4, 8).toString(), "ftyp");
    const tail = await ctx.app.inject({ url: asset.urls.stream, headers: { range: "bytes=-16" } });
    assert.equal(tail.statusCode, 206);
    assert.equal(tail.rawPayload.length, 16);

    const master = await ctx.app.inject({ url: asset.urls.hls });
    assert.equal(master.statusCode, 200, upload.body);
    assert.equal(master.headers["content-type"], "application/vnd.apple.mpegurl");
    assert.equal(master.body.match(/#EXT-X-STREAM-INF/g)?.length, 2);
    for (const file of ["low.m3u8", "high.m3u8"]) {
      const url = asset.urls.hls.replace("index.m3u8", file);
      const playlist = await ctx.app.inject({ url });
      assert.equal(playlist.statusCode, 200);
      assert.match(playlist.body, /#EXT-X-ENDLIST/);
      const segmentName = playlist.body.split("\n").find((line) => line.endsWith(".ts"));
      assert.ok(segmentName);
      const segment = await ctx.app.inject({ url: url.replace(file, segmentName) });
      assert.equal(segment.statusCode, 200);
      assert.equal(segment.headers["content-type"], "video/mp2t");
      assert.equal(segment.rawPayload[0], 0x47);
    }
    const original = await ctx.app.inject({ url: asset.urls.original });
    assert.equal(original.statusCode, 200);
    assert.equal(sha256Hex(original.rawPayload), hash);

    const still = await createSampleJpeg({ r: 20, g: 150, b: 70 }, 640, 480);
    const stillUpload = await ctx.app.inject({
      method: "POST", url: "/v1/assets/upload", payload: still,
      headers: { "content-type": "image/jpeg", "x-file-name": "still.jpg" },
    });
    assert.equal(stillUpload.statusCode, 201);
    const stillAsset = stillUpload.json().asset;
    const linked = await ctx.app.inject({
      method: "POST", url: "/v1/sync/live-photos", payload: { imageSha256: sha256Hex(still), videoSha256: hash },
    });
    assert.equal(linked.statusCode, 200);
    const live = (await ctx.app.inject({ url: `/v1/assets/${stillAsset.id}` })).json().asset;
    assert.equal(live.mediaType, "live_photo");
    const motion = await ctx.app.inject({ url: live.urls.stream, headers: { range: "bytes=0-63" } });
    assert.deepEqual(motion.rawPayload, ranged.rawPayload);
    const free = await ctx.app.inject({
      method: "POST", url: "/v1/sync/verify-free-space",
      payload: { items: [{ sha256: hash, sizeBytes: bytes.length }, { sha256: sha256Hex(still), sizeBytes: still.length }] },
    });
    assert.equal(free.json().safeToDelete.length, 2);
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Synthetic PNG and HEIC retain their original bytes and serve WebP", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-image-formats-"));
  const ctx = await createFototecaServer(loadConfig({ dataDir: tmpDir }), { startWorker: false });

  try {
    const png = path.join(tmpDir, "asset.png");
    const heic = path.join(tmpDir, "asset.heic");
    await sharp({ create: { width: 640, height: 480, channels: 3, background: "#6699aa" } }).png().toFile(png);
    execFileSync("heif-enc", ["-o", heic, png], { stdio: "ignore" });

    for (const [filename, mime] of [[png, "image/png"], [heic, "image/heic"]]) {
      const original = fs.readFileSync(filename);
      const upload = await ctx.app.inject({
        method: "POST", url: "/v1/assets/upload", payload: original,
        headers: { "content-type": "application/octet-stream", "x-file-name": path.basename(filename) },
      });
      assert.equal(upload.statusCode, 201, upload.body);
      const asset = upload.json().asset;
      assert.equal(asset.mimeType, mime);
      assert.equal(asset.sha256, sha256Hex(original));
      assert.ok(asset.urls.thumb);
      const preview = await ctx.app.inject({ url: asset.urls.preview });
      assert.equal(preview.headers["content-type"], "image/webp");
      assert.equal((await sharp(preview.rawPayload).metadata()).width, 640);
      const download = await ctx.app.inject({ url: asset.urls.original });
      assert.deepEqual(download.rawPayload, original);
    }
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
