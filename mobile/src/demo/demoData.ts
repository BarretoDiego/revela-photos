import type { MobileAlbum, MobileAsset } from "../api/client";

/**
 * Offline Demo Mode assets for Apple App Store & Google Play Store reviewers.
 */
function demoSvg(title: string, c1: string, c2: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
    <rect width="800" height="800" fill="url(#g)"/>
    <circle cx="560" cy="240" r="120" fill="rgba(255,255,255,0.2)"/>
    <text x="48" y="730" fill="#fff" font-family="sans-serif" font-size="40" font-weight="600">${title}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export const DEMO_MOBILE_ASSETS: MobileAsset[] = [
  {
    id: "demo-m1",
    sha256: "a".repeat(64),
    filename: "IMG_serra_amanhecer.jpg",
    mimeType: "image/jpeg",
    mediaType: "image",
    sizeBytes: 4_820_110,
    width: 1200,
    height: 900,
    takenAt: "2026-10-18T06:42:00.000Z",
    favorite: true,
    syncState: "backed_up_gphotos",
    location: { lat: -22.739, lon: -45.591, placeName: "Serra da Mantiqueira, MG" },
    urls: {
      thumb: demoSvg("Serra da Mantiqueira", "#172554", "#e76f51"),
      preview: demoSvg("Serra da Mantiqueira", "#172554", "#e76f51"),
      original: demoSvg("Serra da Mantiqueira", "#172554", "#e76f51"),
      stream: null,
    },
  },
  {
    id: "demo-m2",
    sha256: "b".repeat(64),
    filename: "IMG_atlantico.heic",
    mimeType: "image/heic",
    mediaType: "image",
    sizeBytes: 3_410_980,
    width: 900,
    height: 1200,
    takenAt: "2026-10-14T16:10:00.000Z",
    favorite: false,
    syncState: "backed_up_gphotos",
    location: { lat: -27.595, lon: -48.548, placeName: "Florianópolis, SC" },
    urls: {
      thumb: demoSvg("Florianópolis", "#023e8a", "#00b4d8"),
      preview: demoSvg("Florianópolis", "#023e8a", "#00b4d8"),
      original: demoSvg("Florianópolis", "#023e8a", "#00b4d8"),
      stream: null,
    },
  },
  {
    id: "demo-m3",
    sha256: "c".repeat(64),
    filename: "IMG_alfama.jpg",
    mimeType: "image/jpeg",
    mediaType: "image",
    sizeBytes: 6_115_000,
    width: 1200,
    height: 900,
    takenAt: "2026-06-12T19:22:00.000Z",
    favorite: true,
    syncState: "synced_homelab",
    location: { lat: 38.711, lon: -9.13, placeName: "Lisboa, Portugal" },
    urls: {
      thumb: demoSvg("Lisboa · Alfama", "#1d2d44", "#c1121f"),
      preview: demoSvg("Lisboa · Alfama", "#1d2d44", "#c1121f"),
      original: demoSvg("Lisboa · Alfama", "#1d2d44", "#c1121f"),
      stream: null,
    },
  },
];

export const DEMO_MOBILE_ALBUMS: MobileAlbum[] = [
  {
    id: "demo-al-1",
    title: "Viagem Portugal 2026",
    description: "Compartilhado com amigos",
    coverAssetId: "demo-m3",
    assetCount: 1,
    shared: true,
    members: [{ userId: "demo-f1", displayName: "Camila", permission: "view" }],
  },
  {
    id: "demo-al-2",
    title: "Fins de Semana no Brasil",
    description: "Serras e litoral",
    coverAssetId: "demo-m1",
    assetCount: 2,
    shared: false,
    members: [],
  },
];
