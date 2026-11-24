import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PAIRING_TEST_VECTOR,
  buildPairingUri,
  computeVerificationCode,
  generateNonce,
  parsePairingUri,
  requiresLanFingerprint,
  sha256Hex,
} from "../src/pairing/pairing-v2.js";
import { systemTlsUrl } from "../src/pairing/route-policy.js";
import { loadConfig } from "../src/config.js";
import { createFototecaServer } from "../src/http/app.js";

import { computeVerificationCodePure } from "../../mobile/src/pairing/hmac.js";

test("Pairing v2 official Suite test vector produces 625877 (server & mobile pure-TS parity)", () => {
  const serverCode = computeVerificationCode(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce);
  const mobileCode = computeVerificationCodePure(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce);
  assert.equal(serverCode, PAIRING_TEST_VECTOR.expectedCode);
  assert.equal(mobileCode, PAIRING_TEST_VECTOR.expectedCode);
  assert.equal(serverCode, "625877");
});

test("Pairing v2 URI build, parse, and LAN TLS fingerprint classification", () => {
  const uri = buildPairingUri({
    scheme: "fototeca",
    version: 2,
    name: "TestHomeLab",
    pair: PAIRING_TEST_VECTOR.secret,
    urls: ["https://my-box.example.ts.net:8480", "https://192.168.1.50:8480"],
    fp: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  });

  const parsed = parsePairingUri(uri);
  assert.equal(parsed.scheme, "fototeca");
  assert.equal(parsed.version, 2);
  assert.equal(parsed.name, "TestHomeLab");
  assert.equal(parsed.pair, PAIRING_TEST_VECTOR.secret);
  assert.deepEqual(parsed.urls, ["https://my-box.example.ts.net:8480", "https://192.168.1.50:8480"]);
  assert.equal(requiresLanFingerprint(parsed.urls[0]!), false);
  assert.equal(requiresLanFingerprint(parsed.urls[1]!), true);
  assert.equal(requiresLanFingerprint("https://100.64.0.10:8480"), true);
});

test("Pairing accepts any system-trusted HTTPS hostname and validates LAN policy", () => {
  const hostnames = ["https://homelab.mesh.example.com", "https://fd-storage.example.com", "https://10.example.com"];
  for (const url of hostnames) {
    assert.equal(requiresLanFingerprint(url), false);
    assert.equal(systemTlsUrl(url), url);
  }
  for (const url of ["https://192.168.0.2", "https://192.168.0.2.nip.local", "https://100.127.5.1",
    "https://127.0.0.2", "https://[fe90::1]", "https://[fd00::1]", "https://[::ffff:192.168.0.1]"]) {
    assert.equal(requiresLanFingerprint(url), true, url);
    assert.throws(() => systemTlsUrl(url), /hostname HTTPS/);
    assert.throws(() => buildPairingUri({
      scheme: "fototeca", version: 2, name: "Lab", pair: PAIRING_TEST_VECTOR.secret, urls: [url],
    }), /fingerprint/);
  }
  for (const url of ["http://mesh.example.com", "https://user@mesh.example.com", "https://mesh.example.com?token=x"]) {
    assert.throws(() => systemTlsUrl(url), /URL HTTPS/);
  }
});

