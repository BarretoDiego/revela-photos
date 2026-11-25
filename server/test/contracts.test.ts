import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig, type FototecaConfig } from "../src/config.js";
import { createFototecaServer } from "../src/http/app.js";
import { PairingManager } from "../src/pairing/manager.js";
import { seedDemoLibraryIfEmpty } from "../src/media/demo-seed.js";

const routes = ["https://photos.test.ts.net:8480", "https://photos.mesh.example.org:8480"];
const remote = { host: "photos.mesh.example.org", "x-forwarded-for": "192.0.2.10" };

async function setup(t: TestContext, overrides: Partial<FototecaConfig> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "fototeca-contracts-"));
  let runtime: Awaited<ReturnType<typeof createFototecaServer>> | undefined;
  t.after(async () => {
    try {
      await runtime?.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const config = loadConfig({ dataDir, publicUrls: routes, demoMode: false, ...overrides });
  runtime = await createFototecaServer(config, { startWorker: false });
  return runtime;
}

test("HTTP pairing rejects non-string claim fields before passing them to the manager", async (t) => {
  const { app } = await setup(t);
  const valid = { secret: "a".repeat(32), nonce: "0123456789abcdef", device: "Tablet", platform: "web" };
  for (const [field, value] of Object.entries({ secret: 42, nonce: [], device: {}, platform: true })) {
    const response = await app.inject({
      method: "POST", url: "/v1/pair/claim", headers: remote,
      payload: { ...valid, [field]: value },
    });
    assert.equal(response.statusCode, 400, field);
    assert.equal(response.json().error, "invalid_claim_payload");
  }
});

test("pairing expires unattended requests and clears approved token redelivery after 60 seconds", async (t) => {
  let clock = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => clock);
  const { config, db } = await setup(t);
  const pairing = new PairingManager(config, db);
  const session = await pairing.createSession();
  const claim = (secret: string) => pairing.submitClaim({
    secret, device: "Tablet", platform: "web", nonce: "0123456789abcdef", clientIp: "192.0.2.10",
  });
  const pending = claim(session.secret);
  assert.ok(pending.ok);
  clock += 120_001;
  const poll = (requestId: string, secret: string) => pairing.pollClaim(requestId, secret, "192.0.2.10");
  assert.deepEqual(poll(pending.body.requestId, session.secret), { ok: true, body: { status: "expired" } });
  assert.deepEqual(pairing.approveClaim(pending.body.requestId), { ok: false, statusCode: 409, error: "claim_is_expired" });

  clock += 480_000;
  assert.deepEqual(claim(session.secret), { ok: false, statusCode: 410, error: "secret_expired" });
  const fresh = await pairing.createSession();
  const accepted = claim(fresh.secret);
  assert.ok(accepted.ok);
  const requestId = accepted.body.requestId;
  assert.equal(pairing.approveClaim(requestId).ok, true);
  const first = poll(requestId, fresh.secret);
  assert.ok(first.ok && first.body.status === "approved");
  assert.match(first.body.token, /^[a-f0-9]{64}$/);
  assert.deepEqual(poll(requestId, fresh.secret), first);
  clock += 60_001;
  assert.deepEqual(poll(requestId, fresh.secret), { ok: true, body: { status: "expired" } });
});

test("public manifest advertises a working health path while remote library and admin routes require credentials", async (t) => {
  const { app } = await setup(t);
  const response = await app.inject({ url: "/.well-known/suite-service.json", headers: remote });
  assert.equal(response.statusCode, 200);
  const info = response.json();
  assert.deepEqual(Object.keys(info).sort(), [
    "app", "capabilities", "displayName", "healthPath", "license", "pairing", "schemaVersion", "suite", "version",
  ]);
  assert.ok(info.version);
  assert.ok(info.displayName);
  assert.ok(info.capabilities.includes("sync"));
  assert.equal(info.healthPath, "/healthz");
  const health = await app.inject({ url: info.healthPath, headers: remote });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().ok, true);
  for (const url of ["/v1/assets", "/v1/admin/devices", "/v1/admin/redundancy/status"]) {
    const unauthorized = await app.inject({ url, headers: remote });
    assert.equal(unauthorized.statusCode, 401, url);
  }
});

