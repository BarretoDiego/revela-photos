import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import sharp from "sharp";

import { loadConfig } from "../src/config.js";
import { createFototecaServer } from "../src/http/app.js";

const binary = process.env.REVELA_RUST_BIN ??
  path.resolve(import.meta.dirname, "../rust/target/release/revela-photos");
const hasRust = existsSync(binary);
const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const fixedTime = "2024-04-13T07:23:11.000Z";

function listen(process: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Rust ingest fixture failed to bind")), 10_000);
    process.once("error", (error) => { clearTimeout(timer); reject(error); });
    process.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Rust fixture exited (${code}): ${stderr}`));
    });
    process.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
      const bound = stderr.match(/listening on (127\.0\.0\.1:\d+)/);
      if (bound) {
        clearTimeout(timer);
        resolve(`http://${bound[1]}`);
      }
    });
  });
}

async function startRust(dataDir: string, env?: Record<string, string>) {
  const process = spawn(binary, {
    env: { ...globalThis.process.env, FOTOTECA_DATA_DIR: dataDir, FOTOTECA_HOST: "127.0.0.1", FOTOTECA_PORT: "0", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const origin = await listen(process);
  return {
    send: async <T = any>(method: string, url: string, body?: Uint8Array | object, headers?: Record<string, string>) => {
      const initHeaders = new Headers(headers);
      const payload = body instanceof Uint8Array ? Buffer.from(body) : body === undefined ? undefined : JSON.stringify(body);
      if (body && !(body instanceof Uint8Array)) initHeaders.set("content-type", "application/json");
      const response = await fetch(origin + url, { method, body: payload, headers: initHeaders });
      const bytes = Buffer.from(await response.arrayBuffer());
      const content = response.headers.get("content-type");
      return { status: response.status, headers: response.headers, content, bytes, value: (content?.startsWith("application/json") ? JSON.parse(bytes.toString()) : undefined) as T };
    },
    stop: async () => {
      if (process.exitCode !== null) return;
      const closed = new Promise((resolve) => process.once("exit", resolve));
      process.kill("SIGTERM");
      await closed;
    },
  };
}

async function withLegacyFixture(dataDir: string) {
  return createFototecaServer(loadConfig({ dataDir, demoMode: false }), { startWorker: false });
}

test("Rust upload preserves original bytes, EXIF fallback, derivatives, and SHA-256 repair", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-upload-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const legacy = await withLegacyFixture(path.join(root, "legacy"));
  t.after(() => legacy.close());
  const fixture = await withLegacyFixture(path.join(root, "candidate"));
  await fixture.close();
  const rust = await startRust(path.join(root, "candidate"));
  t.after(() => rust.stop());
  const original = await sharp({ create: { width: 740, height: 480, channels: 3, background: "#55a3b6" } }).png().toBuffer();
  const headers = {
    "content-type": "application/octet-stream",
    "x-file-name": encodeURIComponent("Meta + Teste.png"),
    "x-file-sha256": sha(original),
    "x-taken-at": fixedTime,
    "x-place-name": encodeURIComponent("São Paulo"),
  };
  const before = await legacy.app.inject({ method: "POST", url: "/v1/assets/upload", headers, payload: original });
  const after = await rust.send("POST", "/v1/assets/upload", original, headers);
  assert.equal(before.statusCode, 201);
  assert.equal(after.status, before.statusCode);
  const expected = before.json().asset;
  const actual = after.value.asset;
  for (const field of ["sha256", "filename", "mimeType", "sizeBytes", "takenAt", "width", "height", "originalRelPath", "location", "syncState"]) {
    assert.deepEqual(actual[field], expected[field], field);
  }
  assert.ok(actual.thumbhash);
  assert.deepEqual((await rust.send("GET", actual.urls.original)).bytes, original);
  for (const [variant, width] of [["thumb", 320], ["preview", 740]] as const) {
    const derived = await rust.send("GET", actual.urls[variant]);
    assert.equal(derived.content, "image/webp");
    assert.equal((await sharp(derived.bytes).metadata()).width, width);
  }
  const duplicate = await rust.send("POST", "/v1/assets/upload", original, headers);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.value.asset.id, actual.id);
  await fs.writeFile(path.join(root, "candidate", actual.originalRelPath), Buffer.alloc(original.length, 0x42));
  const verified = () => rust.send("POST", "/v1/sync/verify-free-space", { items: [{ sha256: sha(original), sizeBytes: original.length }] });
  assert.equal((await verified()).value.unsafe[0].reason, "integrity_check_failed");
  assert.equal((await rust.send("POST", "/v1/assets/upload", original, headers)).value.asset.id, actual.id);
  assert.equal((await verified()).value.safeToDelete[0].assetId, actual.id);
  const edited = await rust.send("PATCH", `/v1/assets/${actual.id}`, { favorite: true, placeName: null });
  assert.equal(edited.value.asset.favorite, true);
  assert.equal(edited.value.asset.location, null);
  assert.equal((await rust.send("DELETE", `/v1/assets/${actual.id}`)).status, 200);
  assert.equal((await rust.send("GET", actual.urls.original)).status, 404);
  const restored = await rust.send("POST", "/v1/assets/upload", original, headers);
  assert.equal(restored.value.asset.id, actual.id);
  assert.deepEqual((await rust.send("GET", actual.urls.original)).bytes, original);
});

test("Rust resumes legacy SQLite uploads after restart and completes once under concurrency", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-resume-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const original = await sharp({ create: { width: 820, height: 660, channels: 3, background: "#c65e71" } }).jpeg().toBuffer();
  const input = { filename: "resume.jpg", totalBytes: original.length, sha256: sha(original), takenAt: fixedTime };
  const half = Math.floor(original.length / 2);
  const legacy = await withLegacyFixture(root);
  const first = await legacy.app.inject({ method: "POST", url: "/v1/uploads/init", payload: input });
  assert.equal(first.statusCode, 201);
  const id = first.json().uploadId;
  const url = `/v1/uploads/${id}`;
  const bytesHeaders = { "content-type": "application/octet-stream", "x-upload-offset": "0" };
  const firstPart = await legacy.app.inject({ method: "PATCH", url, headers: bytesHeaders, payload: original.subarray(0, half) });
  assert.equal(firstPart.statusCode, 200);
  await legacy.close();

  let rust = await startRust(root);
  t.after(() => rust.stop());
  const resume = await rust.send("POST", "/v1/uploads/init", input);
  assert.equal(resume.value.uploadId, id);
  assert.equal(resume.value.receivedBytes, half);
  const wrong = await rust.send("PATCH", url, original.subarray(half), bytesHeaders);
  assert.equal(wrong.status, 409);
  assert.equal(wrong.value.expectedOffset, half);
  const incomplete = await rust.send("POST", url + "/complete");
  assert.deepEqual(incomplete.value, { error: "incomplete_upload", receivedBytes: half });
  const segment = await rust.send("PATCH", url, original.subarray(half), { ...bytesHeaders, "x-upload-offset": String(half) });
  assert.equal(segment.value.complete, true);
  await rust.stop();
  rust = await startRust(root);
  const finished = await Promise.all([rust.send("POST", url + "/complete"), rust.send("POST", url + "/complete")]);
  assert.deepEqual(finished.map((r) => r.status).sort(), [200, 201]);
  const item = finished[0].value.asset;
  assert.equal(finished[1].value.asset.id, item.id);
  assert.equal(item.sha256, sha(original));
  assert.deepEqual((await rust.send("GET", item.urls.original)).bytes, original);
  const batch = await rust.send("POST", "/v1/sync/check-hashes", { hashes: [sha(original), "f".repeat(64)] });
  assert.equal(batch.value.existing[sha(original)].assetId, item.id);
  assert.deepEqual(batch.value.missing, ["f".repeat(64)]);
  const bogus = await rust.send("POST", "/v1/uploads/init", { ...input, sha256: "a".repeat(64) });
  const bogusUrl = `/v1/uploads/${bogus.value.uploadId}`;
  assert.equal((await rust.send("PATCH", bogusUrl, original, bytesHeaders)).status, 200);
  const rejected = await rust.send("POST", bogusUrl + "/complete");
  assert.equal(rejected.status, 400);
  assert.equal(rejected.value.error, "sha256_mismatch");
  assert.equal((await rust.send("POST", bogusUrl + "/complete")).status, 404);
});

