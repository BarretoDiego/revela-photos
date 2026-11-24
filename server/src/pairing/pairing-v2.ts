import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { validatePairingRoutes } from "./route-policy.js";
export { requiresLanFingerprint } from "./route-policy.js";

/**
 * Exact implementation of the Suite Pairing v2 protocol (Dita standard).
 *
 * Official test vector:
 *   secret = "00112233445566778899aabbccddeeff"
 *   nonce  = "0123456789abcdef"
 *   code   = "625877"
 */
export const PAIRING_TEST_VECTOR = {
  secret: "00112233445566778899aabbccddeeff",
  nonce: "0123456789abcdef",
  expectedCode: "625877",
} as const;

export interface PairingQrPayload {
  scheme: string;
  version: 2;
  name: string;
  pair: string;
  urls: string[];
  fp?: string;
}

export function generatePairSecret(): string {
  return randomBytes(16).toString("hex");
}

export function generateNonce(): string {
  return randomBytes(8).toString("hex");
}

export function generateRequestId(): string {
  return randomBytes(16).toString("hex");
}

export function generateDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function computeVerificationCode(secretHex: string, nonce: string): string {
  const key = Buffer.from(secretHex, "hex");
  const digest = createHmac("sha256", key).update(nonce, "utf8").digest();
  const num = digest.readUInt32BE(0) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatVerificationCode(code: string): string {
  if (code.length !== 6) return code;
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function buildPairingUri(payload: PairingQrPayload): string {
  validatePairingRoutes(payload.urls, payload.fp?.toLowerCase());
  const params = new URLSearchParams();
  params.set("v", "2");
  params.set("name", payload.name);
  params.set("pair", payload.pair);
  for (const url of payload.urls) {
    params.append("url", url);
  }
  if (payload.fp) {
    params.set("fp", payload.fp.toLowerCase());
  }
  return `${payload.scheme}://pair?${params.toString()}`;
}

export function parsePairingUri(uri: string): PairingQrPayload {
  const parsed = new URL(uri);
  if (parsed.hostname !== "pair") {
    throw new Error("Invalid pairing URI host");
  }
  const v = parsed.searchParams.get("v");
  if (v !== "2") {
    throw new Error(`Unsupported pairing version: ${v}`);
  }
  const name = parsed.searchParams.get("name")?.trim();
  const pair = parsed.searchParams.get("pair")?.trim();
  const urls = parsed.searchParams.getAll("url");
  const fp = parsed.searchParams.get("fp")?.trim().toLowerCase() || undefined;

  if (!name || !pair || !/^[0-9a-f]{32}$/i.test(pair) || urls.length === 0) {
    throw new Error("Incomplete or malformed pairing URI");
  }

  validatePairingRoutes(urls, fp);
  return {
    scheme: parsed.protocol.replace(/:$/, ""),
    version: 2,
    name,
    pair: pair.toLowerCase(),
    urls,
    fp,
  };
}

export function constantTimeHexEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
