import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { sha256Hex } from "../src/pairing/pairing-v2.js";
import { loadConfig } from "../src/config.js";
import { createFototecaServer } from "../src/http/app.js";
import type { RedundancyAdapter } from "../src/redundancy/types.js";

test("Google Photos redundancy worker: dry-run, retry backoff, and non-blocking unconfigured OAuth", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-redundancy-"));

  let flakyCalls = 0;
  const mockFlakyAdapter: RedundancyAdapter = {
    kind: "rclone",
    async checkReady() {
      return { ready: true, configured: true };
    },
    async uploadAsset(ctx) {
      assert.equal(sha256Hex(fs.readFileSync(ctx.originalFilePath)), ctx.asset.sha256);
      flakyCalls += 1;
      if (flakyCalls === 1) {
        return { ok: false, retryable: true, message: "Simulated transient network timeout" };
      }
      return { ok: true, remoteId: `mock-gp-${ctx.asset.id.slice(0, 8)}`, message: "Uploaded OK" };
    },
  };

  const ctx = await createFototecaServer(loadConfig({ dataDir: tmpDir }), {
    customRedundancyAdapters: [mockFlakyAdapter],
    startWorker: false,
  });

  try {
    // 1. Even with gphotos_oauth unconfigured, local uploads work cleanly without ever blocking
    await ctx.app.inject({
      method: "PATCH",
      url: "/v1/admin/redundancy/config",
      payload: { enabled: true, adapter: "gphotos_oauth", dryRun: false },
    });

    const img = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 80, g: 160, b: 90 } } })
      .jpeg()
      .toBuffer();

    const uploadRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/assets/upload",
      headers: { "content-type": "image/jpeg", "x-file-name": "redundancy_test.jpg" },
      payload: img,
    });
    assert.equal(uploadRes.statusCode, 201);
    const assetId = uploadRes.json().asset.id as string;

    const oauthRun = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/run" });
    assert.equal(oauthRun.statusCode, 200);
    assert.equal(oauthRun.json().summary.ran, false);
    assert.equal(oauthRun.json().status.readiness.configured, false);

    // 2. Switch to mock rclone adapter: first attempt fails and schedules backoff retry
    await ctx.app.inject({
      method: "PATCH",
      url: "/v1/admin/redundancy/config",
      payload: { enabled: true, adapter: "rclone", dryRun: false, maxRetries: 3 },
    });

    const run1 = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/run" });
    assert.equal(run1.statusCode, 200);
    assert.equal(run1.json().summary.failed, 1);
    assert.equal(run1.json().status.counts.syncedHomelab, 1);
    assert.equal(run1.json().status.counts.failedPendingRetry, 1);

    const deferred = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/run" });
    assert.equal(deferred.json().summary.processed, 0);
    assert.equal(flakyCalls, 1);

    // 3. Reset failed backoff and run again -> transitions synced_homelab -> backed_up_gphotos
    const retryRes = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/retry-failed" });
    assert.equal(retryRes.statusCode, 200);
    assert.equal(retryRes.json().resetCount, 1);

    const run2 = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/run" });
    assert.equal(run2.statusCode, 200);
    assert.equal(run2.json().summary.succeeded, 1);
    assert.equal(run2.json().status.counts.backedUpGphotos, 1);

    const assetCheck = await ctx.app.inject({ method: "GET", url: `/v1/assets/${assetId}` });
    assert.equal(assetCheck.json().asset.syncState, "backed_up_gphotos");
    assert.ok(assetCheck.json().asset.gphotos.mediaId.startsWith("mock-gp-"));

    // 4. Dry-run adapter processes new assets cleanly
    const img2 = await sharp({ create: { width: 500, height: 500, channels: 3, background: { r: 190, g: 120, b: 40 } } })
      .jpeg()
      .toBuffer();
    await ctx.app.inject({
      method: "POST",
      url: "/v1/assets/upload",
      headers: { "content-type": "image/jpeg", "x-file-name": "dryrun_test.jpg" },
      payload: img2,
    });

    await ctx.app.inject({
      method: "PATCH",
      url: "/v1/admin/redundancy/config",
      payload: { enabled: true, adapter: "dry_run", dryRun: true },
    });
    const dryRun = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/run" });
    assert.equal(dryRun.statusCode, 200);
    assert.equal(dryRun.json().summary.dryRun, true);
    assert.equal(dryRun.json().summary.succeeded, 1);
    assert.equal(dryRun.json().status.counts.backedUpGphotos, 1);
    assert.equal(dryRun.json().status.counts.syncedHomelab, 1);
    assert.equal(dryRun.json().status.recentLogs[0].status, "dry_run_ok");
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OAuth adapter sends verified original bytes and waits for the Google Photos media ID", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-oauth-"));
  const base = loadConfig({ dataDir: tmpDir });
  const ctx = await createFototecaServer({
    ...base,
    redundancy: {
      ...base.redundancy, enabled: true, adapter: "gphotos_oauth", dryRun: false,
      oauthClientId: "test-client", oauthClientSecret: "test-secret", oauthRefreshToken: "test-refresh",
    },
  }, { startWorker: false });

  try {
    const original = await sharp({ create: { width: 120, height: 100, channels: 3, background: "#337799" } })
      .jpeg().toBuffer();
    const upload = await ctx.app.inject({
      method: "POST", url: "/v1/assets/upload", payload: original,
      headers: { "content-type": "image/jpeg", "x-file-name": "synthetic.jpg" },
    });
    assert.equal(upload.statusCode, 201, upload.body);

    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      seen.push(url);
      assert.equal(init.method, "POST");
      const headers = new Headers(init.headers);
      switch (url) {
        case "https://oauth2.googleapis.com/token":
          assert.equal(new URLSearchParams(String(init.body)).get("grant_type"), "refresh_token");
          return Response.json({ access_token: "test-access", expires_in: 3600 });
        case "https://photoslibrary.googleapis.com/v1/uploads": {
          assert.equal(headers.get("authorization"), "Bearer test-access");
          assert.equal(headers.get("content-length"), String(original.length));
          assert.equal(headers.get("x-goog-upload-content-type"), "image/jpeg");
          const uploaded = await new Response(init.body).arrayBuffer();
          assert.deepEqual(Buffer.from(uploaded), original);
          return new Response("test-upload-token");
        }
        case "https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate":
          assert.equal(headers.get("authorization"), "Bearer test-access");
          assert.deepEqual(JSON.parse(String(init.body)).newMediaItems[0].simpleMediaItem, {
            fileName: "synthetic.jpg", uploadToken: "test-upload-token",
          });
          return Response.json({ newMediaItemResults: [{ status: { code: 0 }, mediaItem: { id: "test-media-id" } }] });
        default:
          throw new Error(`Unexpected connection: ${url}`);
      }
    });

    const run = await ctx.app.inject({ method: "POST", url: "/v1/admin/redundancy/run" });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().summary.succeeded, 1);
    assert.equal(seen.length, 3);
    const stored = await ctx.app.inject({ url: `/v1/assets/${upload.json().asset.id}` });
    assert.equal(stored.json().asset.syncState, "backed_up_gphotos");
    assert.equal(stored.json().asset.gphotos.mediaId, "test-media-id");
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