test("Rust generates real video MP4/HLS and links Live Photo motion", { skip: !hasRust }, async (t) => {
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); }
  catch { return t.skip("FFmpeg unavailable"); }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-motion-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const fixture = await withLegacyFixture(root);
  await fixture.close();
  const rust = await startRust(root);
  t.after(() => rust.stop());
  const source = path.join(root, "fixture.mp4");
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=144x96:r=10",
    "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const original = await fs.readFile(source);
  const video = await rust.send("POST", "/v1/assets/upload", original, {
    "content-type": "video/mp4", "x-file-name": "fixture.mp4",
  });
  assert.equal(video.status, 201);
  const asset = video.value.asset;
  assert.equal(asset.durationSec, 1);
  assert.ok(asset.urls.hls);
  assert.ok(asset.urls.stream);
  assert.ok(asset.thumbhash);
  const index = await rust.send("GET", asset.urls.hls);
  assert.match(index.bytes.toString(), /low\.m3u8/);
  assert.match(index.bytes.toString(), /high\.m3u8/);
  const still = await sharp({ create: { width: 144, height: 96, channels: 3, background: "#c89abd" } }).jpeg().toBuffer();
  const image = await rust.send("POST", "/v1/assets/upload", still, { "content-type": "image/jpeg", "x-file-name": "still.jpg" });
  const link = await rust.send("POST", "/v1/sync/live-photos", { imageSha256: sha(still), videoSha256: sha(original) });
  assert.equal(link.status, 200);
  const live = await rust.send("GET", `/v1/assets/${image.value.asset.id}`);
  assert.equal(live.value.asset.mediaType, "live_photo");
  const part = await rust.send("GET", live.value.asset.urls.stream, undefined, { range: "bytes=0-15" });
  assert.equal(part.status, 206);
  assert.equal(part.bytes.length, 16);
});

