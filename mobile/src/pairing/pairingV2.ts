import { systemTlsUrl, validatePairingRoutes } from "../../../server/src/pairing/route-policy";
import * as Crypto from "expo-crypto";
import { computeVerificationCodePure } from "./hmac";

/**
 * Suite Pairing v2 client implementation (Dita standard) for React Native / Hermes.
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

export function computeVerificationCode(secretHex: string, nonce: string): string {
  return computeVerificationCodePure(secretHex, nonce);
}

export function formatVerificationCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export async function generateNonceHex(): Promise<string> {
  const bytes = await Crypto.getRandomBytesAsync(8);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function parsePairingUri(uri: string): PairingQrPayload {
  const parsed = new URL(uri.trim());
  if (parsed.protocol !== "fototeca:" || parsed.hostname !== "pair") {
    throw new Error("QR Code inválido (host esperado: pair)");
  }
  const v = parsed.searchParams.get("v");
  if (v !== "2") {
    throw new Error(`Versão de pareamento não suportada: ${v}`);
  }
  const name = parsed.searchParams.get("name")?.trim();
  const pair = parsed.searchParams.get("pair")?.trim().toLowerCase();
  const urls = parsed.searchParams.getAll("url");
  const fp = parsed.searchParams.get("fp")?.trim().toLowerCase() || undefined;

  if (!name || !pair || !/^[0-9a-f]{32}$/.test(pair) || urls.length === 0) {
    throw new Error("QR Code de pareamento incompleto ou malformado");
  }

  validatePairingRoutes(urls, fp);
  return {
    scheme: parsed.protocol.replace(/:$/, ""),
    version: 2,
    name,
    pair,
    urls,
    fp,
  };
}

export interface PairingClaimProgress {
  serverUrl: string;
  requestId: string;
  code: string;
  formattedCode: string;
  expiresInSec: number;
}

export interface PairingSuccessResult {
  serverUrl: string;
  serverUrls: string[];
  serverName: string;
  token: string;
  deviceId: string;
  role: "owner" | "friend";
  displayName: string;
  lanTlsFp?: string;
}

export async function startPairingClaim(
  payload: PairingQrPayload,
  deviceName: string,
  platform: string
): Promise<{ claim: PairingClaimProgress; nonce: string }> {
  const nonce = await generateNonceHex();
  const localCode = computeVerificationCode(payload.pair, nonce);

  let lastErr: Error | null = null;
  let acceptedClaim: PairingClaimProgress | undefined;
  for (const url of payload.urls) {
    try {
      const cleanUrl = systemTlsUrl(url);
      const resp = await fetch(`${cleanUrl}/v1/pair/claim`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: payload.pair,
          device: deviceName,
          platform,
          nonce,
        }),
      });
      if (!resp.ok) {
        const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || `HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as { requestId: string; code: string; expiresInSec: number };
      acceptedClaim = {
          serverUrl: cleanUrl,
          requestId: data.requestId,
          code: data.code,
          formattedCode: formatVerificationCode(data.code),
          expiresInSec: data.expiresInSec,
      };
      break;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (acceptedClaim) {
    if (acceptedClaim.code !== localCode) throw new Error("O código recebido diverge do código calculado no aparelho.");
    return { nonce, claim: acceptedClaim };
  }
  throw lastErr ?? new Error("Não foi possível alcançar nenhuma URL do servidor.");
}

export async function pollPairingUntilResolved(
  payload: PairingQrPayload,
  claim: PairingClaimProgress,
  persistToken: (result: PairingSuccessResult) => Promise<void>,
  signal?: AbortSignal
): Promise<PairingSuccessResult> {
  const deadline = Date.now() + claim.expiresInSec * 1000;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Pareamento cancelado.");

    const resp = await fetch(`${claim.serverUrl}/v1/pair/claim/${claim.requestId}`, {
      headers: { "X-Pair-Secret": payload.pair },
      redirect: "error",
      signal,
    });
    if (!resp.ok) {
      throw new Error(`Erro ao consultar pareamento (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as {
      status: "pending" | "denied" | "expired" | "approved";
      token?: string;
      deviceId?: string;
      role?: "owner" | "friend";
      user?: { displayName: string };
    };

    if (data.status === "denied") throw new Error("Pareamento recusado no servidor.");
    if (data.status === "expired") throw new Error("Pedido de pareamento expirado.");
    if (data.status === "approved" && data.token && data.deviceId) {
      const result: PairingSuccessResult = {
        serverUrl: claim.serverUrl,
        serverUrls: payload.urls,
        serverName: payload.name,
        token: data.token,
        deviceId: data.deviceId,
        role: data.role ?? "owner",
        displayName: data.user?.displayName ?? payload.name,
        lanTlsFp: payload.fp,
      };
      // Persist securely BEFORE acking so the server keeps redelivery copy if storage fails
      await persistToken(result);
      await fetch(`${claim.serverUrl}/v1/pair/claim/${claim.requestId}/ack`, {
        method: "POST",
        redirect: "error",
        headers: { "X-Pair-Secret": payload.pair },
      }).catch(() => undefined);
      return result;
    }

    await new Promise((r) => setTimeout(r, 1500));
  }

  throw new Error("Tempo limite de aprovação esgotado.");
}
