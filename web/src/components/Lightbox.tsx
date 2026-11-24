import { useEffect, useState } from "react";
import {
  CheckCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Heart,
  Info,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { FototecaAsset } from "../types";

interface LightboxProps {
  assets: FototecaAsset[];
  index: number;
  resolveUrl: (url: string | null) => string;
  onClose: () => void;
  onChangeIndex: (next: number) => void;
  onToggleFavorite: (asset: FototecaAsset) => void;
  onCreateShare: (asset: FototecaAsset) => void;
  onDelete?: (asset: FototecaAsset) => void;
  readOnly?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function Lightbox({
  assets,
  index,
  resolveUrl,
  onClose,
  onChangeIndex,
  onToggleFavorite,
  onCreateShare,
  onDelete,
  readOnly,
}: LightboxProps) {
  const [showInfo, setShowInfo] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const asset = assets[index];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft" && index > 0) onChangeIndex(index - 1);
      if (e.key === "ArrowRight" && index < assets.length - 1) onChangeIndex(index + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [assets.length, index, onChangeIndex, onClose]);

  if (!asset) return null;

  const previewUrl = resolveUrl(asset.urls.preview);
  const originalUrl = resolveUrl(asset.urls.original);
  const streamUrl = resolveUrl(asset.urls.stream);
  const hlsUrl = resolveUrl(asset.urls.hls);

  const handleSendToDita = () => {
    setNotice("Integração Dita: copie a foto ou use o app Dita na tailnet para transformar em figurinha.");
    setTimeout(() => setNotice(null), 4000);
  };

  return (
    <div className="lightbox-backdrop" role="dialog" aria-modal="true" aria-label={asset.filename}>
      <div className="lightbox-stage">
        <div className="lightbox-bar">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button className="btn btn-ghost" style={{ color: "#fff" }} onClick={onClose} title="Fechar (Esc)">
              <X size={20} />
            </button>
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{asset.filename}</div>
              <div style={{ fontSize: 12, color: "rgba(255,255,255,0.65)" }}>
                {new Date(asset.takenAt).toLocaleString("pt-BR")}
                {asset.location?.placeName ? ` · ${asset.location.placeName}` : ""}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {!readOnly && (
              <button
                className="btn btn-ghost"
                style={{ color: asset.favorite ? "#f59e0b" : "#fff" }}
                onClick={() => onToggleFavorite(asset)}
                title="Favoritar"
              >
                <Heart size={18} fill={asset.favorite ? "#f59e0b" : "none"} />
              </button>
            )}
            {!readOnly && (
              <button className="btn btn-ghost" style={{ color: "#fff" }} onClick={() => onCreateShare(asset)} title="Criar link com expiração">
                <Share2 size={18} />
                <span>Compartilhar</span>
              </button>
            )}
            <button className="btn btn-ghost" style={{ color: "#fff" }} onClick={handleSendToDita} title="Transformar em figurinha no Dita">
              <Sparkles size={16} />
              <span>Figurinha Dita</span>
            </button>
            {originalUrl && (
              <a
                className="btn btn-primary"
                href={originalUrl}
                download={asset.filename}
                style={{ textDecoration: "none" }}
              >
                <Download size={16} />
                <span>Original ({formatBytes(asset.sizeBytes)})</span>
              </a>
            )}
            <button className="btn btn-ghost" style={{ color: "#fff" }} onClick={() => setShowInfo((s) => !s)} title="Detalhes EXIF">
              <Info size={18} />
            </button>
            {!readOnly && onDelete && (
              <button className="btn btn-ghost" style={{ color: "#f87171" }} onClick={() => onDelete(asset)} title="Mover para lixeira">
                <Trash2 size={18} />
              </button>
            )}
          </div>
        </div>

        {notice && (
          <div style={{ padding: "8px 20px", background: "rgba(245,158,11,0.18)", fontSize: 12.5, textAlign: "center" }}>
            {notice}
          </div>
        )}

        <div className="lightbox-media">
          {index > 0 && (
            <button className="lightbox-nav prev" onClick={() => onChangeIndex(index - 1)} aria-label="Anterior">
              <ChevronLeft size={22} />
            </button>
          )}

          {streamUrl ? (
            <video key={asset.id} poster={previewUrl || undefined} controls playsInline autoPlay={asset.mediaType === "video"}>
              {hlsUrl && <source src={hlsUrl} type="application/vnd.apple.mpegurl" />}
              <source src={streamUrl} type="video/mp4" />
            </video>
          ) : previewUrl ? (
            <img src={previewUrl} alt={asset.filename} />
          ) : (
            <p>Prévia indisponível para este arquivo.</p>
          )}

          {index < assets.length - 1 && (
            <button className="lightbox-nav next" onClick={() => onChangeIndex(index + 1)} aria-label="Próxima">
              <ChevronRight size={22} />
            </button>
          )}
        </div>
      </div>

      {showInfo && (
        <aside className="lightbox-inspector">
          <h3 style={{ marginTop: 0, marginBottom: 14, fontSize: 15 }}>Informações & Integridade</h3>

          <div className="inspector-row">
            <span style={{ color: "#98a1b2" }}>Estado do Sync</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 600 }}>
              {asset.syncState === "backed_up_gphotos" ? (
                <>
                  <CheckCheck size={15} color="#34d399" /> Homelab + GPhotos
                </>
              ) : (
                <>
                  <CheckCircle2 size={15} color="#f59e0b" /> Homelab (Original)
                </>
              )}
            </span>
          </div>

          <div className="inspector-row">
            <span style={{ color: "#98a1b2" }}>Streaming atual</span>
            <span>{asset.mediaType === "video" ? "MP4/HLS leve" : "Preview HD WebP 1600px"}</span>
          </div>

          <div className="inspector-row">
            <span style={{ color: "#98a1b2" }}>Dimensões</span>
            <span>{asset.width && asset.height ? `${asset.width} × ${asset.height}` : "—"}</span>
          </div>

          <div className="inspector-row">
            <span style={{ color: "#98a1b2" }}>Original</span>
            <span>{formatBytes(asset.sizeBytes)}</span>
          </div>

          <div className="inspector-row">
            <span style={{ color: "#98a1b2" }}>Câmera</span>
            <span>{[asset.camera.make, asset.camera.model].filter(Boolean).join(" ") || "—"}</span>
          </div>

          <div className="inspector-row">
            <span style={{ color: "#98a1b2" }}>Exposição</span>
            <span>
              {[
                asset.camera.fNumber ? `f/${asset.camera.fNumber}` : null,
                asset.camera.exposureTime,
                asset.camera.iso ? `ISO ${asset.camera.iso}` : null,
              ]
                .filter(Boolean)
                .join(" · ") || "—"}
            </span>
          </div>

          {asset.location && (
            <div className="inspector-row">
              <span style={{ color: "#98a1b2" }}>Local</span>
              <span style={{ textAlign: "right" }}>
                {asset.location.placeName ?? "GPS"}
                {asset.location.lat !== null && asset.location.lon !== null && (
                  <div style={{ fontSize: 11, color: "#98a1b2" }}>
                    {asset.location.lat.toFixed(4)}, {asset.location.lon.toFixed(4)}
                  </div>
                )}
              </span>
            </div>
          )}

          {asset.originalRelPath && <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 11.5, color: "#98a1b2", marginBottom: 4 }}>Caminho no Homelab</div>
            <code
              style={{
                display: "block",
                padding: 8,
                borderRadius: 8,
                background: "rgba(255,255,255,0.05)",
                fontSize: 11,
                wordBreak: "break-all",
              }}
            >
              {asset.originalRelPath}
            </code>
          </div>}

          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 11.5, color: "#98a1b2", marginBottom: 4 }}>SHA-256</div>
            <code
              style={{
                display: "block",
                padding: 8,
                borderRadius: 8,
                background: "rgba(255,255,255,0.05)",
                fontSize: 11,
                wordBreak: "break-all",
              }}
            >
              {asset.sha256}
            </code>
          </div>
        </aside>
      )}
    </div>
  );
}
