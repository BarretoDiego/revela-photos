import { useState } from "react";
import { MapPin } from "lucide-react";
import type { FototecaAsset, PlaceCluster } from "../types";
import { ThumbImage } from "./ThumbImage";

interface PlacesViewProps {
  places: PlaceCluster[];
  assets: FototecaAsset[];
  resolveUrl: (url: string | null) => string;
  onOpenAsset: (assetId: string) => void;
}

function projectEquirectangular(lat: number, lon: number, width: number, height: number): { x: number; y: number } {
  const x = ((lon + 180) / 360) * width;
  const y = ((90 - lat) / 180) * height;
  return { x, y };
}

export function PlacesView({ places, assets, resolveUrl, onOpenAsset }: PlacesViewProps) {
  const [selectedKey, setSelectedKey] = useState<string | null>(places[0]?.key ?? null);
  const selectedPlace = places.find((p) => p.key === selectedKey) ?? null;
  const assetById = new Map(assets.map((a) => [a.id, a]));

  const filteredAssets = selectedPlace
    ? selectedPlace.assetIds.map((id) => assetById.get(id)).filter((a): a is FototecaAsset => Boolean(a))
    : [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>Mapa & Lugares</h2>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--fg-muted)" }}>
              Coordenadas GPS extraídas localmente do EXIF no seu Homelab — nenhum dado é enviado a mapas de terceiros.
            </p>
          </div>
          <span className="badge ok">{places.length} locais</span>
        </div>

        <div
          style={{
            borderRadius: 12,
            overflow: "hidden",
            border: "1px solid var(--border)",
            background: "linear-gradient(180deg, rgba(14,24,38,0.92), rgba(18,30,44,0.96))",
          }}
        >
          <svg viewBox="0 0 900 380" style={{ width: "100%", height: "auto", display: "block" }}>
            {/* Subtle graticule grid */}
            {[1, 2, 3, 4, 5].map((i) => (
              <line
                key={`lat-${i}`}
                x1={0}
                y1={(380 / 6) * i}
                x2={900}
                y2={(380 / 6) * i}
                stroke="rgba(255,255,255,0.08)"
                strokeDasharray="4 6"
              />
            ))}
            {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
              <line
                key={`lon-${i}`}
                x1={(900 / 9) * i}
                y1={0}
                x2={(900 / 9) * i}
                y2={380}
                stroke="rgba(255,255,255,0.08)"
                strokeDasharray="4 6"
              />
            ))}
            {/* Equator */}
            <line x1={0} y1={190} x2={900} y2={190} stroke="rgba(245,158,11,0.22)" />

            {/* Stylized continent silhouettes for orientation */}
            <g fill="rgba(148,163,184,0.18)" stroke="rgba(148,163,184,0.25)" strokeWidth="1">
              {/* Americas */}
              <path d="M120 70 L240 60 L270 130 L235 170 L250 205 L315 240 L285 330 L245 315 L220 230 L180 175 L130 130 Z" />
              {/* Europe & Africa */}
              <path d="M415 65 L525 60 L540 120 L495 140 L545 190 L520 305 L470 300 L435 205 L410 145 Z" />
              {/* Asia & Oceania */}
              <path d="M535 60 L770 70 L795 150 L720 195 L630 190 L560 155 Z" />
              <path d="M715 245 L805 245 L820 305 L735 310 Z" />
            </g>

            {/* Place pins */}
            {places.map((p) => {
              const { x, y } = projectEquirectangular(p.lat, p.lon, 900, 380);
              const active = p.key === selectedKey;
              return (
                <g
                  key={p.key}
                  transform={`translate(${x}, ${y})`}
                  style={{ cursor: "pointer" }}
                  onClick={() => setSelectedKey(p.key)}
                >
                  <circle r={active ? 16 : 11} fill="rgba(245,158,11,0.25)" />
                  <circle r={active ? 8 : 6} fill={active ? "#f59e0b" : "#38bdf8"} stroke="#0c0e12" strokeWidth="2" />
                  <text
                    y={-12}
                    textAnchor="middle"
                    fill="#f8fafc"
                    fontSize="11"
                    fontWeight={active ? "700" : "500"}
                  >
                    {p.name.split(",")[0]} ({p.count})
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {places.length === 0 ? (
        <div className="card" style={{ textAlign: "center", color: "var(--fg-muted)" }}>
          Nenhuma foto com metadados GPS encontrada ainda.
        </div>
      ) : (
        <div className="grid-3">
          {places.map((p) => {
            const cover = assetById.get(p.coverAssetId);
            const active = p.key === selectedKey;
            return (
              <button
                key={p.key}
                className="card"
                onClick={() => setSelectedKey(p.key)}
                style={{
                  textAlign: "left",
                  cursor: "pointer",
                  padding: 12,
                  borderColor: active ? "var(--accent)" : undefined,
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                }}
              >
                <div style={{ width: 62, height: 62, borderRadius: 10, overflow: "hidden", flexShrink: 0 }}>
                  {cover && <ThumbImage src={resolveUrl(cover.urls.thumb)} alt={p.name} thumbhash={cover.thumbhash} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14, display: "flex", alignItems: "center", gap: 5 }}>
                    <MapPin size={14} color="var(--accent)" />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--fg-muted)", marginTop: 4 }}>
                    {p.count} {p.count === 1 ? "item" : "itens"} · {p.lat.toFixed(2)}, {p.lon.toFixed(2)}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selectedPlace && filteredAssets.length > 0 && (
        <div className="card">
          <h3 style={{ marginTop: 0, marginBottom: 12 }}>Fotos em {selectedPlace.name}</h3>
          <div className="photo-grid">
            {filteredAssets.map((a) => (
              <button key={a.id} className="photo-tile" onClick={() => onOpenAsset(a.id)}>
                <ThumbImage src={resolveUrl(a.urls.thumb)} alt={a.filename} thumbhash={a.thumbhash} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
