import sharp from "sharp";
import { randomUUID } from "node:crypto";
import type { FototecaDatabase } from "../db/database.js";
import type { AssetIngestService } from "./ingest.js";

interface DemoScene {
  filename: string;
  takenAt: string;
  placeName: string;
  gpsLat: number;
  gpsLon: number;
  width: number;
  height: number;
  c1: string;
  c2: string;
  c3: string;
  label: string;
  favorite?: boolean;
  backedUp?: boolean;
}

const DEMO_SCENES: DemoScene[] = [
  {
    filename: "IMG_serra_amanhecer.jpg",
    takenAt: "2026-10-18T06:42:00.000Z",
    placeName: "Serra da Mantiqueira, Brasil",
    gpsLat: -22.739,
    gpsLon: -45.591,
    width: 1200,
    height: 900,
    c1: "#1d3557",
    c2: "#e76f51",
    c3: "#f4a261",
    label: "Amanhecer na Serra",
    favorite: true,
    backedUp: true,
  },
  {
    filename: "IMG_praia_mar.jpg",
    takenAt: "2026-10-12T16:15:00.000Z",
    placeName: "Florianópolis, Brasil",
    gpsLat: -27.595,
    gpsLon: -48.548,
    width: 900,
    height: 1200,
    c1: "#0077b6",
    c2: "#00b4d8",
    c3: "#caf0f8",
    label: "Atlântico Sul",
    backedUp: true,
  },
  {
    filename: "IMG_cafe_atelier.jpg",
    takenAt: "2026-09-25T11:20:00.000Z",
    placeName: "São Paulo, Brasil",
    gpsLat: -23.55,
    gpsLon: -46.633,
    width: 1200,
    height: 800,
    c1: "#3d2c2e",
    c2: "#8d5b4c",
    c3: "#e0c097",
    label: "Café da Manhã",
    favorite: true,
  },
  {
    filename: "IMG_lisboa_bonde.jpg",
    takenAt: "2026-06-14T18:05:00.000Z",
    placeName: "Lisboa, Portugal",
    gpsLat: 38.722,
    gpsLon: -9.139,
    width: 1200,
    height: 900,
    c1: "#2b2d42",
    c2: "#d90429",
    c3: "#ffd166",
    label: "Alfama ao Entardecer",
    backedUp: true,
  },
];

async function renderDemoPhoto(scene: DemoScene): Promise<Buffer> {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${scene.c1}"/>
          <stop offset="55%" stop-color="${scene.c2}"/>
          <stop offset="100%" stop-color="${scene.c3}"/>
        </linearGradient>
      </defs>
      <rect width="100%" height="100%" fill="url(#g)"/>
      <circle cx="${Math.round(scene.width * 0.72)}" cy="${Math.round(scene.height * 0.32)}" r="${Math.round(Math.min(scene.width, scene.height) * 0.16)}" fill="rgba(255,255,255,0.22)"/>
      <path d="M0 ${Math.round(scene.height * 0.72)} Q ${Math.round(scene.width * 0.3)} ${Math.round(scene.height * 0.56)} ${Math.round(scene.width * 0.6)} ${Math.round(scene.height * 0.68)} T ${scene.width} ${Math.round(scene.height * 0.62)} L ${scene.width} ${scene.height} L 0 ${scene.height} Z" fill="rgba(10,14,22,0.34)"/>
      <text x="48" y="${scene.height - 54}" fill="rgba(255,255,255,0.88)" font-family="sans-serif" font-size="38" font-weight="600">${scene.label}</text>
    </svg>
  `;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}

export async function seedDemoLibraryIfEmpty(
  db: FototecaDatabase,
  ingest: AssetIngestService
): Promise<void> {
  const countRow = db.sqlite.prepare("SELECT COUNT(*) AS c FROM assets").get() as { c: number };
  if (countRow.c > 0) return;

  const owner = db.getDefaultOwner();
  const assetIds: string[] = [];

  for (const scene of DEMO_SCENES) {
    const buffer = await renderDemoPhoto(scene);
    const res = await ingest.ingest({
      ownerId: owner.id,
      buffer,
      filename: scene.filename,
      mimeType: "image/jpeg",
      takenAt: scene.takenAt,
      placeName: scene.placeName,
      gpsLat: scene.gpsLat,
      gpsLon: scene.gpsLon,
    });
    assetIds.push(res.asset.id);
    if (scene.favorite) {
      db.sqlite.prepare("UPDATE assets SET favorite = 1 WHERE id = ?").run(res.asset.id);
    }
    if (scene.backedUp) {
      db.sqlite
        .prepare(
          "UPDATE assets SET sync_state = 'backed_up_gphotos', gphotos_media_id = ?, gphotos_backed_up_at = ? WHERE id = ?"
        )
        .run(`demo:${res.asset.id.slice(0, 8)}`, new Date().toISOString(), res.asset.id);
    }
  }

  const albumId = randomUUID();
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      "INSERT INTO albums (id, owner_id, title, description, cover_asset_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(albumId, owner.id, "Viagens & Luz Natural", "Álbum de demonstração da Fototeca", assetIds[0] ?? null, now, now);

  for (const id of assetIds) {
    db.sqlite
      .prepare("INSERT OR IGNORE INTO album_assets (album_id, asset_id, added_at, added_by) VALUES (?, ?, ?, ?)")
      .run(albumId, id, now, owner.id);
  }
}