test("Rust preserves legacy album permissions and scoped public shares over HTTP", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-shares-"));
  const legacy = await withLegacyFixture(root);
  const user = legacy.db.createUser("ana", "Ana", "friend");
  const token = "rust-parity-fixture-token";
  legacy.db.createDevice({ userId: user.id, name: "Fixture", platform: "web", role: "friend", tokenHash: sha(Buffer.from(token)) });
  const png = await sharp({ create: { width: 90, height: 80, channels: 3, background: "coral" } }).png().toBuffer();
  const createAsset = async (body: Buffer, auth?: Record<string, string>) => {
    const asset = await legacy.app.inject({
      method: "POST", url: "/v1/assets/upload", payload: body,
      headers: { "content-type": "image/png", "x-file-name": "fixture.png", ...auth },
    });
    assert.equal(asset.statusCode, 201);
    return asset.json().asset.id as string;
  };
  const friend = { authorization: `Bearer ${token}`, "x-forwarded-for": "100.64.5.9" };
  const first = await createAsset(png);
  const second = await createAsset(await sharp(png).flop().resize(89).png().toBuffer(), friend);
  const created = await legacy.app.inject({
    method: "POST", url: "/v1/albums", payload: { title: "Test album", assetIds: [first] },
  });
  assert.equal(created.statusCode, 201);
  const album = `/v1/albums/${created.json().id}`;
  legacy.db.sqlite.prepare("UPDATE assets SET gps_lat = ?, gps_lon = ?, place_name = NULL WHERE id = ?")
    .run(-23.25, 46.75, first);
  legacy.db.sqlite.prepare("UPDATE assets SET gps_lat = ?, gps_lon = ?, place_name = ? WHERE id = ?")
    .run(-22.9, 43.2, "Rio", second);
  const rust = await startRust(root);
  t.after(async () => {
    await rust.stop();
    await legacy.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  const labels = ["id", "title", "description", "ownerId", "coverAssetId", "assetCount", "permission"];
  assert.equal((await rust.send("GET", album, undefined, friend)).status, 404);
  for (const permission of ["view", "contribute"]) {
    assert.equal((await rust.send("POST", album + "/members", { userId: user.id, permission })).status, 200);
    const expected = await legacy.app.inject({ url: album, headers: friend });
    const actual = await rust.send("GET", album, undefined, friend);
    assert.equal(actual.status, expected.statusCode);
    for (const label of labels) assert.deepEqual(actual.value[label], expected.json()[label], label);
    const added = await rust.send("POST", album + "/assets", { assetIds: [second] }, friend);
    assert.equal(added.status, permission === "view" ? 403 : 200);
  }
  for (const endpoint of ["/v1/timeline/buckets", "/v1/places"]) {
    for (const headers of [undefined, friend]) {
      const expected = await legacy.app.inject({ url: endpoint, headers });
      const actual = await rust.send("GET", endpoint, undefined, headers);
      assert.equal(actual.status, expected.statusCode);
      assert.deepEqual(actual.value, expected.json());
    }
  }
  const share = await rust.send("POST", "/v1/shares", { assetId: first, expiresInHours: 1, allowDownload: false });
  assert.equal(share.status, 201);
  const { apiPath, id } = share.value;
  const shown = await rust.send("GET", apiPath);
  const legacyShown = await legacy.app.inject({ url: apiPath });
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.value, legacyShown.json());
  assert.equal(shown.value.assets[0].originalRelPath, null);
  assert.equal(shown.value.assets[0].gphotos.mediaId, null);
  assert.equal((await rust.send("GET", apiPath + "/assets/" + first + "/original")).status, 403);
  assert.equal((await rust.send("GET", apiPath + "/assets/" + second + "/thumb")).status, 404);
  assert.equal((await rust.send("GET", shown.value.assets[0].urls.thumb)).status, 200);
  const downloadable = await rust.send("POST", "/v1/shares", { assetId: first, allowDownload: true });
  const partial = await rust.send("GET", downloadable.value.apiPath + "/assets/" + first + "/original", undefined, { range: "bytes=0-7" });
  assert.equal(partial.status, 206);
  assert.deepEqual(partial.bytes, png.subarray(0, 8));
  legacy.db.sqlite.prepare("UPDATE share_links SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", id);
  assert.equal((await rust.send("GET", apiPath)).status, 404);
  assert.equal((await rust.send("DELETE", "/v1/shares/" + downloadable.value.id)).status, 200);
  assert.equal((await rust.send("GET", downloadable.value.apiPath)).status, 404);
});

