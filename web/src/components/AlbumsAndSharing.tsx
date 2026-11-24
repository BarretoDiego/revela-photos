import { useState } from "react";
import { Copy, FolderPlus, Link2, Plus, Share2, Trash2, UserPlus, Users } from "lucide-react";
import type { AlbumSummary, FototecaAsset, ShareLinkItem, SuiteUser } from "../types";
import { ThumbImage } from "./ThumbImage";

interface AlbumsViewProps {
  albums: AlbumSummary[];
  assets: FototecaAsset[];
  users: SuiteUser[];
  resolveUrl: (url: string | null) => string;
  onCreateAlbum: (title: string, description?: string) => Promise<void>;
  onOpenAlbum: (album: AlbumSummary) => void;
  onShareWithFriend: (albumId: string, userId: string) => Promise<void>;
  onCreateShareLink: (album: AlbumSummary, expiresInHours: number | null) => Promise<string | null>;
  isOwner: boolean;
}

export function AlbumsView({
  albums,
  assets,
  users,
  resolveUrl,
  onCreateAlbum,
  onOpenAlbum,
  onShareWithFriend,
  onCreateShareLink,
  isOwner,
}: AlbumsViewProps) {
  const [title, setTitle] = useState("");
  const [desc, setDesc] = useState("");
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const friends = users.filter((u) => u.role === "friend");

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    await onCreateAlbum(title.trim(), desc.trim() || undefined);
    setTitle("");
    setDesc("");
  };

  const handleLink = async (album: AlbumSummary) => {
    const link = await onCreateShareLink(album, 168); // 7 days default
    if (link) {
      setCopiedUrl(link);
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        // ignore clipboard failure
      }
      setTimeout(() => setCopiedUrl(null), 5000);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <form className="card" onSubmit={(e) => void handleCreate(e)} style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
        <div className="field" style={{ flex: "1 1 220px", marginBottom: 0 }}>
          <label>Novo álbum</label>
          <input
            className="input"
            placeholder="Ex.: Viagem de Verão 2026"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="field" style={{ flex: "1 1 240px", marginBottom: 0 }}>
          <label>Descrição (opcional)</label>
          <input
            className="input"
            placeholder="Curadoria de momentos"
            value={desc}
            onChange={(e) => setDesc(e.target.value)}
          />
        </div>
        <button type="submit" className="btn btn-primary">
          <FolderPlus size={16} /> Criar álbum
        </button>
      </form>

      {copiedUrl && (
        <div className="demo-banner">
          <span>
            <strong>Link com expiração (7 dias) criado:</strong> <code>{copiedUrl}</code>
          </span>
          <button
            className="btn"
            onClick={() => {
              void navigator.clipboard?.writeText(copiedUrl);
            }}
          >
            <Copy size={14} /> Copiar
          </button>
        </div>
      )}

      {albums.length === 0 ? (
        <div className="card" style={{ textAlign: "center", color: "var(--fg-muted)" }}>
          Nenhum álbum criado ainda.
        </div>
      ) : (
        <div className="grid-3">
          {albums.map((album) => {
            const cover = album.coverAssetId ? assetById.get(album.coverAssetId) : undefined;
            return (
              <div key={album.id} className="card" style={{ padding: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
                <button
                  onClick={() => onOpenAlbum(album)}
                  style={{
                    border: 0,
                    padding: 0,
                    background: "var(--bg-subtle)",
                    aspectRatio: "16 / 10",
                    width: "100%",
                    cursor: "pointer",
                    overflow: "hidden",
                  }}
                >
                  {cover ? (
                    <ThumbImage src={resolveUrl(cover.urls.thumb)} alt={album.title} thumbhash={cover.thumbhash} />
                  ) : (
                    <div style={{ height: "100%", display: "grid", placeItems: "center", color: "var(--fg-muted)", fontSize: 13 }}>
                      Álbum vazio
                    </div>
                  )}
                </button>
                <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                    <div>
                      <div style={{ fontWeight: 650, fontSize: 15 }}>{album.title}</div>
                      {album.description && (
                        <div style={{ fontSize: 12.5, color: "var(--fg-muted)", marginTop: 2 }}>{album.description}</div>
                      )}
                    </div>
                    <span className="badge">{album.assetCount}</span>
                  </div>

                  {album.members.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                      {album.members.map((m) => (
                        <span key={m.userId} className="badge ok">
                          <Users size={11} /> {m.displayName}
                        </span>
                      ))}
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 6, marginTop: 4, flexWrap: "wrap" }}>
                    <button className="btn" onClick={() => onOpenAlbum(album)}>
                      Abrir
                    </button>
                    <button className="btn" onClick={() => void handleLink(album)} title="Criar link com expiração">
                      <Share2 size={14} /> Link 7d
                    </button>
                    {isOwner && friends.length > 0 && (
                      <select
                        className="select"
                        style={{ width: "auto", padding: "6px 10px", fontSize: 12.5 }}
                        defaultValue=""
                        onChange={(e) => {
                          const uid = e.target.value;
                          if (uid) {
                            void onShareWithFriend(album.id, uid);
                            e.target.value = "";
                          }
                        }}
                      >
                        <option value="">+ Compartilhar com amigo</option>
                        {friends.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.displayName}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface SharedViewProps {
  albums: AlbumSummary[];
  shares: ShareLinkItem[];
  users: SuiteUser[];
  isOwner: boolean;
  onCreateFriend: (name: string) => Promise<void>;
  onRevokeShare: (id: string) => Promise<void>;
  onOpenAlbum: (album: AlbumSummary) => void;
}

export function SharedView({
  albums,
  shares,
  users,
  isOwner,
  onCreateFriend,
  onRevokeShare,
  onOpenAlbum,
}: SharedViewProps) {
  const [friendName, setFriendName] = useState("");
  const sharedAlbums = albums.filter((a) => a.shared);
  const friends = users.filter((u) => u.role === "friend");

  const handleAddFriend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!friendName.trim()) return;
    await onCreateFriend(friendName.trim());
    setFriendName("");
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div className="grid-2">
        <div className="card">
          <h2 style={{ margin: 0, fontSize: 18, display: "flex", alignItems: "center", gap: 8 }}>
            <Users size={19} color="var(--accent)" /> Álbuns Compartilhados
          </h2>
          <p style={{ fontSize: 13, color: "var(--fg-muted)", marginTop: 6 }}>
            Amigos pareados via Tailscale Sharing veem apenas os álbuns liberados para eles — nunca sua biblioteca privada.
          </p>

          {sharedAlbums.length === 0 ? (
            <p style={{ fontSize: 13, color: "var(--fg-muted)" }}>Nenhum álbum compartilhado ainda.</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 12 }}>
              {sharedAlbums.map((al) => (
                <div
                  key={al.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{al.title}</div>
                    <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>
                      {al.assetCount} itens · {al.members.map((m) => m.displayName).join(", ") || "Compartilhado"}
                    </div>
                  </div>
                  <button className="btn" onClick={() => onOpenAlbum(al)}>
                    Ver
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {isOwner && (
          <div className="card">
            <h3 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
              <UserPlus size={18} color="var(--accent)" /> Contas de Amigos
            </h3>
            <form onSubmit={(e) => void handleAddFriend(e)} style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <input
                className="input"
                placeholder="Nome do amigo (ex.: Camila)"
                value={friendName}
                onChange={(e) => setFriendName(e.target.value)}
              />
              <button type="submit" className="btn btn-primary">
                <Plus size={15} /> Criar
              </button>
            </form>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 12 }}>
              {friends.length === 0 ? (
                <span style={{ fontSize: 13, color: "var(--fg-muted)" }}>Nenhuma conta de amigo cadastrada.</span>
              ) : (
                friends.map((f) => (
                  <div
                    key={f.id}
                    style={{
                      padding: "8px 12px",
                      borderRadius: 10,
                      background: "var(--bg)",
                      border: "1px solid var(--border)",
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: 13.5,
                    }}
                  >
                    <strong>{f.displayName}</strong>
                    <span style={{ color: "var(--fg-muted)" }}>@{f.username}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Link2 size={18} color="var(--accent)" /> Links Compartilhados com Expiração
        </h3>
        {shares.length === 0 ? (
          <p style={{ fontSize: 13, color: "var(--fg-muted)", marginBottom: 0 }}>
            Nenhum link ativo. Crie um link diretamente a partir de qualquer foto ou álbum.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {shares.map((s) => (
              <div
                key={s.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "10px 14px",
                  borderRadius: 10,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>
                    {s.title || (s.albumId ? "Álbum compartilhado" : "Foto compartilhada")}{" "}
                    <code style={{ fontSize: 11.5, color: "var(--fg-muted)" }}>#{s.tokenPreview}</code>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--fg-muted)", marginTop: 2 }}>
                    {s.expiresAt ? `Expira em ${new Date(s.expiresAt).toLocaleString("pt-BR")}` : "Sem expiração"} ·{" "}
                    {s.allowDownload ? "Download permitido" : "Somente visualização"}
                  </div>
                </div>
                <button className="btn btn-danger" onClick={() => void onRevokeShare(s.id)}>
                  <Trash2 size={14} /> Revogar
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
