const FINGERPRINT = /^[0-9a-f]{64}$/;

function isPrivateIpv4(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

export function requiresLanFingerprint(rawUrl: string): boolean {
  const url = parseServiceUrl(rawUrl);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;

  // WHATWG URL canonicalizes dotted IPv4, IPv6 and IPv4-mapped IPv6 literals.
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (ipv4) return isPrivateIpv4(Number(ipv4[1]), Number(ipv4[2]));

  if (!host.startsWith("[")) return false;
  const ip = host.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):[0-9a-f]+$/.exec(ip);
  if (mapped) {
    const prefix = Number.parseInt(mapped[1], 16);
    return isPrivateIpv4(prefix >> 8, prefix & 0xff);
  }
  const first = Number.parseInt(ip.split(":")[0], 16);
  return ip === "::" || ip === "::1"
    || (first >= 0xfc00 && first <= 0xfdff)
    || (first >= 0xfe80 && first <= 0xfebf);
}

export function parseServiceUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("Informe uma URL HTTPS do servidor, sem credenciais, parâmetros ou fragmento.");
  }
  return url;
}

export function validatePairingRoutes(urls: string[], fp?: string): void {
  if (!urls.length) throw new Error("Configure pelo menos uma URL HTTPS para o pareamento.");
  if (fp !== undefined && !FINGERPRINT.test(fp)) {
    throw new Error("O fingerprint TLS precisa ter 64 caracteres hexadecimais.");
  }
  if (urls.map(requiresLanFingerprint).some(Boolean) && !fp) {
    throw new Error("O endereço LAN/IP privado exige o fingerprint TLS (fp).");
  }
}

// Web and Expo networking cannot verify a custom leaf fingerprint. Fail closed on those routes.
export function systemTlsUrl(rawUrl: string): string {
  if (requiresLanFingerprint(rawUrl)) {
    throw new Error("Este cliente precisa de um hostname HTTPS com certificado confiável para conectar.");
  }
  return parseServiceUrl(rawUrl).href.replace(/\/+$/, "");
}
