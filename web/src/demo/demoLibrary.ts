import type {
  AlbumSummary,
  FototecaAsset,
  PairedDevice,
  PlaceCluster,
  RedundancyStatus,
  ShareLinkItem,
  SuiteUser,
  TimelineBucket,
} from "../types";

/**
 * Self-contained offline Demo Mode gallery for Apple App Store / Google Play reviewers
 * and quick browser exploration without requiring a configured homelab.
 */
function makeEditorialSvgDataUri(opts: {
  title: string;
  subtitle: string;
  c1: string;
  c2: string;
  c3: string;
  sunX: number;
  sunY: number;
  w: number;
  h: number;
}): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${opts.w}" height="${opts.h}" viewBox="0 0 ${opts.w} ${opts.h}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${opts.c1}"/>
      <stop offset="55%" stop-color="${opts.c2}"/>
      <stop offset="100%" stop-color="${opts.c3}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#sky)"/>
  <circle cx="${opts.sunX}" cy="${opts.sunY}" r="${Math.round(opts.w * 0.22)}" fill="url(#glow)"/>
  <path d="M0 ${Math.round(opts.h * 0.68)} Q ${Math.round(opts.w * 0.25)} ${Math.round(opts.h * 0.54)} ${Math.round(opts.w * 0.55)} ${Math.round(opts.h * 0.66)} T ${opts.w} ${Math.round(opts.h * 0.58)} L ${opts.w} ${opts.h} L 0 ${opts.h} Z" fill="rgba(12,15,22,0.34)"/>
  <path d="M0 ${Math.round(opts.h * 0.80)} Q ${Math.round(opts.w * 0.4)} ${Math.round(opts.h * 0.72)} ${opts.w} ${Math.round(opts.h * 0.84)} L ${opts.w} ${opts.h} L 0 ${opts.h} Z" fill="rgba(8,10,16,0.45)"/>
  <text x="40" y="${opts.h - 68}" fill="rgba(255,255,255,0.92)" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="30" font-weight="600">${opts.title}</text>
  <text x="40" y="${opts.h - 36}" fill="rgba(255,255,255,0.72)" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="18">${opts.subtitle}</text>
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

interface RawDemoItem {
  id: string;
  filename: string;
  title: string;
  subtitle: string;
  takenAt: string;
  placeName: string;
  lat: number;
  lon: number;
  width: number;
  height: number;
  sizeBytes: number;
  cameraMake: string;
  cameraModel: string;
  lens: string;
  iso: number;
  fNumber: number;
  exposureTime: string;
  favorite: boolean;
  syncState: "synced_homelab" | "backed_up_gphotos";
  colors: [string, string, string];
  sun: [number, number];
}

