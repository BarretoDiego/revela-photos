import QRCode from "qrcode";
import type { FototecaConfig } from "../config.js";
import type { FototecaDatabase, UserRole, UserRow } from "../db/database.js";
import {
  buildPairingUri,
  computeVerificationCode,
  constantTimeHexEquals,
  formatVerificationCode,
  generateDeviceToken,
  generatePairSecret,
  generateRequestId,
  sha256Hex,
} from "./pairing-v2.js";

const SECRET_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CLAIM_TTL_MS = 120 * 1000; // 120 seconds
const REDELIVERY_TTL_MS = 60 * 1000; // 60 seconds
const MAX_CLAIMS_PER_SECRET = 5;

const CLAIM_RATE_LIMIT_PER_MIN = 10;
const POLL_RATE_LIMIT_PER_MIN = 90;

interface PairSession {
  secret: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  claimCount: number;
  uri: string;
  urls: string[];
  fp?: string;
}

export type ClaimStatus = "pending" | "approved" | "denied" | "expired";

interface PairClaim {
  requestId: string;
  secret: string;
  device: string;
  platform: string;
  nonce: string;
  code: string;
  status: ClaimStatus;
  createdAt: number;
  expiresAt: number;
  clientIp: string;
  approvedPayload?: {
    token: string;
    deviceId: string;
    role: UserRole;
    user: UserRow;
    expiresAt: number;
  };
}

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  public allow(key: string, maxPerMinute: number, now = Date.now()): boolean {
    const windowStart = now - 60_000;
    const list = this.hits.get(key) ?? [];
    const fresh = list.filter((ts) => ts > windowStart);
    if (fresh.length >= maxPerMinute) {
      this.hits.set(key, fresh);
      return false;
    }
    fresh.push(now);
    this.hits.set(key, fresh);
    return true;
  }
}

export class PairingManager {
  private readonly sessions = new Map<string, PairSession>();
  private readonly claims = new Map<string, PairClaim>();
  private readonly claimLimiter = new SlidingWindowRateLimiter();
  private readonly pollLimiter = new SlidingWindowRateLimiter();

  constructor(
    private readonly config: FototecaConfig,
    private readonly db: FototecaDatabase
  ) {}

  public async createSession(urlsOverride?: string[]): Promise<{
    secret: string;
    uri: string;
    qrSvg: string;
    qrDataUrl: string;
    expiresAt: string;
    urls: string[];
    fp?: string;
  }> {
    this.pruneExpired();
    const secret = generatePairSecret();
    const urls = urlsOverride ?? this.config.publicUrls;

    const uri = buildPairingUri({
      scheme: "fototeca",
      version: 2,
      name: this.config.serverName,
      pair: secret,
      urls,
      fp: this.config.lanTlsFp,
    });

    const now = Date.now();
    const session: PairSession = {
      secret,
      createdAt: now,
      expiresAt: now + SECRET_TTL_MS,
      used: false,
      claimCount: 0,
      uri,
      urls,
      fp: this.config.lanTlsFp,
    };
    this.sessions.set(secret, session);

    const [qrSvg, qrDataUrl] = await Promise.all([
      QRCode.toString(uri, { type: "svg", margin: 1, width: 256 }),
      QRCode.toDataURL(uri, { margin: 1, width: 256 }),
    ]);

    return {
      secret,
      uri,
      qrSvg,
      qrDataUrl,
      expiresAt: new Date(session.expiresAt).toISOString(),
      urls,
      fp: session.fp,
    };
  }