test("demo mode seeds synthetic images and metadata once while preserving owner-only access", async (t) => {
  const previous = process.env.FOTOTECA_DEMO_MODE;
  process.env.FOTOTECA_DEMO_MODE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.FOTOTECA_DEMO_MODE;
    else process.env.FOTOTECA_DEMO_MODE = previous;
  });
  const { app, db, ingest } = await setup(t, { demoMode: loadConfig().demoMode });
  const owner = await app.inject({ url: "/v1/assets", headers: { host: "localhost" } });
  assert.equal(owner.statusCode, 200);
  const { total, assets } = owner.json();
  assert.ok(total > 1);
  assert.equal(total, assets.length);
  assert.ok(assets.some((asset: { favorite: boolean }) => asset.favorite));
  const asset = assets[0];
  const thumb = await app.inject({ url: asset.urls.thumb, headers: { host: "localhost" } });
  assert.equal(thumb.statusCode, 200);
  assert.match(String(thumb.headers["content-type"]), /^image\/webp/);
  assert.equal((await app.inject({ url: asset.urls.thumb, headers: remote })).statusCode, 401);

  await seedDemoLibraryIfEmpty(db, ingest);
  const again = await app.inject({ url: "/v1/assets", headers: { host: "localhost" } });
  assert.deepEqual(again.json().assets, assets);
});

test("public photo shares redact storage metadata, restrict originals, and expire", async (t) => {
  const { app } = await setup(t, { demoMode: true });
  const local = { host: "localhost" };
  const assets = (await app.inject({ url: "/v1/assets", headers: local })).json().assets;
  const [shared, unshared] = assets;
  const response = await app.inject({
    method: "POST", url: "/v1/shares", headers: local,
    payload: { assetId: shared.id, title: "A sample", allowDownload: false, expiresInHours: 1 },
  });
  assert.equal(response.statusCode, 201);
  const created = response.json();
  const publicView = await app.inject({ url: created.apiPath, headers: remote });
  assert.equal(publicView.statusCode, 200);
  const { assets: visible, allowDownload } = publicView.json();
  assert.equal(allowDownload, false);
  assert.deepEqual(visible.map(({ id }: { id: string }) => id), [shared.id]);
  assert.equal(visible[0].originalRelPath, null);
  assert.equal(visible[0].gphotos.mediaId, null);
  assert.equal(visible[0].urls.original, null);
  assert.equal((await app.inject({ url: visible[0].urls.thumb, headers: remote })).statusCode, 200);
  assert.equal((await app.inject({ url: `${created.apiPath}/assets/${shared.id}/original`, headers: remote })).statusCode, 403);
  assert.equal((await app.inject({ url: `${created.apiPath}/assets/${unshared.id}/thumb`, headers: remote })).statusCode, 404);

  t.mock.method(Date, "now", () => Date.parse(created.expiresAt) + 1);
  const expired = await app.inject({ url: created.apiPath, headers: remote });
  assert.equal(expired.statusCode, 404);
  assert.equal(expired.json().error, "share_invalid_or_expired");
});

test("OAuth timeout keeps uploaded media available locally and schedules a retry", async (t) => {
  const { app } = await setup(t, {
    demoMode: true,
    redundancy: {
      ...loadConfig().redundancy, enabled: true, adapter: "gphotos_oauth", dryRun: false,
      oauthClientId: "fixture-client", oauthClientSecret: "fixture-secret", oauthRefreshToken: "fixture-refresh",
    },
  });
  const { assets } = (await app.inject({ url: "/v1/assets", headers: { host: "localhost" } })).json();
  const asset = assets.find((item: { syncState: string }) => item.syncState === "synced_homelab");
  assert.ok(asset);

  const expired = AbortSignal.abort(new DOMException("fixture timeout", "TimeoutError"));
  const timeout = t.mock.method(AbortSignal, "timeout", () => expired);
  const request = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return Response.json({ access_token: "fixture-access" });
  });
  const response = await app.inject({ method: "POST", url: "/v1/admin/redundancy/run", headers: { host: "localhost" } });
  assert.equal(response.statusCode, 200);
  const result = response.json().summary;
  assert.ok(result.failed > 0);
  assert.equal(result.succeeded, 0);
  assert.ok(request.mock.calls.length > 0);
  assert.ok(timeout.mock.calls.every(({ arguments: [ms] }) => ms === 20_000));
  assert.ok(request.mock.calls.every(({ arguments: [url] }) => url === "https://oauth2.googleapis.com/token"));

  const details = await app.inject({ url: `/v1/assets/${asset.id}`, headers: { host: "localhost" } });
  assert.equal(details.statusCode, 200);
  const after = details.json().asset;
  assert.equal(after.gphotos.mediaId, null);
  assert.equal(after.gphotos.attempts, 1);
  assert.ok(Date.parse(after.gphotos.nextRetryAt) > Date.now());
  assert.equal((await app.inject({ url: after.urls.original, headers: { host: "localhost" } })).statusCode, 200);
});