const RAW_DEMO: RawDemoItem[] = [
  {
    id: "demo-1",
    filename: "IMG_20261018_serra.jpg",
    title: "Amanhecer na Serra",
    subtitle: "Serra da Mantiqueira · Outubro 2026",
    takenAt: "2026-10-18T06:42:00.000Z",
    placeName: "Serra da Mantiqueira, MG",
    lat: -22.739,
    lon: -45.591,
    width: 1200,
    height: 900,
    sizeBytes: 4_820_110,
    cameraMake: "Samsung",
    cameraModel: "Galaxy S24+",
    lens: "24mm f/1.8",
    iso: 50,
    fNumber: 1.8,
    exposureTime: "1/640s",
    favorite: true,
    syncState: "backed_up_gphotos",
    colors: ["#172554", "#e76f51", "#f4a261"],
    sun: [860, 260],
  },
  {
    id: "demo-2",
    filename: "IMG_20261014_atlantico.heic",
    title: "Maré Baixa no Atlântico",
    subtitle: "Florianópolis · Outubro 2026",
    takenAt: "2026-10-14T16:10:00.000Z",
    placeName: "Florianópolis, SC",
    lat: -27.595,
    lon: -48.548,
    width: 900,
    height: 1200,
    sizeBytes: 3_410_980,
    cameraMake: "Apple",
    cameraModel: "iPhone 16 Pro",
    lens: "48mm f/2.0",
    iso: 80,
    fNumber: 2.0,
    exposureTime: "1/1250s",
    favorite: false,
    syncState: "backed_up_gphotos",
    colors: ["#023e8a", "#0096c7", "#ade8f4"],
    sun: [280, 280],
  },
  {
    id: "demo-3",
    filename: "IMG_20260927_cafe.dng",
    title: "Luz de Manhã no Ateliê",
    subtitle: "São Paulo · Setembro 2026",
    takenAt: "2026-09-27T10:18:00.000Z",
    placeName: "São Paulo, SP",
    lat: -23.55,
    lon: -46.633,
    width: 1200,
    height: 850,
    sizeBytes: 18_640_220,
    cameraMake: "Fujifilm",
    cameraModel: "X100VI",
    lens: "23mm f/2.0",
    iso: 200,
    fNumber: 2.0,
    exposureTime: "1/250s",
    favorite: true,
    syncState: "synced_homelab",
    colors: ["#2b1e1a", "#9c6644", "#ddb892"],
    sun: [760, 220],
  },
  {
    id: "demo-4",
    filename: "IMG_20260919_jardim.jpg",
    title: "Estufa Botânica",
    subtitle: "Curitiba · Setembro 2026",
    takenAt: "2026-09-19T14:50:00.000Z",
    placeName: "Curitiba, PR",
    lat: -25.442,
    lon: -49.238,
    width: 1100,
    height: 900,
    sizeBytes: 5_190_400,
    cameraMake: "Samsung",
    cameraModel: "Galaxy S24+",
    lens: "24mm f/1.8",
    iso: 100,
    fNumber: 1.8,
    exposureTime: "1/400s",
    favorite: false,
    syncState: "backed_up_gphotos",
    colors: ["#1b4332", "#40916c", "#b7e4c7"],
    sun: [560, 210],
  },
  {
    id: "demo-5",
    filename: "IMG_20260612_alfama.jpg",
    title: "Telhados de Alfama",
    subtitle: "Lisboa · Junho 2026",
    takenAt: "2026-06-12T19:22:00.000Z",
    placeName: "Lisboa, Portugal",
    lat: 38.711,
    lon: -9.13,
    width: 1200,
    height: 900,
    sizeBytes: 6_115_000,
    cameraMake: "Fujifilm",
    cameraModel: "X100VI",
    lens: "23mm f/2.0",
    iso: 160,
    fNumber: 2.8,
    exposureTime: "1/500s",
    favorite: true,
    syncState: "backed_up_gphotos",
    colors: ["#1d2d44", "#c1121f", "#f9c74f"],
    sun: [900, 240],
  },
  {
    id: "demo-6",
    filename: "IMG_20260609_douro.jpg",
    title: "Vale do Douro",
    subtitle: "Porto · Junho 2026",
    takenAt: "2026-06-09T17:05:00.000Z",
    placeName: "Porto, Portugal",
    lat: 41.149,
    lon: -8.61,
    width: 1200,
    height: 820,
    sizeBytes: 5_640_120,
    cameraMake: "Apple",
    cameraModel: "iPhone 16 Pro",
    lens: "24mm f/1.78",
    iso: 64,
    fNumber: 1.78,
    exposureTime: "1/800s",
    favorite: false,
    syncState: "synced_homelab",
    colors: ["#264653", "#2a9d8f", "#e9c46a"],
    sun: [340, 200],
  },
  {
    id: "demo-7",
    filename: "IMG_20251228_observatorio.jpg",
    title: "Noite Estrelada no Planalto",
    subtitle: "Chapada dos Veadeiros · Dezembro 2025",
    takenAt: "2025-12-28T23:15:00.000Z",
    placeName: "Alto Paraíso, GO",
    lat: -14.132,
    lon: -47.519,
    width: 1200,
    height: 900,
    sizeBytes: 7_420_000,
    cameraMake: "Fujifilm",
    cameraModel: "X100VI",
    lens: "23mm f/2.0",
    iso: 1600,
    fNumber: 2.0,
    exposureTime: "4.0s",
    favorite: true,
    syncState: "backed_up_gphotos",
    colors: ["#03071e", "#370617", "#6a040f"],
    sun: [620, 220],
  },
  {
    id: "demo-8",
    filename: "IMG_20251110_lagoa.jpg",
    title: "Neblina na Lagoa",
    subtitle: "Gramado · Novembro 2025",
    takenAt: "2025-11-10T07:30:00.000Z",
    placeName: "Gramado, RS",
    lat: -29.374,
    lon: -50.876,
    width: 960,
    height: 1200,
    sizeBytes: 4_120_880,
    cameraMake: "Samsung",
    cameraModel: "Galaxy S24+",
    lens: "24mm f/1.8",
    iso: 125,
    fNumber: 1.8,
    exposureTime: "1/320s",
    favorite: false,
    syncState: "backed_up_gphotos",
    colors: ["#334155", "#64748b", "#cbd5e1"],
    sun: [480, 240],
  },
];