  public submitClaim(input: {
    secret: unknown;
    device: unknown;
    platform: unknown;
    nonce: unknown;
    clientIp: string;
  }):
    | { ok: true; statusCode: 202; body: { requestId: string; code: string; expiresInSec: number } }
    | { ok: false; statusCode: 400 | 404 | 410 | 429; error: string } {
    this.pruneExpired();

    if (!this.claimLimiter.allow(input.clientIp, CLAIM_RATE_LIMIT_PER_MIN)) {
      return { ok: false, statusCode: 429, error: "rate_limited" };
    }

    if (typeof input.secret !== "string" || typeof input.nonce !== "string" ||
        typeof input.device !== "string" || typeof input.platform !== "string") {
      return { ok: false, statusCode: 400, error: "invalid_claim_payload" };
    }
    const secret = input.secret.trim().toLowerCase();
    const nonce = input.nonce.trim();
    const device = input.device.trim().slice(0, 80);
    const platform = (input.platform.trim() || "unknown").slice(0, 32);

    if (!secret || !/^[0-9a-f]{32}$/.test(secret) || !nonce || !/^[0-9a-f]{16}$/i.test(nonce) || !device) {
      return { ok: false, statusCode: 400, error: "invalid_claim_payload" };
    }

    const session = this.sessions.get(secret);
    if (!session) {
      return { ok: false, statusCode: 404, error: "unknown_or_expired_secret" };
    }
    if (session.used) {
      return { ok: false, statusCode: 410, error: "secret_used" };
    }
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(secret);
      return { ok: false, statusCode: 410, error: "secret_expired" };
    }
    if (session.claimCount >= MAX_CLAIMS_PER_SECRET) {
      return { ok: false, statusCode: 429, error: "too_many_claims" };
    }

    session.claimCount += 1;
    const requestId = generateRequestId();
    const code = computeVerificationCode(secret, nonce);
    const now = Date.now();
    const claim: PairClaim = {
      requestId,
      secret,
      device,
      platform,
      nonce,
      code,
      status: "pending",
      createdAt: now,
      expiresAt: now + CLAIM_TTL_MS,
      clientIp: input.clientIp,
    };
    this.claims.set(requestId, claim);