test("Rust admin device revocation persists with a private token-hash export", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-devices-"));
  const legacy = await withLegacyFixture(root);
  const token = "revela-admin-fixture-token";
  const user = legacy.db.createUser("friend", "Friend", "friend");
  const device = legacy.db.createDevice({
    userId: user.id, name: "Friend device", platform: "web", role: "friend", tokenHash: sha(Buffer.from(token)),
  });
  const rust = await startRust(root);
  t.after(async () => {
    await rust.stop();
    await legacy.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  const admin = "/v1/admin/devices";
  const friend = { authorization: "Bearer " + token, "x-forwarded-for": "100.64.5.9" };
  assert.equal((await rust.send("GET", admin, undefined, friend)).status, 403);
  assert.deepEqual((await rust.send("GET", admin)).value, (await legacy.app.inject({ url: admin })).json());
  legacy.db.sqlite.prepare("UPDATE devices SET last_seen_at=? WHERE id=?").run(fixedTime, device.id);
  assert.equal((await rust.send("GET", "/v1/assets", undefined, friend)).status, 200);
  const active = (await rust.send("GET", admin)).value.devices[0];
  assert.ok(active.last_seen_at > fixedTime);
  const created = await rust.send("POST", "/v1/admin/users", { username: "JOSÉ-02", displayName: "  José  " });
  assert.equal(created.status, 201);
  assert.equal(created.value.username, "jos-02");
  assert.equal(created.value.displayName, "José");
  assert.deepEqual((await rust.send("GET", "/v1/admin/users")).value, (await legacy.app.inject({ url: "/v1/admin/users" })).json());
  const revoke = admin + "/" + device.id;
  assert.equal((await rust.send("DELETE", revoke)).status, 200);
  assert.equal((await rust.send("DELETE", revoke)).status, 404);
  assert.equal((await rust.send("GET", "/v1/assets", undefined, friend)).status, 401);
  const exported = path.join(root, "devices.json");
  const payload = await fs.readFile(exported, "utf8");
  assert.equal((await fs.stat(exported)).mode & 0o777, 0o600);
  assert.ok(!payload.includes(token));
  assert.equal(JSON.parse(payload).devices[0].tokenHash, device.token_hash);
  assert.ok(JSON.parse(payload).devices[0].revokedAt);
});

test("Rust initializes a fresh volume that the legacy server can reopen", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-fresh-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const dataDir = path.join(root, "new-volume");
  const candidate = await startRust(dataDir);
  t.after(() => candidate.stop());
  const health = await candidate.send("GET", "/healthz");
  assert.equal(health.status, 200);
  const users = await candidate.send("GET", "/v1/admin/users");
  assert.deepEqual(users.value.users.map(({ id }: { id: string }) => id), ["owner-default"]);
  const contents = await candidate.send("GET", "/v1/assets");
  assert.deepEqual(contents.value.assets, []);
  const png = await sharp({ create: { width: 65, height: 49, channels: 3, background: "coral" } }).png().toBuffer();
  const upload = await candidate.send("POST", "/v1/assets/upload", png, { "content-type": "image/png", "x-file-name": "fresh.png" });
  assert.equal(upload.status, 201);
  await candidate.stop();
  const node = await withLegacyFixture(dataDir);
  try {
    const response = await node.app.inject({ url: upload.value.asset.urls.original });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.rawPayload, png);
  } finally {
    await node.close();
  }
});

