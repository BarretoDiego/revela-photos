import { systemTlsUrl } from "../../../server/src/pairing/route-policy";
import type {
  AlbumSummary,
  FototecaAsset,
  PairedDevice,
  PendingPairClaim,
  PlaceCluster,
  RedundancyAdapterKind,
  RedundancyStatus,
  ServerIdentity,
  ShareLinkItem,
  SuiteUser,
  TimelineBucket,
  UserRole,
} from "../types";

export interface ConnectionSettings {
  baseUrl: string; // empty string = same origin
  token: string;
  demoMode: boolean;
}

const STORAGE_KEY = "fototeca.connection.v1";

export function loadConnectionSettings(): ConnectionSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ConnectionSettings>;
      return {
        baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl.replace(/\/+$/, "") : "",
        token: typeof parsed.token === "string" ? parsed.token : "",
        demoMode: Boolean(parsed.demoMode),
      };
    }
  } catch {
    // ignore storage failures
  }
  const urlDemo = new URLSearchParams(window.location.search).get("demo") === "1";
  return { baseUrl: "", token: "", demoMode: urlDemo };
}

export function saveConnectionSettings(settings: ConnectionSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

export class FototecaApiClient {
  constructor(private readonly settings: ConnectionSettings) {}

  public assetUrl(relOrDataUrl: string | null): string {
    if (!relOrDataUrl) return "";
    if (relOrDataUrl.startsWith("data:") || relOrDataUrl.startsWith("http://") || relOrDataUrl.startsWith("https://")) {
      return relOrDataUrl;
    }
    const base = this.settings.baseUrl ? systemTlsUrl(this.settings.baseUrl) : "";
    const sep = relOrDataUrl.includes("?") ? "&" : "?";
    const tokenPart = this.settings.token ? `${sep}token=${encodeURIComponent(this.settings.token)}` : "";
    return `${base}${relOrDataUrl}${tokenPart}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.settings.token) {
      headers.set("Authorization", `Bearer ${this.settings.token}`);
    }
    if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const base = this.settings.baseUrl ? systemTlsUrl(this.settings.baseUrl) : "";
    const resp = await fetch(`${base}${path}`, { ...init, headers, redirect: "error" });
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const errBody = (await resp.json()) as { error?: string };
        if (errBody.error) msg = errBody.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    return (await resp.json()) as T;
  }

  public getIdentity(): Promise<ServerIdentity> {
    return this.request<ServerIdentity>("/v1/pair");
  }

  public getManifest(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/.well-known/suite-service.json");
  }

  public listAssets(params: {
    month?: string;
    favorite?: boolean;
    mediaType?: string;
    hasLocation?: boolean;
    search?: string;
    albumId?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ total: number; assets: FototecaAsset[] }> {
    const qs = new URLSearchParams();
    if (params.month) qs.set("month", params.month);
    if (params.favorite) qs.set("favorite", "1");
    if (params.mediaType) qs.set("mediaType", params.mediaType);
    if (params.hasLocation) qs.set("hasLocation", "1");
    if (params.search) qs.set("search", params.search);
    if (params.albumId) qs.set("albumId", params.albumId);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.offset) qs.set("offset", String(params.offset));
    return this.request<{ total: number; assets: FototecaAsset[] }>(`/v1/assets?${qs.toString()}`);
  }

  public getTimelineBuckets(): Promise<{ buckets: TimelineBucket[] }> {
    return this.request<{ buckets: TimelineBucket[] }>("/v1/timeline/buckets");
  }

  public getPlaces(): Promise<{ places: PlaceCluster[] }> {
    return this.request<{ places: PlaceCluster[] }>("/v1/places");
  }

  public updateAsset(id: string, patch: { favorite?: boolean; placeName?: string | null }): Promise<{ asset: FototecaAsset }> {
    return this.request<{ asset: FototecaAsset }>(`/v1/assets/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  public deleteAsset(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/v1/assets/${id}`, { method: "DELETE" });
  }

  public async uploadFile(file: File): Promise<{ deduplicated: boolean; asset: FototecaAsset }> {
    const headers: Record<string, string> = {
      "Content-Type": file.type || "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name),
      "X-Taken-At": new Date(file.lastModified || Date.now()).toISOString(),
    };
    if (this.settings.token) {
      headers.Authorization = `Bearer ${this.settings.token}`;
    }
    const resp = await fetch(`${this.settings.baseUrl}/v1/assets/upload`, {
      method: "POST",
      headers,
      body: file,
    });
    if (!resp.ok) {
      throw new Error(`Upload falhou (${resp.status})`);
    }
    return (await resp.json()) as { deduplicated: boolean; asset: FototecaAsset };
  }

  public listAlbums(): Promise<{ albums: AlbumSummary[] }> {
    return this.request<{ albums: AlbumSummary[] }>("/v1/albums");
  }

  public createAlbum(title: string, description?: string, assetIds?: string[]): Promise<{ id: string }> {
    return this.request<{ id: string }>("/v1/albums", {
      method: "POST",
      body: JSON.stringify({ title, description, assetIds }),
    });
  }

  public addAssetsToAlbum(albumId: string, assetIds: string[]): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/v1/albums/${albumId}/assets`, {
      method: "POST",
      body: JSON.stringify({ assetIds }),
    });
  }

  public addAlbumMember(albumId: string, userId: string, permission: "view" | "contribute" = "view"): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/v1/albums/${albumId}/members`, {
      method: "POST",
      body: JSON.stringify({ userId, permission }),
    });
  }

  public removeAlbumMember(albumId: string, userId: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/v1/albums/${albumId}/members/${userId}`, { method: "DELETE" });
  }

  public listShares(): Promise<{ shares: ShareLinkItem[] }> {
    return this.request<{ shares: ShareLinkItem[] }>("/v1/shares");
  }

  public createShare(payload: {
    albumId?: string;
    assetId?: string;
    title?: string;
    expiresInHours?: number | null;
    allowDownload?: boolean;
  }): Promise<ShareLinkItem & { token: string; sharePath: string; shareUrl: string | null }> {
    return this.request<ShareLinkItem & { token: string; sharePath: string; shareUrl: string | null }>("/v1/shares", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  public revokeShare(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/v1/shares/${id}`, { method: "DELETE" });
  }

  public getPublicShare(token: string): Promise<{
    title: string;
    allowDownload: boolean;
    expiresAt: string | null;
    assets: FototecaAsset[];
  }> {
    return this.request(`/v1/public/shares/${encodeURIComponent(token)}`);
  }

  // Pairing v2 Admin
  public createPairSession(urls?: string[]): Promise<{
    secret: string;
    uri: string;
    qrSvg: string;
    qrDataUrl: string;
    expiresAt: string;
    urls: string[];
  }> {
    return this.request("/v1/admin/pair/session", {
      method: "POST",
      body: JSON.stringify({ urls }),
    });
  }

  public listPendingPairClaims(): Promise<{ pending: PendingPairClaim[] }> {
    return this.request("/v1/admin/pair/pending");
  }

  public approvePairClaim(requestId: string, role: UserRole, friendName?: string): Promise<{ ok: boolean }> {
    return this.request(`/v1/admin/pair/pending/${requestId}/approve`, {
      method: "POST",
      body: JSON.stringify({ role, friendName }),
    });
  }

  public denyPairClaim(requestId: string): Promise<{ ok: boolean }> {
    return this.request(`/v1/admin/pair/pending/${requestId}/deny`, { method: "POST" });
  }

  public listDevices(): Promise<{ devices: PairedDevice[] }> {
    return this.request("/v1/admin/devices");
  }

  public revokeDevice(deviceId: string): Promise<{ ok: boolean }> {
    return this.request(`/v1/admin/devices/${deviceId}`, { method: "DELETE" });
  }

  public listUsers(): Promise<{ users: SuiteUser[] }> {
    return this.request("/v1/admin/users");
  }

  public createUser(displayName: string, role: UserRole = "friend"): Promise<SuiteUser> {
    return this.request("/v1/admin/users", {
      method: "POST",
      body: JSON.stringify({ displayName, role }),
    });
  }

  // Google Photos Redundancy
  public getRedundancyStatus(): Promise<RedundancyStatus> {
    return this.request("/v1/admin/redundancy/status");
  }

  public updateRedundancyConfig(patch: {
    enabled?: boolean;
    adapter?: RedundancyAdapterKind;
    dryRun?: boolean;
    rcloneRemote?: string;
    rcloneDestPath?: string;
    oauthClientId?: string;
    rateLimitPerMin?: number;
  }): Promise<{ status: RedundancyStatus }> {
    return this.request("/v1/admin/redundancy/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  public runRedundancyNow(): Promise<{ status: RedundancyStatus }> {
    return this.request("/v1/admin/redundancy/run", { method: "POST" });
  }

  public retryRedundancyFailed(): Promise<{ ok: boolean; resetCount: number }> {
    return this.request("/v1/admin/redundancy/retry-failed", { method: "POST" });
  }
}