test("Pairing v2 full 4-step HTTP flow, devices.json 0600 hash storage, single-use & revocation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-pair-test-"));
  const cfg = loadConfig({
    dataDir: tmpDir,
    serverName: "LabTest",
    publicUrls: ["https://lab.example.ts.net:8480"],
  });
  const ctx = await createFototecaServer(cfg, { startWorker: false });

  try {
    // 1. Admin creates pairing session
    const sessionRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/admin/pair/session",
      payload: {},
    });
    assert.equal(sessionRes.statusCode, 200);
    const session = sessionRes.json() as { secret: string; uri: string; qrSvg: string };
    assert.match(session.secret, /^[0-9a-f]{32}$/);
    assert.ok(session.uri.startsWith("fototeca://pair?"));
    assert.ok(session.qrSvg.includes("<svg"));

    // 2. Client submits claim
    const nonce = generateNonce();
    const expectedCode = computeVerificationCode(session.secret, nonce);
    const claimRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/pair/claim",
      payload: {
        secret: session.secret,
        device: "Pixel 9 Pro",
        platform: "android",
        nonce,
      },
    });
    assert.equal(claimRes.statusCode, 202);
    const claim = claimRes.json() as { requestId: string; code: string; expiresInSec: number };
    assert.equal(claim.code, expectedCode);
    assert.equal(claim.expiresInSec, 120);

    // Second pending claim on same secret (should get auto-denied when first is approved)
    const claim2Res = await ctx.app.inject({
      method: "POST",
      url: "/v1/pair/claim",
      payload: {
        secret: session.secret,
        device: "Other Device",
        platform: "ios",
        nonce: generateNonce(),
      },
    });
    assert.equal(claim2Res.statusCode, 202);
    const claim2 = claim2Res.json() as { requestId: string };

    // Poll before approval -> pending
    const pendingPoll = await ctx.app.inject({
      method: "GET",
      url: `/v1/pair/claim/${claim.requestId}`,
      headers: { "x-pair-secret": session.secret },
    });
    assert.equal(pendingPoll.statusCode, 200);
    assert.equal(pendingPoll.json().status, "pending");

    // 3. Owner approves claim 1
    const approveRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/pair/pending/${claim.requestId}/approve`,
      payload: { role: "owner" },
    });
    assert.equal(approveRes.statusCode, 200);

    // Secret is now invalidated -> new claim gets 410 secret_used
    const usedRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/pair/claim",
      payload: {
        secret: session.secret,
        device: "Late Device",
        platform: "web",
        nonce: generateNonce(),
      },
    });
    assert.equal(usedRes.statusCode, 410);
    assert.equal(usedRes.json().error, "secret_used");

    // Claim 2 was automatically denied
    const poll2 = await ctx.app.inject({
      method: "GET",
      url: `/v1/pair/claim/${claim2.requestId}`,
      headers: { "x-pair-secret": session.secret },
    });
    assert.equal(poll2.json().status, "denied");

    // Poll approved claim 1 -> delivers token + supports redelivery before ack
    const poll1 = await ctx.app.inject({
      method: "GET",
      url: `/v1/pair/claim/${claim.requestId}`,
      headers: { "x-pair-secret": session.secret },
    });
    assert.equal(poll1.statusCode, 200);
    const approved = poll1.json() as { status: string; token: string; deviceId: string; role: string };
    assert.equal(approved.status, "approved");
    assert.match(approved.token, /^[0-9a-f]{64}$/);
    assert.equal(approved.role, "owner");

    // Verify devices.json has mode 0600 and stores ONLY SHA-256 hash (no plaintext token)
    const devicesJsonPath = path.join(tmpDir, "devices.json");
    const stat = fs.statSync(devicesJsonPath);
    assert.equal(stat.mode & 0o777, 0o600);
    const rawDevices = fs.readFileSync(devicesJsonPath, "utf8");
    assert.ok(!rawDevices.includes(approved.token), "Plaintext token must NEVER be stored on disk");
    assert.ok(rawDevices.includes(sha256Hex(approved.token)), "SHA-256 token hash must be stored");

    // 4. Ack erases cached token from memory
    const ackRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/pair/claim/${claim.requestId}/ack`,
      headers: { "x-pair-secret": session.secret },
    });
    assert.equal(ackRes.statusCode, 200);

    const postAckPoll = await ctx.app.inject({
      method: "GET",
      url: `/v1/pair/claim/${claim.requestId}`,
      headers: { "x-pair-secret": session.secret },
    });
    assert.equal(postAckPoll.statusCode, 404);

    // 5. Authenticated GET /v1/pair succeeds
    const pairCheck = await ctx.app.inject({
      method: "GET",
      url: "/v1/pair",
      headers: {
        authorization: `Bearer ${approved.token}`,
        "x-forwarded-for": "100.64.10.2",
      },
    });
    assert.equal(pairCheck.statusCode, 200);
    assert.equal(pairCheck.json().deviceId, approved.deviceId);
    assert.equal(pairCheck.json().app, "fototeca");

    // 6. Revoke device -> token immediately rejected with 401
    const revokeRes = await ctx.app.inject({
      method: "DELETE",
      url: `/v1/admin/devices/${approved.deviceId}`,
    });
    assert.equal(revokeRes.statusCode, 200);

    const afterRevoke = await ctx.app.inject({
      method: "GET",
      url: "/v1/pair",
      headers: {
        authorization: `Bearer ${approved.token}`,
        "x-forwarded-for": "100.64.10.2",
      },
    });
    assert.equal(afterRevoke.statusCode, 401);
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pairing v2 enforces max 5 claims per secret (429 too_many_claims)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fototeca-maxclaims-"));
  const ctx = await createFototecaServer(loadConfig({ dataDir: tmpDir, publicUrls: ["https://lab.mesh.example.com:8480"] }), { startWorker: false });
  try {
    const session = (await ctx.app.inject({ method: "POST", url: "/v1/admin/pair/session", payload: {} })).json() as {
      secret: string;
    };
    for (let i = 0; i < 5; i += 1) {
      const r = await ctx.app.inject({
        method: "POST",
        url: "/v1/pair/claim",
        payload: { secret: session.secret, device: `Dev-${i}`, platform: "ios", nonce: generateNonce() },
      });
      assert.equal(r.statusCode, 202);
    }
    const sixth = await ctx.app.inject({
      method: "POST",
      url: "/v1/pair/claim",
      payload: { secret: session.secret, device: "Dev-6", platform: "ios", nonce: generateNonce() },
    });
    assert.equal(sixth.statusCode, 429);
    assert.equal(sixth.json().error, "too_many_claims");
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
