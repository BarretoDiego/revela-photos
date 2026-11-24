import { pairBrowser } from "./api/pairing";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  CheckCheck,
  CheckCircle2,
  CloudUpload,
  FolderHeart,
  Heart,
  Image as ImageIcon,
  MapPin,
  QrCode,
  Search,
  Settings,
  Share2,
  Sparkles,
  Upload,
  Video,
} from "lucide-react";
import {
  FototecaApiClient,
  loadConnectionSettings,
  saveConnectionSettings,
  type ConnectionSettings,
} from "./api/client";
import {
  createDemoAssets,
  createDemoBuckets,
  createDemoPlaces,
  createDemoRedundancyStatus,
  DEMO_ALBUMS,
  DEMO_ALBUM_ASSET_MAP,
  DEMO_DEVICES,
  DEMO_SHARES,
  DEMO_USERS,
} from "./demo/demoLibrary";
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
} from "./types";
import { ThumbImage } from "./components/ThumbImage";
import { Lightbox } from "./components/Lightbox";
import { PlacesView } from "./components/PlacesView";
import { RedundancyPanel } from "./components/RedundancyPanel";
import { PairingPanel } from "./components/PairingPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { AlbumsView, SharedView } from "./components/AlbumsAndSharing";

type NavTab = "timeline" | "albums" | "shared" | "places" | "redundancy" | "pairing" | "settings";

