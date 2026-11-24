import { computeVerificationCodePure } from "../../../mobile/src/pairing/hmac";
import { systemTlsUrl, validatePairingRoutes } from "../../../server/src/pairing/route-policy";
import type { ConnectionSettings } from "./client";

export async function pairBrowser(
  uri: string,
  onCode: (code: string) => void,
  onApproved: (connection: ConnectionSettings) => void,
): Promise<void> {
  const payload = new URL(uri.trim());
  const secret = payload.searchParams.get("pair") ?? "";
  if (payload.protocol !== "fototeca:" || payload.hostname !== "pair"
    || payload.searchParams.get("v") !== "2" || !/^[0-9a-f]{32}$/i.test(secret)) {
    throw new Error("Convite de pareamento inválido.");
  }

  const urls = payload.searchParams.getAll("url");
  validatePairingRoutes(urls, payload.searchParams.get("fp")?.trim().toLowerCase() || undefined);
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
  const localCode = computeVerificationCodePure(secret, nonce);
  let lastError = new Error("Nenhum endereço do convite respondeu.");

  for (const route of urls) {
    let baseUrl: string;
    let claim: { requestId: string; code: string; expiresInSec: number };
    try {
      baseUrl = systemTlsUrl(route);
      const response = await fetch(`${baseUrl}/v1/pair/claim`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, nonce, device: "Navegador", platform: "web" }),
      });
      if (!response.ok) throw new Error(`Falha ao pedir pareamento (HTTP ${response.status}).`);
      claim = await response.json() as typeof claim;
    } catch (error) {
      lastError = error instanceof Error ? error : lastError;
      continue;
    }

    if (claim.code !== localCode || !/^[0-9a-f]{32}$/.test(claim.requestId)) {
      throw new Error("O código recebido diverge do código calculado no navegador.");
    }
    onCode(`${localCode.slice(0, 3)} ${localCode.slice(3)}`);
    const claimUrl = `${baseUrl}/v1/pair/claim/${claim.requestId}`;
    const headers = { "X-Pair-Secret": secret };
    const deadline = Date.now() + claim.expiresInSec * 1_000;
    while (Date.now() < deadline) {
      const response = await fetch(claimUrl, { headers, redirect: "error", signal: AbortSignal.timeout(8_000) });
      if (!response.ok) throw new Error(`Falha ao consultar pareamento (HTTP ${response.status}).`);
      const result = await response.json() as { status: string; token?: string };
      if (result.status === "denied") throw new Error("Pareamento recusado.");
      if (result.status === "expired") break;
      if (result.status === "approved" && /^[0-9a-f]{64}$/.test(result.token ?? "")) {
        onApproved({ baseUrl, token: result.token!, demoMode: false });
        await fetch(`${claimUrl}/ack`, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    throw new Error("Tempo limite de aprovação esgotado.");
  }
  throw lastError;
}
