import { fetch } from "expo/fetch";
import { systemTlsUrl } from "../../../server/src/pairing/route-policy";
import type { StoredCredentials } from "../storage/secureStorage";

export interface MobileAsset {
  id: string;
  sha256: string;
  filename: string;
  mimeType: string;
  mediaType: "image" | "video" | "live_photo";
  sizeBytes: number;
  width: number | null;
  height: number | null;
  takenAt: string;
  favorite: boolean;
  syncState: "local_only" | "synced_homelab" | "backed_up_gphotos";
  location: { lat: number | null; lon: number | null; placeName: string | null } | null;
  urls: {
    thumb: string | null;
    preview: string | null;
    original: string | null;
    stream: string | null;
    hls?: string | null;
  };
}

export interface MobileAlbum {
  id: string;
  title: string;
  description: string | null;
  coverAssetId: string | null;
  assetCount: number;
  shared: boolean;
  ownerId?: string;
  members: Array<{ userId: string; displayName: string; permission: string }>;
}

export class FototecaMobileClient {
  constructor(private readonly creds: StoredCredentials) {}

  public get baseUrl(): string {
    return systemTlsUrl(this.creds.serverUrl);
  }

  public get authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.creds.token}` };
  }

  public mediaUrl(relOrData: string | null): string {
    if (!relOrData) return "";
    if (relOrData.startsWith("data:")) return relOrData;
    if (!relOrData.startsWith("/v1/")) return "";
    return `${this.baseUrl}${relOrData}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      ...this.authHeaders,
      ...(init.headers as Record<string, string> | undefined),
    };
    if (typeof init.body === "string" && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(`${this.baseUrl}${path}`, { ...init, headers, redirect: "error" });
    if (!resp.ok) {
      const err = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  }

  public verifyConnection(signal?: AbortSignal): Promise<{ name: string; version: string; role: "owner" | "friend"; deviceId: string | null; user: { displayName: string; id: string } }> {
    return this.request("/v1/pair", { signal });
  }

  public listAssets(albumId?: string, offset = 0): Promise<{ total: number; assets: MobileAsset[] }> {
    const qs = new URLSearchParams({ limit: "120", offset: String(offset) });
    if (albumId) qs.set("albumId", albumId);
    return this.request(`/v1/assets?${qs}`);
  }

  public listAlbums(): Promise<{ albums: MobileAlbum[] }> {
    return this.request("/v1/albums");
  }

  public createShareLink(albumId: string, expiresInHours = 168): Promise<{ sharePath: string; shareUrl: string | null; expiresAt: string | null }> {
    return this.request("/v1/shares", {
      method: "POST",
      body: JSON.stringify({ albumId, expiresInHours, allowDownload: true }),
    });
  }

  public linkLivePhoto(imageSha256: string, videoSha256: string): Promise<void> {
    return this.request("/v1/sync/live-photos", {
      method: "POST",
      body: JSON.stringify({ imageSha256, videoSha256 }),
    });
  }

  public checkHashes(hashes: string[]): Promise<{
    existing: Record<string, { assetId: string; syncState: string; sizeBytes: number }>;
    missing: string[];
  }> {
    return this.request("/v1/sync/check-hashes", {
      method: "POST",
      body: JSON.stringify({ hashes }),
    });
  }

  public verifyFreeSpace(items: Array<{ sha256: string; sizeBytes: number }>): Promise<{
    safeToDelete: Array<{ sha256: string; assetId: string; sizeBytes: number; syncState: string }>;
    unsafe: Array<{ sha256: string; reason: string }>;
    totalReclaimableBytes: number;
  }> {
    return this.request("/v1/sync/verify-free-space", {
      method: "POST",
      body: JSON.stringify({ items }),
    });
  }

  public async initResumableUpload(input: {
    filename: string;
    mimeType: string;
    totalBytes: number;
    sha256: string;
    takenAt?: string;
  }): Promise<
    | { deduplicated: true; asset: MobileAsset }
    | { deduplicated: false; uploadId: string; receivedBytes: number; chunkSize: number }
  > {
    return this.request("/v1/uploads/init", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  public async uploadChunk(uploadId: string, offset: number, bytes: Uint8Array): Promise<{
    receivedBytes: number;
    complete: boolean;
  }> {
    const resp = await fetch(`${this.baseUrl}/v1/uploads/${uploadId}`, {
      method: "PATCH",
      redirect: "error",
      headers: {
        ...this.authHeaders,
        "Content-Type": "application/octet-stream",
        "X-Upload-Offset": String(offset),
      },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    if (!resp.ok) throw new Error(`Falha ao enviar bloco (HTTP ${resp.status})`);
    return (await resp.json()) as { receivedBytes: number; complete: boolean };
  }

  public completeResumableUpload(uploadId: string): Promise<{ deduplicated: boolean; asset: MobileAsset }> {
    return this.request(`/v1/uploads/${uploadId}/complete`, { method: "POST" });
  }
}