function formatMonthHeading(yyyyMm: string): string {
  const [y, m] = yyyyMm.split("-").map(Number);
  if (!y || !m) return yyyyMm;
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("pt-BR", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function App() {
  const [connection, setConnection] = useState<ConnectionSettings>(() => loadConnectionSettings());
  const [theme, setTheme] = useState<"light" | "dark" | "system">(() => {
    const saved = localStorage.getItem("fototeca.theme");
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  });

  const [manualUrl, setManualUrl] = useState(connection.baseUrl);
  const [manualToken, setManualToken] = useState(connection.token);
  const [pairingUri, setPairingUri] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [joining, setJoining] = useState(false);
  const [activeMonth, setActiveMonth] = useState<string | null>(null);
  const [timelineTotal, setTimelineTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);

  const [tab, setTab] = useState<NavTab>("timeline");
  const [identity, setIdentity] = useState<ServerIdentity | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);

  // Library state
  const [assets, setAssets] = useState<FototecaAsset[]>([]);
  const [buckets, setBuckets] = useState<TimelineBucket[]>([]);
  const [places, setPlaces] = useState<PlaceCluster[]>([]);
  const [albums, setAlbums] = useState<AlbumSummary[]>([]);
  const [shares, setShares] = useState<ShareLinkItem[]>([]);
  const [users, setUsers] = useState<SuiteUser[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [pendingClaims, setPendingClaims] = useState<PendingPairClaim[]>([]);
  const [redundancy, setRedundancy] = useState<RedundancyStatus | null>(null);

  // Filters & UI state
  const [search, setSearch] = useState("");
  const [filterFav, setFilterFav] = useState(false);
  const [filterVideo, setFilterVideo] = useState(false);
  const [activeAlbumId, setActiveAlbumId] = useState<string | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [publicShareToken] = useState<string | null>(() => {
    const match = window.location.pathname.match(/^\/share\/([^/]+)/);
    return match ? decodeURIComponent(match[1]!) : null;
  });
  const [publicShareData, setPublicShareData] = useState<{
    title: string;
    allowDownload: boolean;
    expiresAt: string | null;
    assets: FototecaAsset[];
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const client = useMemo(() => new FototecaApiClient(connection), [connection]);
  const publicClient = useMemo(() => new FototecaApiClient({ baseUrl: "", token: "", demoMode: false }), []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }, []);

  // Theme application
  useEffect(() => {
    localStorage.setItem("fototeca.theme", theme);
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const effective = theme === "system" ? (mq.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = effective;
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  const updateConnection = useCallback((next: ConnectionSettings) => {
    saveConnectionSettings(next);
    setConnection(next);
  }, []);

  // Public share view mode
  useEffect(() => {
    if (!publicShareToken) return;
    void publicClient
      .getPublicShare(publicShareToken)
      .then((data) => setPublicShareData(data))
      .catch((err) => setConnectionError(err instanceof Error ? err.message : "Link inválido ou expirado"));
  }, [publicClient, publicShareToken]);

  // Load main library data (either Demo Mode or real Homelab API)
  const refreshAll = useCallback(async () => {
    if (publicShareToken) return;

    if (connection.demoMode) {
      setConnectionError(null);
      const demoAssets = createDemoAssets();
      setIdentity({
        name: "Fototeca Demo",
        app: "fototeca",
        version: "0.1.0",
        deviceId: "demo-browser",
        role: "owner",
        viaLoopbackAdmin: true,
        user: { id: "demo-owner", username: "owner", displayName: "Demo (App Review)", role: "owner" },
        capabilities: ["demo-mode", "streaming-preview", "google-photos-redundancy"],
      });
      setAssets(demoAssets);
      setTimelineTotal(demoAssets.length);
      setBuckets(createDemoBuckets(demoAssets));
      setPlaces(createDemoPlaces(demoAssets));
      setAlbums(DEMO_ALBUMS);
      setShares(DEMO_SHARES);
      setUsers(DEMO_USERS);
      setDevices(DEMO_DEVICES);
      setPendingClaims([]);
      setRedundancy(createDemoRedundancyStatus(demoAssets));
      return;
    }

    try {
      const id = await client.getIdentity();
      setIdentity(id);
      setConnectionError(null);

      const [assetsRes, bucketsRes, placesRes, albumsRes, sharesRes] = await Promise.all([
        client.listAssets({ limit: 120, month: activeMonth ?? undefined, albumId: activeAlbumId ?? undefined }),
        client.getTimelineBuckets(),
        client.getPlaces(),
        client.listAlbums(),
        client.listShares(),
      ]);

      setAssets(assetsRes.assets);
      setTimelineTotal(assetsRes.total);
      setBuckets(bucketsRes.buckets);
      setPlaces(placesRes.places);
      setAlbums(albumsRes.albums);
      setShares(sharesRes.shares);

      if (id.role === "owner") {
        const [devRes, pendRes, usersRes, redRes] = await Promise.all([
          client.listDevices(),
          client.listPendingPairClaims(),
          client.listUsers(),
          client.getRedundancyStatus(),
        ]);
        setDevices(devRes.devices);
        setPendingClaims(pendRes.pending);
        setUsers(usersRes.users);
        setRedundancy(redRes);
      }
    } catch (err) {
      setIdentity(null);
      setConnectionError(err instanceof Error ? err.message : "Não foi possível conectar ao servidor Fototeca.");
    }
  }, [client, connection.demoMode, publicShareToken, activeMonth, activeAlbumId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const refreshPairingOnly = useCallback(async () => {
    if (connection.demoMode || identity?.role !== "owner") return;
    try {
      const [devRes, pendRes] = await Promise.all([client.listDevices(), client.listPendingPairClaims()]);
      setDevices(devRes.devices);
      setPendingClaims(pendRes.pending);
    } catch {
      // ignore poll errors
    }
  }, [client, connection.demoMode, identity?.role]);

  // Filtered assets for timeline
  const visibleAssets = useMemo(() => {
    let list = assets;
    if (activeMonth) list = list.filter((asset) => asset.takenAt.startsWith(activeMonth));
    if (activeAlbumId) {
      if (connection.demoMode) {
        const ids = new Set(DEMO_ALBUM_ASSET_MAP[activeAlbumId] ?? []);
        list = list.filter((a) => ids.has(a.id));
      }
    }
    if (filterFav) list = list.filter((a) => a.favorite);
    if (filterVideo) list = list.filter((a) => a.mediaType === "video");
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (a) =>
          a.filename.toLowerCase().includes(q) ||
          (a.location?.placeName ?? "").toLowerCase().includes(q) ||
          (a.camera.model ?? "").toLowerCase().includes(q)
      );
    }
    return list;
  }, [activeAlbumId, activeMonth, assets, connection.demoMode, filterFav, filterVideo, search]);

  const loadMore = async () => {
    if (loadingMore || connection.demoMode) return;
    setLoadingMore(true);
    try {
      const result = await client.listAssets({
        limit: 120, offset: assets.length, month: activeMonth ?? undefined, albumId: activeAlbumId ?? undefined,
      });
      setAssets((current) => [...new Map([...current, ...result.assets].map((asset) => [asset.id, asset])).values()]);
      setTimelineTotal(result.total);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Não foi possível carregar mais fotos.");
    } finally {
      setLoadingMore(false);
    }
  };

  const joinFromInvite = async () => {
    if (joining) return;
    setJoining(true);
    setConnectionError(null);
    try {
      await pairBrowser(pairingUri, setPairingCode, updateConnection);
      setPairingUri("");
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : "Falha no pareamento.");
    } finally {
      setJoining(false);
      setPairingCode("");
    }
  };

  const groupedByMonth = useMemo(() => {
    const map = new Map<string, FototecaAsset[]>();
    for (const a of visibleAssets) {
      const key = a.takenAt.slice(0, 7);
      const arr = map.get(key) ?? [];
      arr.push(a);
      map.set(key, arr);
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [visibleAssets]);

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    if (connection.demoMode) {
      showToast("Modo demonstração: conecte seu Homelab para enviar fotos originais.");
      return;
    }
    let uploaded = 0;
    let deduped = 0;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!;
      setUploadProgress(`Enviando ${i + 1}/${files.length}: ${file.name}`);
      try {
        const res = await client.uploadFile(file);
        if (res.deduplicated) deduped += 1;
        else uploaded += 1;
      } catch (err) {
        showToast(`Erro em ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setUploadProgress(null);
    showToast(`${uploaded} novo(s) salvo(s) no Homelab${deduped > 0 ? ` · ${deduped} já existente(s) (SHA-256)` : ""}.`);
    await refreshAll();
  };

  const handleToggleFavorite = async (asset: FototecaAsset) => {
    const next = !asset.favorite;
    setAssets((prev) => prev.map((a) => (a.id === asset.id ? { ...a, favorite: next } : a)));
    if (!connection.demoMode) {
      await client.updateAsset(asset.id, { favorite: next });
    }
  };

  const handleDeleteAsset = async (asset: FototecaAsset) => {
    setAssets((prev) => prev.filter((a) => a.id !== asset.id));
    setLightboxIndex(null);
    if (!connection.demoMode) {
      await client.deleteAsset(asset.id);
    }
    showToast("Item movido para a lixeira.");
  };

  const handleCreateAssetShare = async (asset: FototecaAsset) => {
    if (connection.demoMode) {
      showToast("Link demo (7 dias) copiado.");
      return;
    }
    const created = await client.createShare({ assetId: asset.id, title: asset.filename, expiresInHours: 168 });
    const fullUrl = created.shareUrl ?? `${connection.baseUrl || window.location.origin}${created.sharePath}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
    } catch {
      // ignore
    }
    showToast(`Link com expiração (7d) criado: ${fullUrl}`);
    await refreshAll();
  };

  const handleOpenAlbum = (album: AlbumSummary) => {
    setActiveMonth(null);
    setActiveAlbumId(album.id);
    setTab("timeline");
  };

  const handleClearAlbumFilter = () => setActiveAlbumId(null);

  // --- Public Share Link Screen ---
  if (publicShareToken) {
    return (
      <div style={{ maxWidth: 1180, margin: "0 auto", padding: "28px 20px" }}>
        <div className="brand" style={{ paddingLeft: 0 }}>
          <div className="brand-mark">
            <Camera size={18} />
          </div>
          <div>
            <div className="brand-title">Fototeca · Compartilhamento Seguro</div>
            <div className="brand-sub">Link temporário privado via Homelab</div>
          </div>
        </div>

        {connectionError && <div className="card">{connectionError}</div>}
        {publicShareData && (
          <>
            <div className="card" style={{ marginBottom: 18 }}>
              <h1 style={{ margin: 0, fontSize: 22 }}>{publicShareData.title}</h1>
              <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--fg-muted)" }}>
                {publicShareData.assets.length} itens ·{" "}
                {publicShareData.expiresAt
                  ? `Expira em ${new Date(publicShareData.expiresAt).toLocaleString("pt-BR")}`
                  : "Sem expiração"}
              </p>
            </div>
            <div className="photo-grid">
              {publicShareData.assets.map((a, i) => (
                <button key={a.id} className="photo-tile" onClick={() => setLightboxIndex(i)}>
                  <ThumbImage src={publicClient.assetUrl(a.urls.thumb)} alt={a.filename} thumbhash={a.thumbhash} />
                </button>
              ))}
            </div>
            {lightboxIndex !== null && (
              <Lightbox
                assets={publicShareData.assets}
                index={lightboxIndex}
                resolveUrl={(u) => publicClient.assetUrl(u)}
                onClose={() => setLightboxIndex(null)}
                onChangeIndex={setLightboxIndex}
                onToggleFavorite={() => undefined}
                onCreateShare={() => undefined}
                readOnly
              />
            )}
          </>
        )}
      </div>
    );
  }

  // --- First-run / Unconnected Onboarding Screen (Simple UX + Collapsed Advanced + Demo Mode) ---
  if (!identity && !connection.demoMode) {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 20 }}>
        <div className="card" style={{ maxWidth: 500, width: "100%", padding: 26 }}>
          <div className="brand" style={{ padding: 0, marginBottom: 16 }}>
            <div className="brand-mark">
              <Camera size={20} />
            </div>
            <div>
              <div className="brand-title">Fototeca</div>
              <div className="brand-sub">Google Photos privado no seu Homelab · GNU AGPLv3</div>
            </div>
          </div>

          <p style={{ fontSize: 14, color: "var(--fg-muted)", lineHeight: 1.55 }}>
            Conecte-se ao seu servidor Fototeca pela sua rede <strong>Tailscale</strong> (porta <code>8480</code>) ou
            experimente agora no <strong>Modo Demonstração</strong> offline.
          </p>

          {connectionError && (
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--warn-soft)",
                color: "var(--warn)",
                fontSize: 12.5,
                marginBottom: 14,
              }}
            >
              Servidor não autenticado ou inacessível ({connectionError}).
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <button
              className="btn btn-primary"
              onClick={() => updateConnection({ ...connection, demoMode: true })}
            >
              <Sparkles size={16} /> Abrir em Modo Demonstração (App Review / Preview)
            </button>

            <form onSubmit={(event) => { event.preventDefault(); void joinFromInvite(); }}>
              <div className="field">
                <label htmlFor="pair-invite">Convite de pareamento</label>
                <input id="pair-invite" className="input" placeholder="fototeca://pair?…" autoComplete="off"
                  value={pairingUri} onChange={(event) => setPairingUri(event.target.value)} />
              </div>
              <button className="btn" disabled={joining || !pairingUri.trim()}>Parear navegador</button>
              {pairingCode && <p role="status">Confirme o código <strong>{pairingCode}</strong> no servidor.</p>}
            </form>

            <button className="btn" onClick={() => void refreshAll()}>
              Tentar reconectar automaticamente
            </button>
          </div>

          <details className="advanced-box">
            <summary>Avançado — Conexão manual (URL & Token)</summary>
            <div style={{ marginTop: 12 }}>
              <div className="field">
                <label>URL do servidor HTTPS (vazio = mesma origem)</label>
                <input
                  className="input"
                  placeholder="https://fototeca.example.com:8480"
                  value={manualUrl}
                  onChange={(e) => setManualUrl(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Token do Dispositivo</label>
                <input
                  className="input"
                  type="password"
                  placeholder="Token Bearer obtido no Pareamento v2"
                  value={manualToken}
                  onChange={(e) => setManualToken(e.target.value)}
                />
              </div>
              <button className="btn btn-primary" onClick={() => updateConnection({ baseUrl: manualUrl.trim(), token: manualToken.trim(), demoMode: false })}>
                Conectar
              </button>
            </div>
          </details>
        </div>
      </div>
    );
  }

  const isOwner = identity?.role === "owner";

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <Camera size={18} />
          </div>
          <div>
            <div className="brand-title">Fototeca</div>
            <div className="brand-sub">{identity?.name ?? "Homelab"}</div>
          </div>
        </div>

        <button className={`nav-item ${tab === "timeline" ? "active" : ""}`} onClick={() => setTab("timeline")}>
          <ImageIcon size={18} /> Fotos
        </button>
        <button className={`nav-item ${tab === "albums" ? "active" : ""}`} onClick={() => setTab("albums")}>
          <FolderHeart size={18} /> Álbuns
        </button>
        <button className={`nav-item ${tab === "shared" ? "active" : ""}`} onClick={() => setTab("shared")}>
          <Share2 size={18} /> Compartilhados
        </button>
        <button className={`nav-item ${tab === "places" ? "active" : ""}`} onClick={() => setTab("places")}>
          <MapPin size={18} /> Mapa & Lugares
        </button>
        {isOwner && (
          <>
            <button className={`nav-item ${tab === "redundancy" ? "active" : ""}`} onClick={() => setTab("redundancy")}>
              <CloudUpload size={18} /> Redundância GPhotos
            </button>
            <button className={`nav-item ${tab === "pairing" ? "active" : ""}`} onClick={() => setTab("pairing")}>
              <QrCode size={18} /> Pareamento v2
              {pendingClaims.length > 0 && (
                <span className="badge warn" style={{ marginLeft: "auto" }}>
                  {pendingClaims.length}
                </span>
              )}
            </button>
          </>
        )}
        <button className={`nav-item ${tab === "settings" ? "active" : ""}`} onClick={() => setTab("settings")}>
          <Settings size={18} /> Configurações
        </button>

        <div className="sidebar-footer">
          <div style={{ fontSize: 12, color: "var(--fg-muted)", padding: "0 6px" }}>
            <strong>{assets.length}</strong> itens · Streaming leve ativo
          </div>
          {redundancy && (
            <div style={{ fontSize: 11.5, color: "var(--fg-muted)", padding: "0 6px" }}>
              GPhotos: <strong>{redundancy.counts.backedUpGphotos}</strong>/{redundancy.counts.total}
            </div>
          )}
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="search-box">
            <Search size={16} color="var(--fg-muted)" />
            <input
              placeholder="Buscar por local, câmera ou arquivo..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,video/*"
              style={{ display: "none" }}
              onChange={(e) => void handleUploadFiles(e.target.files)}
            />
            <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
              <Upload size={15} /> Enviar originais
            </button>
          </div>
        </header>

        <main className="content">
          {connection.demoMode && (
            <div className="demo-banner">
              <span>
                <strong>Modo Demonstração ativo</strong> — Galeria editorial offline pronta para avaliação em lojas
                (App Store / Google Play).
              </span>
              <button
                className="btn"
                onClick={() => updateConnection({ ...connection, demoMode: false })}
              >
                Conectar ao Homelab
              </button>
            </div>
          )}

          {uploadProgress && <div className="demo-banner">{uploadProgress}</div>}
          {toast && <div className="demo-banner">{toast}</div>}

          {tab === "timeline" && (
            <>
              <div className="filter-strip">
                {activeAlbumId && (
                  <button className="chip active" onClick={() => void handleClearAlbumFilter()}>
                    Álbum filtrado ×
                  </button>
                )}
                <button className={`chip ${filterFav ? "active" : ""}`} onClick={() => setFilterFav((v) => !v)}>
                  <Heart size={13} /> Favoritas
                </button>
                <button className={`chip ${filterVideo ? "active" : ""}`} onClick={() => setFilterVideo((v) => !v)}>
                  <Video size={13} /> Vídeos
                </button>
                <span style={{ marginLeft: "auto", fontSize: 12.5, color: "var(--fg-muted)" }}>
                  Grade WebP 320px · Originais preservados no Homelab
                </span>
              </div>

              {groupedByMonth.length === 0 ? (
                <div className="card" style={{ textAlign: "center", padding: 48 }}>
                  <h3 style={{ marginTop: 0 }}>Sua Fototeca está pronta</h3>
                  <p style={{ color: "var(--fg-muted)", maxWidth: 440, margin: "0 auto 18px" }}>
                    Envie fotos ou vídeos pelo botão acima, ou pareie seu celular via QR Code (Pareamento v2) para
                    backup automático.
                  </p>
                  <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
                    <Upload size={16} /> Enviar primeiras fotos
                  </button>
                </div>
              ) : (
                <div className="timeline-layout">
                  <div>
                    {groupedByMonth.map(([monthKey, items]) => (
                      <section key={monthKey} id={`month-${monthKey}`} className="month-section">
                        <div className="month-header">
                          <h2>{formatMonthHeading(monthKey)}</h2>
                          <span>
                            {items.length} {items.length === 1 ? "item" : "itens"}
                          </span>
                        </div>
                        <div className="photo-grid">
                          {items.map((asset) => {
                            const flatIdx = visibleAssets.findIndex((a) => a.id === asset.id);
                            return (
                              <button
                                key={asset.id}
                                className="photo-tile"
                                onClick={() => setLightboxIndex(flatIdx)}
                              >
                                <ThumbImage
                                  src={client.assetUrl(asset.urls.thumb)}
                                  alt={asset.filename}
                                  thumbhash={asset.thumbhash}
                                />
                                <div className="tile-badges">
                                  {asset.favorite && (
                                    <span className="badge">
                                      <Heart size={11} fill="#f59e0b" color="#f59e0b" />
                                    </span>
                                  )}
                                  <span
                                    className="badge"
                                    title={
                                      asset.syncState === "backed_up_gphotos"
                                        ? "Original no Homelab + Redundância Google Photos"
                                        : "Original confirmado no Homelab"
                                    }
                                  >
                                    {asset.syncState === "backed_up_gphotos" ? (
                                      <CheckCheck size={12} color="#34d399" />
                                    ) : (
                                      <CheckCircle2 size={12} color="#f59e0b" />
                                    )}
                                  </span>
                                </div>
                                <div className="tile-overlay">
                                  <div />
                                  <div style={{ fontSize: 11, color: "#fff", textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {asset.location?.placeName || asset.filename}
                                  </div>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </section>
                    ))}
                    {!connection.demoMode && assets.length < timelineTotal && (
                      <button className="btn" onClick={() => void loadMore()} disabled={loadingMore}>Carregar mais</button>
                    )}
                  </div>

                  <nav className="scrubber" aria-label="Navegação por ano e mês">
                    {activeMonth && <button onClick={() => setActiveMonth(null)}>Todos os meses</button>}
                    {buckets.map((b) => (
                      <button
                        key={b.month}
                        aria-pressed={activeMonth === b.month}
                        onClick={() => {
                          if (document.getElementById(`month-${b.month}`) && !activeMonth) {
                            document.getElementById(`month-${b.month}`)?.scrollIntoView({ behavior: "smooth" });
                          } else {
                            setActiveAlbumId(null);
                            setActiveMonth(b.month);
                          }
                        }}
                      >
                        {b.month}
                      </button>
                    ))}
                  </nav>
                </div>
              )}
            </>
          )}

          {tab === "albums" && (
            <AlbumsView
              albums={albums}
              assets={assets}
              users={users}
              resolveUrl={(u) => client.assetUrl(u)}
              isOwner={isOwner}
              onCreateAlbum={async (title, description) => {
                if (connection.demoMode) {
                  setAlbums((prev) => [
                    {
                      id: `demo-${Date.now()}`,
                      ownerId: "demo-owner",
                      title,
                      description: description ?? null,
                      coverAssetId: null,
                      assetCount: 0,
                      memberCount: 0,
                      shared: false,
                      members: [],
                      createdAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                    },
                    ...prev,
                  ]);
                  return;
                }
                await client.createAlbum(title, description);
                await refreshAll();
              }}
              onOpenAlbum={(album) => void handleOpenAlbum(album)}
              onShareWithFriend={async (albumId, userId) => {
                if (!connection.demoMode) {
                  await client.addAlbumMember(albumId, userId, "view");
                  await refreshAll();
                }
                showToast("Álbum compartilhado com amigo.");
              }}
              onCreateShareLink={async (album, hours) => {
                if (connection.demoMode) {
                  return `${window.location.origin}/share/demo-${album.id}`;
                }
                const created = await client.createShare({
                  albumId: album.id,
                  title: album.title,
                  expiresInHours: hours,
                });
                await refreshAll();
                return created.shareUrl ?? `${connection.baseUrl || window.location.origin}${created.sharePath}`;
              }}
            />
          )}

          {tab === "shared" && (
            <SharedView
              albums={albums}
              shares={shares}
              users={users}
              isOwner={isOwner}
              onCreateFriend={async (name) => {
                if (connection.demoMode) {
                  setUsers((u) => [
                    ...u,
                    {
                      id: `demo-f-${Date.now()}`,
                      username: name.toLowerCase(),
                      displayName: name,
                      role: "friend",
                      createdAt: new Date().toISOString(),
                    },
                  ]);
                  return;
                }
                await client.createUser(name, "friend");
                await refreshAll();
              }}
              onRevokeShare={async (id) => {
                if (connection.demoMode) {
                  setShares((s) => s.filter((x) => x.id !== id));
                  return;
                }
                await client.revokeShare(id);
                await refreshAll();
              }}
              onOpenAlbum={(album) => void handleOpenAlbum(album)}
            />
          )}

          {tab === "places" && (
            <PlacesView
              places={places}
              assets={assets}
              resolveUrl={(u) => client.assetUrl(u)}
              onOpenAsset={(assetId) => {
                const idx = visibleAssets.findIndex((a) => a.id === assetId);
                if (idx >= 0) setLightboxIndex(idx);
              }}
            />
          )}

          {tab === "redundancy" && isOwner && (
            <RedundancyPanel
              status={redundancy}
              demoMode={connection.demoMode}
              onSaveConfig={async (patch: {
                enabled?: boolean;
                adapter?: RedundancyAdapterKind;
                dryRun?: boolean;
                rcloneRemote?: string;
                rcloneDestPath?: string;
                oauthClientId?: string;
                rateLimitPerMin?: number;
              }) => {
                if (connection.demoMode) {
                  setRedundancy((prev) =>
                    prev
                      ? {
                          ...prev,
                          config: {
                            ...prev.config,
                            enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : prev.config.enabled,
                            adapter: patch.adapter ?? prev.config.adapter,
                            dry_run: patch.dryRun !== undefined ? (patch.dryRun ? 1 : 0) : prev.config.dry_run,
                            rclone_remote: patch.rcloneRemote ?? prev.config.rclone_remote,
                            rclone_dest_path: patch.rcloneDestPath ?? prev.config.rclone_dest_path,
                            rate_limit_per_min: patch.rateLimitPerMin ?? prev.config.rate_limit_per_min,
                          },
                        }
                      : prev
                  );
                  return;
                }
                const res = await client.updateRedundancyConfig(patch);
                setRedundancy(res.status);
              }}
              onRunNow={async () => {
                if (connection.demoMode) {
                  setAssets((prev) => prev.map((a) => ({ ...a, syncState: "backed_up_gphotos" })));
                  setRedundancy((prev) =>
                    prev
                      ? {
                          ...prev,
                          counts: {
                            ...prev.counts,
                            syncedHomelab: 0,
                            backedUpGphotos: prev.counts.total,
                          },
                        }
                      : prev
                  );
                  return;
                }
                const res = await client.runRedundancyNow();
                setRedundancy(res.status);
                await refreshAll();
              }}
              onRetryFailed={async () => {
                if (!connection.demoMode) {
                  await client.retryRedundancyFailed();
                  await refreshAll();
                }
              }}
            />
          )}

          {tab === "pairing" && isOwner && (
            <PairingPanel
              demoMode={connection.demoMode}
              devices={devices}
              pending={pendingClaims}
              onCreateSession={async () => {
                if (connection.demoMode) {
                  const demoUri =
                    "fototeca://pair?v=2&name=FototecaDemo&pair=00112233445566778899aabbccddeeff&url=https%3A%2F%2Fdemo.example.com%3A8480";
                  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220" viewBox="0 0 220 220"><rect width="220" height="220" fill="#fff"/><rect x="20" y="20" width="54" height="54" fill="#111"/><rect x="146" y="20" width="54" height="54" fill="#111"/><rect x="20" y="146" width="54" height="54" fill="#111"/><rect x="92" y="92" width="36" height="36" fill="#d97706"/></svg>`;
                  return {
                    uri: demoUri,
                    qrDataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
                    expiresAt: new Date(Date.now() + 600_000).toISOString(),
                    urls: ["https://demo.example.com:8480"],
                  };
                }
                const s = await client.createPairSession();
                return s;
              }}
              onApprove={async (requestId, role: UserRole, friendName?: string) => {
                if (!connection.demoMode) {
                  await client.approvePairClaim(requestId, role, friendName);
                  await refreshPairingOnly();
                }
                showToast("Dispositivo aprovado!");
              }}
              onDeny={async (requestId) => {
                if (!connection.demoMode) {
                  await client.denyPairClaim(requestId);
                  await refreshPairingOnly();
                }
                showToast("Pedido recusado.");
              }}
              onRevokeDevice={async (deviceId) => {
                if (connection.demoMode) {
                  setDevices((d) =>
                    d.map((x) => (x.id === deviceId ? { ...x, revoked_at: new Date().toISOString() } : x))
                  );
                  return;
                }
                await client.revokeDevice(deviceId);
                await refreshPairingOnly();
                showToast("Token do dispositivo revogado.");
              }}
              onRefresh={refreshPairingOnly}
            />
          )}

          {tab === "settings" && (
            <SettingsPanel
              theme={theme}
              onChangeTheme={setTheme}
              connection={connection}
              onUpdateConnection={updateConnection}
              identity={identity}
            />
          )}
        </main>
      </div>

      {/* Responsive mobile bottom navigation */}
      <nav className="mobile-nav" aria-label="Navegação principal">
        <button className={tab === "timeline" ? "active" : ""} onClick={() => setTab("timeline")}>
          <ImageIcon size={18} />
          <span>Fotos</span>
        </button>
        <button className={tab === "albums" ? "active" : ""} onClick={() => setTab("albums")}>
          <FolderHeart size={18} />
          <span>Álbuns</span>
        </button>
        <button className={tab === "shared" ? "active" : ""} onClick={() => setTab("shared")}>
          <Share2 size={18} />
          <span>Amigos</span>
        </button>
        <button className={tab === "places" ? "active" : ""} onClick={() => setTab("places")}>
          <MapPin size={18} />
          <span>Mapa</span>
        </button>
        <button className={tab === "redundancy" ? "active" : ""} onClick={() => setTab("redundancy")}>
          <CloudUpload size={18} />
          <span>Backup</span>
        </button>
        <button className={tab === "settings" ? "active" : ""} onClick={() => setTab("settings")}>
          <Settings size={18} />
          <span>Ajustes</span>
        </button>
      </nav>

      {lightboxIndex !== null && (
        <Lightbox
          assets={visibleAssets}
          index={lightboxIndex}
          resolveUrl={(u) => client.assetUrl(u)}
          onClose={() => setLightboxIndex(null)}
          onChangeIndex={setLightboxIndex}
          onToggleFavorite={(a) => void handleToggleFavorite(a)}
          onCreateShare={(a) => void handleCreateAssetShare(a)}
          onDelete={(a) => void handleDeleteAsset(a)}
        />
      )}
    </div>
  );
}