export function createDemoAssets(): FototecaAsset[] {
  return RAW_DEMO.map((item, idx) => {
    const uri = makeEditorialSvgDataUri({
      title: item.title,
      subtitle: item.subtitle,
      c1: item.colors[0],
      c2: item.colors[1],
      c3: item.colors[2],
      sunX: item.sun[0],
      sunY: item.sun[1],
      w: item.width,
      h: item.height,
    });
    const sha = `${idx + 1}`.padStart(64, "a");
    return {
      id: item.id,
      ownerId: "demo-owner",
      sha256: sha,
      filename: item.filename,
      mimeType: "image/jpeg",
      mediaType: "image",
      sizeBytes: item.sizeBytes,
      width: item.width,
      height: item.height,
      durationSec: null,
      takenAt: item.takenAt,
      createdAt: item.takenAt,
      camera: {
        make: item.cameraMake,
        model: item.cameraModel,
        lens: item.lens,
        iso: item.iso,
        fNumber: item.fNumber,
        exposureTime: item.exposureTime,
      },
      location: {
        lat: item.lat,
        lon: item.lon,
        placeName: item.placeName,
      },
      thumbhash: null,
      favorite: item.favorite,
      syncState: item.syncState,
      gphotos: {
        mediaId: item.syncState === "backed_up_gphotos" ? `demo-gp-${item.id}` : null,
        backedUpAt: item.syncState === "backed_up_gphotos" ? "2026-11-20T03:00:00.000Z" : null,
        lastError: null,
        attempts: 0,
        nextRetryAt: null,
      },
      originalRelPath: `library/${item.takenAt.slice(0, 4)}/${item.takenAt.slice(5, 7)}/${sha.slice(0, 16)}_${item.filename}`,
      urls: {
        thumb: uri,
        preview: uri,
        original: uri,
        stream: null,
        hls: null,
      },
    };
  });
}

export function createDemoBuckets(assets: FototecaAsset[]): TimelineBucket[] {
  const counts = new Map<string, number>();
  for (const a of assets) {
    const m = a.takenAt.slice(0, 7);
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, count]) => ({ month, year: month.slice(0, 4), count }));
}

export function createDemoPlaces(assets: FototecaAsset[]): PlaceCluster[] {
  return assets
    .filter((a) => a.location?.lat != null && a.location?.lon != null)
    .map((a) => ({
      key: a.location!.placeName || a.id,
      name: a.location!.placeName || "Local",
      lat: a.location!.lat!,
      lon: a.location!.lon!,
      count: 1,
      coverAssetId: a.id,
      assetIds: [a.id],
    }));
}

export const DEMO_USERS: SuiteUser[] = [
  { id: "demo-owner", username: "owner", displayName: "Demo (Dono)", role: "owner", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "demo-friend-1", username: "camila", displayName: "Camila (Amiga)", role: "friend", createdAt: "2026-05-10T12:00:00.000Z" },
];