    return {
      ok: true,
      statusCode: 202,
      body: {
        requestId,
        code,
        expiresInSec: Math.round(CLAIM_TTL_MS / 1000),
      },
    };
  }

  public pollClaim(
    requestId: string,
    headerSecret: string | undefined,
    clientIp: string
  ):
    | {
        ok: true;
        body:
          | { status: "pending" | "denied" | "expired" }
          | {
              status: "approved";
              token: string;
              deviceId: string;
              role: UserRole;
              user: { id: string; username: string; displayName: string; role: UserRole };
            };
      }
    | { ok: false; statusCode: 401 | 404 | 429; error: string } {
    this.pruneExpired();

    if (!this.pollLimiter.allow(clientIp, POLL_RATE_LIMIT_PER_MIN)) {
      return { ok: false, statusCode: 429, error: "rate_limited" };
    }

    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, statusCode: 404, error: "claim_not_found" };
    }
    const provided = (headerSecret ?? "").trim().toLowerCase();
    if (!provided || !constantTimeHexEquals(provided, claim.secret)) {
      return { ok: false, statusCode: 401, error: "invalid_pair_secret" };
    }

    if (claim.status === "pending" && Date.now() > claim.expiresAt) {
      claim.status = "expired";
    }

    if (claim.status === "approved") {
      if (!claim.approvedPayload || Date.now() > claim.approvedPayload.expiresAt) {
        claim.approvedPayload = undefined;
        return { ok: true, body: { status: "expired" } };
      }
      return {
        ok: true,
        body: {
          status: "approved",
          token: claim.approvedPayload.token,
          deviceId: claim.approvedPayload.deviceId,
          role: claim.approvedPayload.role,
          user: {
            id: claim.approvedPayload.user.id,
            username: claim.approvedPayload.user.username,
            displayName: claim.approvedPayload.user.display_name,
            role: claim.approvedPayload.user.role,
          },
        },
      };
    }

    return { ok: true, body: { status: claim.status } };
  }

  public ackClaim(
    requestId: string,
    headerSecret: string | undefined
  ): { ok: true } | { ok: false; statusCode: 401 | 404; error: string } {
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, statusCode: 404, error: "claim_not_found" };
    }
    const provided = (headerSecret ?? "").trim().toLowerCase();
    if (!provided || !constantTimeHexEquals(provided, claim.secret)) {
      return { ok: false, statusCode: 401, error: "invalid_pair_secret" };
    }
    claim.approvedPayload = undefined;
    this.claims.delete(requestId);
    return { ok: true };
  }

  public listPendingClaims(): Array<{
    requestId: string;
    device: string;
    platform: string;
    code: string;
    formattedCode: string;
    expiresAt: string;
    createdAt: string;
  }> {
    this.pruneExpired();
    const out: Array<{
      requestId: string;
      device: string;
      platform: string;
      code: string;
      formattedCode: string;
      expiresAt: string;
      createdAt: string;
    }> = [];
    for (const claim of this.claims.values()) {
      if (claim.status === "pending") {
        out.push({
          requestId: claim.requestId,
          device: claim.device,
          platform: claim.platform,
          code: claim.code,
          formattedCode: formatVerificationCode(claim.code),
          expiresAt: new Date(claim.expiresAt).toISOString(),
          createdAt: new Date(claim.createdAt).toISOString(),
        });
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public approveClaim(
    requestId: string,
    options: { role?: UserRole; userId?: string; friendName?: string } = {}
  ):
    | { ok: true; deviceId: string; role: UserRole; user: UserRow }
    | { ok: false; statusCode: 404 | 409; error: string } {
    this.pruneExpired();
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, statusCode: 404, error: "claim_not_found" };
    }
    if (claim.status !== "pending") {
      return { ok: false, statusCode: 409, error: `claim_is_${claim.status}` };
    }

    const session = this.sessions.get(claim.secret);
    if (!session || session.used) {
      return { ok: false, statusCode: 409, error: "secret_used" };
    }

    const role: UserRole = options.role === "friend" ? "friend" : "owner";
    let user: UserRow;
    if (options.userId) {
      const existing = this.db.getUserById(options.userId);
      if (!existing) {
        return { ok: false, statusCode: 404, error: "user_not_found" };
      }
      user = existing;
    } else if (role === "friend") {
      const display = options.friendName?.trim() || claim.device;
      user = this.db.createUser(display.toLowerCase().replace(/\s+/g, "-"), display, "friend");
    } else {
      user = this.db.getDefaultOwner();
    }

    const token = generateDeviceToken();
    const tokenHash = sha256Hex(token);
    const device = this.db.createDevice({
      userId: user.id,
      name: claim.device,
      platform: claim.platform,
      role: user.role,
      tokenHash,
    });

    session.used = true;
    claim.status = "approved";
    claim.approvedPayload = {
      token,
      deviceId: device.id,
      role: user.role,
      user,
      expiresAt: Date.now() + REDELIVERY_TTL_MS,
    };

    // Single approval invalidates the secret and denies all other pending claims for that secret
    for (const other of this.claims.values()) {
      if (other.requestId !== claim.requestId && other.secret === claim.secret && other.status === "pending") {
        other.status = "denied";
      }
    }

    return { ok: true, deviceId: device.id, role: user.role, user };
  }

  public denyClaim(requestId: string): { ok: true } | { ok: false; statusCode: 404; error: string } {
    const claim = this.claims.get(requestId);
    if (!claim) {
      return { ok: false, statusCode: 404, error: "claim_not_found" };
    }
    claim.status = "denied";
    claim.approvedPayload = undefined;
    return { ok: true };
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [secret, session] of this.sessions.entries()) {
      if (now > session.expiresAt + 60_000) {
        this.sessions.delete(secret);
      }
    }
    for (const [id, claim] of this.claims.entries()) {
      if (claim.status === "pending" && now > claim.expiresAt) {
        claim.status = "expired";
      }
      if (claim.approvedPayload && now > claim.approvedPayload.expiresAt) {
        claim.approvedPayload = undefined;
      }
      if (now > claim.expiresAt + 5 * 60_000) {
        this.claims.delete(id);
      }
    }
  }
}

export function extractClientIp(remoteAddress: string | undefined, xForwardedFor: string | string[] | undefined): string {
  // Per Pairing v2 spec: respect the last hop of X-Forwarded-For behind tailscale serve
  if (xForwardedFor) {
    const raw = Array.isArray(xForwardedFor) ? xForwardedFor[xForwardedFor.length - 1] : xForwardedFor;
    const parts = raw
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1]!;
    }
  }
  return remoteAddress || "127.0.0.1";
}

export function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}