test("Rust pairing preserves the discovery contract and completes a one-time owner-approved claim", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-pair-"));
  const legacy = await withLegacyFixture(root);
  const rust = await startRust(root);
  t.after(async () => {
    await rust.stop();
    await legacy.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  const manifestPath = "/.well-known/suite-service.json";
  assert.deepEqual((await rust.send("GET", manifestPath)).value, (await legacy.app.inject({ url: manifestPath })).json());
  const sessionPath = "/v1/admin/pair/session";
  assert.equal((await rust.send("POST", sessionPath, { urls: ["https://100.64.0.1"] })).status, 400);
  assert.equal((await rust.send("POST", sessionPath, { urls: ["https://a.example"] }, { "x-forwarded-for": "100.64.0.1" })).status, 401);
  const session = await rust.send("POST", sessionPath, { urls: ["https://h.example:8480"] });
  assert.equal(session.status, 200);
  const uri = new URL(session.value.uri);
  assert.equal(uri.protocol, "fototeca:");
  assert.equal(uri.searchParams.get("v"), "2");
  assert.equal(uri.searchParams.get("pair"), session.value.secret);
  assert.deepEqual(uri.searchParams.getAll("url"), session.value.urls);
  assert.match(session.value.qrSvg, /<svg/);
  const png = Buffer.from(session.value.qrDataUrl.split(",")[1], "base64");
  assert.equal((await sharp(png).metadata()).format, "png");
  const protocol = await import("../src/pairing/pairing-v2.js");
  const claimPath = "/v1/pair/claim";
  const payload = { secret: session.value.secret, nonce: "0123456789abcdef", device: "Phone", platform: "ios" };
  const claims = await Promise.all(Array.from({ length: 5 }, () => rust.send("POST", claimPath, payload)));
  assert.deepEqual(claims.map((claim) => claim.status), [202, 202, 202, 202, 202]);
  assert.equal((await rust.send("POST", claimPath, payload)).value.error, "too_many_claims");
  const first = claims[0].value;
  assert.equal(first.code, protocol.computeVerificationCode(payload.secret, payload.nonce));
  const firstPath = claimPath + "/" + first.requestId;
  assert.equal((await rust.send("GET", firstPath)).status, 401);
  const proof = { "x-pair-secret": payload.secret };
  assert.equal((await rust.send("GET", firstPath, undefined, proof)).value.status, "pending");
  const approvedPath = "/v1/admin/pair/pending/" + first.requestId + "/approve";
  const results = await Promise.all([
    rust.send("POST", approvedPath, {}),
    rust.send("POST", approvedPath, {}),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const approved = await rust.send("GET", firstPath, undefined, proof);
  assert.equal(approved.value.status, "approved");
  const secondPath = claimPath + "/" + claims[1].value.requestId;
  assert.equal((await rust.send("GET", secondPath, undefined, proof)).value.status, "denied");
  const auth = { authorization: "Bearer " + approved.value.token, "x-forwarded-for": "100.64.0.1" };
  const identity = await rust.send("GET", "/v1/pair", undefined, auth);
  assert.deepEqual(identity.value, (await legacy.app.inject({ url: "/v1/pair", headers: auth })).json());
  const exported = path.join(root, "devices.json");
  const deviceFile = await fs.readFile(exported, "utf8");
  assert.equal((await fs.stat(exported)).mode & 0o777, 0o600);
  assert.ok(!deviceFile.includes(approved.value.token));
  assert.equal(JSON.parse(deviceFile).devices[0].tokenHash, sha(Buffer.from(approved.value.token)));
  assert.equal((await rust.send("POST", firstPath + "/ack", undefined, proof)).status, 200);
  assert.equal((await rust.send("GET", firstPath, undefined, proof)).status, 404);
  assert.equal((await rust.send("POST", claimPath, payload)).status, 410);
});

test("Rust serves PWA assets and browser CORS without allowing cross-origin loopback administration", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-pwa-"));
  const web = path.join(root, "web");
  await fs.mkdir(path.join(web, "assets"), { recursive: true });
  const index = "<!doctype html><title>Revela fixture</title>";
  await fs.writeFile(path.join(web, "index.html"), index);
  await fs.writeFile(path.join(web, "assets", "fixture.js"), "console.log('fixture');");
  const rust = await startRust(path.join(root, "data"), { FOTOTECA_WEB_DIST: web });
  t.after(async () => {
    await rust.stop();
    await fs.rm(root, { force: true, recursive: true });
  });
  const share = await rust.send("GET", "/share/public-token");
  assert.equal(share.status, 200);
  assert.match(share.content ?? "", /^text\/html/);
  assert.equal(share.bytes.toString(), index);
  const script = await rust.send("GET", "/assets/fixture.js");
  assert.equal(script.status, 200);
  assert.match(script.content ?? "", /javascript/);
  assert.equal(script.bytes.toString(), "console.log('fixture');");
  assert.equal((await rust.send("HEAD", "/assets/fixture.js")).bytes.length, 0);
  assert.equal((await rust.send("GET", "/v1/invalid")).value.error, "not_found");
  assert.equal((await rust.send("GET", "/.well-known/invalid")).status, 404);
  const origin = "https://browser.example";
  const preflight = await rust.send("OPTIONS", "/v1/uploads/init", undefined, {
    origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type",
  });
  assert.ok(preflight.status >= 200 && preflight.status < 300);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/i);
  assert.equal((await rust.send("GET", "/v1/admin/devices", undefined, { origin })).status, 401);
});

test("Rust demo preserves the synthetic originals, labels, places and sample album across restart", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-demo-"));
  const node = await createFototecaServer(loadConfig({ dataDir: path.join(root, "node"), demoMode: true }), { startWorker: false });
  const dataDir = path.join(root, "rust");
  let rust = await startRust(dataDir, { FOTOTECA_DEMO_MODE: "1" });
  t.after(async () => {
    await rust.stop();
    await node.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  const assetsPath = "/v1/assets";
  const legacy = await node.app.inject({ url: assetsPath });
  const ads = (await rust.send("GET", assetsPath)).value.assets;
  assert.equal(ads.length, 4);
  const fields = ["filename", "mimeType", "takenAt", "width", "height", "location", "favorite", "syncState"];
  for (const [i, old] of legacy.json().assets.entries()) {
    for (const field of fields) assert.deepEqual(ads[i][field], old[field], field);
    assert.deepEqual((await rust.send("GET", ads[i].urls.original)).bytes.subarray(0, 2), Buffer.from([0xff, 0xd8]));
  }
  const album = (await rust.send("GET", "/v1/albums")).value.albums[0];
  assert.equal(album.title, "Viagens & Luz Natural");
  assert.equal(album.assetCount, 4);
  assert.equal((await rust.send("GET", assetsPath, undefined, { "x-forwarded-for": "100.64.0.1" })).status, 401);
  await rust.stop();
  rust = await startRust(dataDir, { FOTOTECA_DEMO_MODE: "1" });
  assert.deepEqual((await rust.send("GET", assetsPath)).value.assets.map(({ id }: { id: string }) => id),
    ads.map(({ id }: { id: string }) => id));
  assert.equal((await rust.send("GET", "/v1/albums")).value.albums[0].id, album.id);
});

test("Rust redundancy preserves local access, retry state, dry runs and provider confirmation", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-redundancy-"));
  const commands = path.join(root, "bin");
  const captured = path.join(root, "backup.bin");
  const permit = path.join(root, "allow-backup");
  await fs.mkdir(commands);
  await fs.writeFile(path.join(commands, "rclone"), `#!/bin/sh
case "$1" in
  version) exit 0 ;;
  listremotes) echo "fixture:" ;;
  copyto)
    if [ ! -f "$TEST_REVELA_PERMIT" ]; then
      printf '%s\n' "provider message contains a secret" >&2
      exit 1
    fi
    cp "$6" "$TEST_REVELA_CAPTURE"
    ;;
esac
`, { mode: 0o755 });
  const rust = await startRust(path.join(root, "data"), {
    PATH: commands + path.delimiter + process.env.PATH,
    TEST_REVELA_CAPTURE: captured, TEST_REVELA_PERMIT: permit,
    FOTOTECA_GPHOTOS_OAUTH_CLIENT_ID: "", FOTOTECA_GPHOTOS_OAUTH_CLIENT_SECRET: "", FOTOTECA_GPHOTOS_OAUTH_REFRESH_TOKEN: "",
  });
  t.after(async () => {
    await rust.stop();
    await fs.rm(root, { force: true, recursive: true });
  });
  const base = "/v1/admin/redundancy";
  const original = await sharp({ create: { width: 60, height: 52, channels: 3, background: "green" } }).png().toBuffer();
  const uploaded = await rust.send("POST", "/v1/assets/upload", original, { "content-type": "image/png", "x-file-name": "redundancy.png" });
  assert.equal(uploaded.status, 201);
  const initial = await rust.send("GET", base + "/status");
  assert.equal(initial.value.counts.syncedHomelab, 1);
  assert.equal(initial.value.running, false);
  const dry = await rust.send("POST", base + "/run");
  assert.deepEqual(dry.value.summary, { ran: true, processed: 1, succeeded: 1, failed: 0, dryRun: true, adapter: "dry_run" });
  assert.equal(dry.value.status.counts.backedUpGphotos, 0);

  let patched = await rust.send("PATCH", base + "/config", { adapter: "gphotos_oauth", dryRun: false });
  assert.equal(patched.value.status.readiness.configured, false);
  assert.equal((await rust.send("POST", base + "/run")).value.summary.ran, false);
  patched = await rust.send("PATCH", base + "/config", { adapter: "rclone", rcloneRemote: "fixture:album" });
  assert.equal(patched.value.status.readiness.configured, true);
  const failed = await rust.send("POST", base + "/run");
  assert.equal(failed.value.summary.failed, 1);
  assert.equal(failed.value.status.counts.failedPendingRetry, 1);
  assert.ok(!JSON.stringify(failed.value).includes("provider message contains a secret"));
  assert.deepEqual((await rust.send("GET", uploaded.value.asset.urls.original)).bytes, original);
  assert.equal((await rust.send("POST", base + "/run")).value.summary.processed, 0);
  const reset = await rust.send("POST", base + "/retry-failed");
  assert.equal(reset.value.resetCount, 1);
  await fs.writeFile(permit, "");
  const confirmed = await rust.send("POST", base + "/run");
  assert.equal(confirmed.value.summary.succeeded, 1);
  assert.equal(confirmed.value.status.counts.backedUpGphotos, 1);
  assert.deepEqual(await fs.readFile(captured), original);
});

test("the packaged Rust owner-token command issues legacy-compatible credentials", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-cli-"));
  const rust = await startRust(root);
  t.after(async () => {
    await rust.stop();
    await fs.rm(root, { force: true, recursive: true });
  });
  const token = execFileSync(binary, ["owner-token", "Owner browser"], {
    env: { ...process.env, FOTOTECA_DATA_DIR: root },
    encoding: "utf8",
  }).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  const auth = { authorization: "Bearer " + token, "x-forwarded-for": "100.64.0.1" };
  assert.equal((await rust.send("GET", "/v1/pair", undefined, auth)).value.role, "owner");
  const devicePath = path.join(root, "devices.json");
  const exported = JSON.parse(await fs.readFile(devicePath, "utf8"));
  assert.equal((await fs.stat(devicePath)).mode & 0o777, 0o600);
  assert.equal(exported.devices[0].name, "Owner browser");
  assert.equal(exported.devices[0].tokenHash, sha(Buffer.from(token)));
});