export const DEMO_ALBUMS: AlbumSummary[] = [
  {
    id: "demo-album-1",
    ownerId: "demo-owner",
    title: "Viagem Portugal 2026",
    description: "Lisboa, Porto e luz de fim de tarde",
    coverAssetId: "demo-5",
    assetCount: 2,
    memberCount: 1,
    shared: true,
    members: [{ userId: "demo-friend-1", username: "camila", displayName: "Camila (Amiga)", permission: "view" }],
    createdAt: "2026-06-15T10:00:00.000Z",
    updatedAt: "2026-06-15T10:00:00.000Z",
  },
  {
    id: "demo-album-2",
    ownerId: "demo-owner",
    title: "Serras & Litoral do Brasil",
    description: "Fins de semana ao ar livre",
    coverAssetId: "demo-1",
    assetCount: 4,
    memberCount: 0,
    shared: false,
    members: [],
    createdAt: "2026-10-18T12:00:00.000Z",
    updatedAt: "2026-10-18T12:00:00.000Z",
  },
];

export const DEMO_ALBUM_ASSET_MAP: Record<string, string[]> = {
  "demo-album-1": ["demo-5", "demo-6"],
  "demo-album-2": ["demo-1", "demo-2", "demo-4", "demo-8"],
};

export const DEMO_DEVICES: PairedDevice[] = [
  {
    id: "demo-dev-1",
    user_id: "demo-owner",
    name: "Smartphone Demo",
    platform: "android",
    role: "owner",
    display_name: "Demo (Dono)",
    username: "owner",
    created_at: "2026-10-01T14:00:00.000Z",
    last_seen_at: "2026-11-24T09:10:00.000Z",
    revoked_at: null,
  },
  {
    id: "demo-dev-2",
    user_id: "demo-friend-1",
    name: "iPhone da Camila",
    platform: "ios",
    role: "friend",
    display_name: "Camila (Amiga)",
    username: "camila",
    created_at: "2026-10-15T18:30:00.000Z",
    last_seen_at: "2026-11-23T21:40:00.000Z",
    revoked_at: null,
  },
];

export const DEMO_SHARES: ShareLinkItem[] = [
  {
    id: "demo-share-1",
    tokenPreview: "demo7d9a",
    albumId: "demo-album-1",
    assetId: null,
    title: "Viagem Portugal 2026",
    allowDownload: true,
    expiresAt: "2026-12-01T23:59:59.000Z",
    expired: false,
    createdAt: "2026-11-20T11:00:00.000Z",
  },
];

export function createDemoRedundancyStatus(assets: FototecaAsset[]): RedundancyStatus {
  const backed = assets.filter((a) => a.syncState === "backed_up_gphotos").length;
  const homelab = assets.filter((a) => a.syncState === "synced_homelab").length;
  return {
    config: {
      enabled: 1,
      adapter: "dry_run",
      dry_run: 1,
      rclone_remote: "gphotos:album",
      rclone_dest_path: "Fototeca",
      oauth_client_id: "",
      rate_limit_per_min: 20,
      max_retries: 5,
      batch_size: 10,
      updated_at: "2026-11-24T09:00:00.000Z",
    },
    readiness: { ready: true, configured: true },
    running: false,
    lastCycleAt: "2026-11-24T09:05:00.000Z",
    lastSummary: {
      ran: true,
      processed: backed,
      succeeded: backed,
      failed: 0,
      dryRun: true,
      adapter: "dry_run",
    },
    counts: {
      total: assets.length,
      localOnly: 0,
      syncedHomelab: homelab,
      backedUpGphotos: backed,
      failedPendingRetry: 0,
      failedExhausted: 0,
    },
    recentLogs: [
      {
        id: 1,
        asset_id: "demo-1",
        adapter: "dry_run",
        status: "dry_run_ok",
        message: "[dry-run] Validado envio de IMG_20261018_serra.jpg (4820110 bytes)",
        dry_run: 1,
        created_at: "2026-11-24T09:05:00.000Z",
      },
      {
        id: 2,
        asset_id: "demo-5",
        adapter: "dry_run",
        status: "dry_run_ok",
        message: "[dry-run] Validado envio de IMG_20260612_alfama.jpg (6115000 bytes)",
        dry_run: 1,
        created_at: "2026-11-24T09:04:12.000Z",
      },
    ],
  };
}
