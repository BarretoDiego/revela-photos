import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { loadConfig } from "../server/dist/config.js";
import { createFototecaServer } from "../server/dist/http/app.js";

// Photographs from the NASA Image and Video Library. The timestamps and locations
// are demonstration metadata used to exercise timeline grouping and the map.
const photos = [
  ["iss071e449837", "Bahamas.jpg", "2026-10-24", "Bahamas", 24.2, -76.5],
  ["iss058e005282", "Aurora orbital.jpg", "2026-10-22"],
  ["sts066-88-056", "Ilha de Eleuthera.jpg", "2026-10-20", "Ilha de Eleuthera", 25.1, -76.1],
  ["iss044e044204", "Himalaia.jpg", "2026-10-18", "Himalaia", 28.2, 86.9],
  ["iss043e059141", "Aurora boreal.jpg", "2026-09-17"],
  ["sts054-152-102", "Bancos das Bahamas.jpg", "2026-09-14", "Bancos das Bahamas", 23.3, -77.2],
];

const work = await mkdtemp(join(tmpdir(), "fototeca-visual-"));
let context;
try {
  const base = loadConfig({
    host: "127.0.0.1", port: 0, dataDir: work, demoMode: false,
    publicUrls: [], serverName: "Fototeca · Biblioteca de demonstração",
    webDistDir: fileURLToPath(new URL("../web/dist", import.meta.url)),
  });
  context = await createFototecaServer({
    ...base,
    lanTlsFp: undefined,
    redundancy: {
      ...base.redundancy,
      adapter: "dry_run", enabled: false, dryRun: true,
      oauthClientId: "", oauthClientSecret: "", oauthRefreshToken: "",
      rcloneRemote: "gphotos:album", rcloneDestPath: "Fototeca", rateLimitPerMin: 20,
    },
  }, { startWorker: false });

  const ownerId = context.db.getDefaultOwner().id;
  const assets = [];
  for (const [id, filename, date, placeName, gpsLat, gpsLon] of photos) {
    const url = `https://images-assets.nasa.gov/image/${id}/${id}~medium.jpg`;
    const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    assert.ok(response.ok, `NASA asset ${id}: HTTP ${response.status}`);
    const original = Buffer.from(await response.arrayBuffer());
    const buffer = await sharp(original).rotate().jpeg({ quality: 92 }).toBuffer();
    const { asset } = await context.ingest.ingest({
      ownerId, filename, buffer, mimeType: "image/jpeg", takenAt: `${date}T15:00:00Z`,
      placeName, gpsLat, gpsLon,
    });
    assets.push(asset.id);
  }

  const input = join(work, "flight-demo.mp4");
  // A synthetic test clip generated locally, with motion for exercising playback.
  execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=800x450:rate=24",
    "-t", "5", "-c:v", "libx264", "-pix_fmt", "yuv420p", input,
  ]);
  const clip = await context.ingest.ingest({
    ownerId, filename: "Cartela de movimento.mp4", buffer: await readFile(input),
    mimeType: "video/mp4", takenAt: "2026-09-11T15:00:00Z",
  });
  assets.push(clip.asset.id);

  for (const [title, description, assetIds] of [
    ["Terra vista do espaço", "Fotografias do acervo da NASA usadas nesta demonstração.", assets.slice(0, 6)],
    ["Águas das Bahamas", "Três vistas das ilhas e dos bancos de areia.", [assets[0], assets[2], assets[5]]],
    ["Auroras", "Duas fotografias orbitais de auroras.", [assets[1], assets[4]]],
  ]) {
    const result = await context.app.inject({
      method: "POST", url: "/v1/albums", payload: { title, description, assetIds },
    });
    assert.equal(result.statusCode, 201, result.body);
  }

  const address = await context.app.listen({ host: "127.0.0.1", port: 0 });
  console.log(`Abra ${address} em uma aba isolada. Use Ctrl+C para apagar o acervo temporário.`);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  if (context) {
    context.app.server.closeAllConnections();
    await context.close();
  }
  await rm(work, { recursive: true, force: true });
}
