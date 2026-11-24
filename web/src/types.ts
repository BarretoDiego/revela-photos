export type SyncState = "local_only" | "synced_homelab" | "backed_up_gphotos";
export type MediaType = "image" | "video" | "live_photo";
export type UserRole = "owner" | "friend";
export type RedundancyAdapterKind = "dry_run" | "rclone" | "gphotos_oauth";

export interface FototecaAsset {
  id: string;
  ownerId: string;
  sha256: string;
  filename: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  takenAt: string;
  createdAt: string;
  camera: {
    make: string | null;
    model: string | null;
    lens: string | null;
    iso: number | null;
    fNumber: number | null;
    exposureTime: string | null;
  };
  location: {
    lat: number | null;
    lon: number | null;
    placeName: string | null;
  } | null;
  thumbhash: string | null;
  favorite: boolean;
  syncState: SyncState;
  gphotos: {
    mediaId: string | null;
    backedUpAt: string | null;
    lastError: string | null;
    attempts: number;
    nextRetryAt: string | null;
  };
  originalRelPath: string | null;
  urls: {
    thumb: string | null;
    preview: string | null;
    original: string | null;
    stream: string | null;
    hls: string | null;
  };
}

export interface TimelineBucket {
  month: string;
  year: string;
  count: number;
}

export interface PlaceCluster {
  key: string;
  name: string;
  lat: number;
  lon: number;
  count: number;
  coverAssetId: string;
  assetIds: string[];
}

export interface AlbumSummary {
  id: string;
  ownerId: string;
  title: string;
  description: string | null;
  coverAssetId: string | null;
  assetCount: number;
  memberCount: number;
  shared: boolean;
  members: Array<{
    userId: string;
    username: string;
    displayName: string;
    permission: string;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface ShareLinkItem {
  id: string;
  tokenPreview: string;
  token?: string;
  sharePath?: string;
  albumId: string | null;
  assetId: string | null;
  title: string | null;
  allowDownload: boolean;
  expiresAt: string | null;
  expired?: boolean;
  createdAt: string;
}

export interface PendingPairClaim {
  requestId: string;
  device: string;
  platform: string;
  code: string;
  formattedCode: string;
  expiresAt: string;
  createdAt: string;
}

export interface PairedDevice {
  id: string;
  user_id: string;
  name: string;
  platform: string;
  role: UserRole;
  display_name: string;
  username: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export interface SuiteUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  createdAt: string;
}

export interface RedundancyStatus {
  config: {
    enabled: number;
    adapter: RedundancyAdapterKind;
    dry_run: number;
    rclone_remote: string;
    rclone_dest_path: string;
    oauth_client_id: string;
    rate_limit_per_min: number;
    max_retries: number;
    batch_size: number;
    updated_at: string;
  };
  readiness: {
    ready: boolean;
    configured: boolean;
    reason?: string;
  };
  running: boolean;
  lastCycleAt: string | null;
  lastSummary: {
    ran: boolean;
    reason?: string;
    processed: number;
    succeeded: number;
    failed: number;
    dryRun: boolean;
    adapter: string;
  } | null;
  counts: {
    total: number;
    localOnly: number;
    syncedHomelab: number;
    backedUpGphotos: number;
    failedPendingRetry: number;
    failedExhausted: number;
  };
  recentLogs: Array<{
    id: number;
    asset_id: string | null;
    adapter: string;
    status: string;
    message: string;
    dry_run: number;
    created_at: string;
  }>;
}

export interface ServerIdentity {
  name: string;
  app: string;
  version: string;
  deviceId: string | null;
  role: UserRole;
  viaLoopbackAdmin: boolean;
  user: {
    id: string;
    username: string;
    displayName: string;
    role: UserRole;
  };
  capabilities: string[];
}