test("Rust preserves empty JSON request and JavaScript integer handling", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-json-"));
  const legacy = await withLegacyFixture(root);
  const rust = await startRust(root);
  t.after(async () => {
    await rust.stop();
    await legacy.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  for (const url of ["/v1/albums", "/v1/shares", "/v1/uploads/init", "/v1/sync/check-hashes"]) {
    const expected = await legacy.app.inject({ method: "POST", url });
    const actual = await rust.send("POST", url);
    assert.equal(actual.status, expected.statusCode, url);
    assert.deepEqual(actual.value, expected.json(), url);
  }
  const listing = "/v1/assets?limit=12x&offset=1.5";
  assert.deepEqual((await rust.send("GET", listing)).value, (await legacy.app.inject({ url: listing })).json());
  const input = Buffer.from('{"filename":"numbers.png","sha256":"' + "f".repeat(64) + '","totalBytes":42.0,"chunkSize":6.5536e4}');
  const initialized = await rust.send("POST", "/v1/uploads/init", input, { "content-type": "application/json" });
  assert.equal(initialized.status, 201);
  assert.equal(initialized.value.chunkSize, 65_536);
});

test("Rust preserves uploaded SVG bytes and produces raster derivatives", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-svg-"));
  const rust = await startRust(root);
  t.after(async () => {
    await rust.stop();
    await fs.rm(root, { force: true, recursive: true });
  });
  const original = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="#123456"/></svg>');
  const uploaded = await rust.send("POST", "/v1/assets/upload", original, {
    "content-type": "image/svg+xml", "x-file-name": "fixture.svg",
  });
  assert.equal(uploaded.status, 201);
  const asset = uploaded.value.asset;
  assert.equal(asset.width, 200);
  assert.equal(asset.height, 120);
  assert.match(asset.thumbhash, /./);
  const restored = await rust.send("GET", asset.urls.original);
  assert.deepEqual(restored.bytes, original);
  assert.match(restored.headers.get("content-disposition") ?? "", /^attachment/);
  for (const variant of ["thumb", "preview"]) {
    const bytestream = await rust.send("GET", asset.urls[variant]);
    assert.equal(bytestream.content, "image/webp");
    assert.equal((await sharp(bytestream.bytes).metadata()).width, 200);
  }
});

test("Rust drains in-progress scheduled backups cleanly on shutdown", { skip: !hasRust }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "revela-rust-backup-shutdown-"));
  const toolsDir = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  const started = path.join(root, "started");
  const finished = path.join(root, "finished");
  await fs.mkdir(toolsDir);
  await fs.writeFile(path.join(toolsDir, "rclone"), `#!/bin/sh
case "$1" in
  version) exit 0 ;;
  listremotes) echo "fixture:" ;;
  copyto)
    touch "$TEST_REVELA_STARTED"
    sleep 1
    touch "$TEST_REVELA_FINISHED"
    ;;
esac
`, { mode: 0o755 });
  const rust = await startRust(dataDir, {
    PATH: toolsDir + path.delimiter + process.env.PATH,
    TEST_REVELA_STARTED: started, TEST_REVELA_FINISHED: finished,
    FOTOTECA_GPHOTOS_ENABLED: "1", FOTOTECA_GPHOTOS_ADAPTER: "rclone",
    FOTOTECA_GPHOTOS_DRY_RUN: "0", FOTOTECA_GPHOTOS_RCLONE_REMOTE: "fixture:", FOTOTECA_GPHOTOS_POLL_MS: "500",
  });
  t.after(async () => {
    await rust.stop();
    await fs.rm(root, { force: true, recursive: true });
  });
  const original = await sharp({ create: { width: 65, height: 45, channels: 3, background: "teal" } }).png().toBuffer();
  const uploaded = await rust.send("POST", "/v1/assets/upload", original, {
    "content-type": "image/png", "x-file-name": "finish.png",
  });
  assert.equal(uploaded.status, 201);
  const deadline = Date.now() + 5000;
  while (!existsSync(started) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(existsSync(started));
  assert.ok(!existsSync(finished));
  await rust.stop();
  assert.ok(existsSync(finished));
  const legacy = await withLegacyFixture(dataDir);
  try {
    const asset = (await legacy.app.inject({ url: "/v1/assets/" + uploaded.value.asset.id })).json().asset;
    assert.equal(asset.syncState, "backed_up_gphotos");
  } finally {
    await legacy.close();
  }
});
