import { useEffect, useState } from "react";
import { Check, QrCode, RefreshCw, ShieldAlert, Smartphone, Trash2, X } from "lucide-react";
import type { PairedDevice, PendingPairClaim, UserRole } from "../types";

interface PairingPanelProps {
  demoMode: boolean;
  devices: PairedDevice[];
  pending: PendingPairClaim[];
  onCreateSession: () => Promise<{ uri: string; qrDataUrl: string; expiresAt: string; urls: string[] }>;
  onApprove: (requestId: string, role: UserRole, friendName?: string) => Promise<void>;
  onDeny: (requestId: string) => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

export function PairingPanel({
  demoMode,
  devices,
  pending,
  onCreateSession,
  onApprove,
  onDeny,
  onRevokeDevice,
  onRefresh,
}: PairingPanelProps) {
  const [session, setSession] = useState<{ uri: string; qrDataUrl: string; expiresAt: string; urls: string[] } | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [friendNames, setFriendNames] = useState<Record<string, string>>({});

  useEffect(() => {
    if (demoMode) return;
    const id = setInterval(() => {
      void onRefresh();
    }, 2500);
    return () => clearInterval(id);
  }, [demoMode, onRefresh]);

  const handleGenerateQr = async () => {
    setLoading(true);
    try {
      const s = await onCreateSession();
      setSession(s);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div className="grid-2">
        <div className="card">
          <h2 style={{ margin: 0, fontSize: 18, display: "flex", alignItems: "center", gap: 8 }}>
            <QrCode size={20} color="var(--accent)" />
            Pareamento v2 (Padrão Dita)
          </h2>
          <p style={{ fontSize: 13, color: "var(--fg-muted)", marginTop: 6 }}>
            Gere um QR Code efêmero (10 min, uso único, sem segredos mestres). Escaneie no app Fototeca Mobile e
            confirme o código HMAC-SHA256 de 6 dígitos abaixo.
          </p>

          <button className="btn btn-primary" onClick={() => void handleGenerateQr()} disabled={loading}>
            <RefreshCw size={15} /> {session ? "Gerar novo QR Code" : "Gerar QR Code de Pareamento"}
          </button>

          {session && (
            <div style={{ marginTop: 16, display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
              <div style={{ padding: 14, background: "#ffffff", borderRadius: 14 }}>
                <img src={session.qrDataUrl} alt="QR Code Pareamento v2" style={{ width: 220, height: 220, display: "block" }} />
              </div>
              <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>
                Expira em {new Date(session.expiresAt).toLocaleTimeString("pt-BR")}
              </div>
              <details className="advanced-box" style={{ width: "100%" }}>
                <summary>Avançado — URI de pareamento</summary>
                <code style={{ display: "block", marginTop: 8, fontSize: 11, wordBreak: "break-all" }}>
                  {session.uri}
                </code>
              </details>
            </div>
          )}
        </div>

        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>Pedidos Aguardando Aprovação</h3>
            <button className="btn" onClick={() => void onRefresh()}>
              <RefreshCw size={14} /> Atualizar
            </button>
          </div>

          {pending.length === 0 ? (
            <div style={{ padding: "28px 0", textAlign: "center", color: "var(--fg-muted)", fontSize: 13.5 }}>
              Nenhum aparelho solicitando pareamento no momento.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 14 }}>
              {pending.map((claim) => (
                <div
                  key={claim.requestId}
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: "var(--bg)",
                    border: "1px solid var(--accent)",
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: 14 }}>
                    “{claim.device}” quer conectar ({claim.platform})
                  </div>
                  <div className="pair-code" style={{ margin: "8px 0" }}>
                    {claim.formattedCode}
                  </div>
                  <div className="field" style={{ marginBottom: 10 }}>
                    <label>Nome (opcional, se aprovar como Amigo)</label>
                    <input
                      className="input"
                      placeholder={claim.device}
                      value={friendNames[claim.requestId] ?? ""}
                      onChange={(e) => setFriendNames((m) => ({ ...m, [claim.requestId]: e.target.value }))}
                    />
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {/* Per Pairing v2 spec: Recusar has default focus */}
                    <button autoFocus className="btn btn-danger" onClick={() => void onDeny(claim.requestId)}>
                      <X size={15} /> Recusar
                    </button>
                    <button
                      className="btn btn-primary"
                      onClick={() => void onApprove(claim.requestId, "owner")}
                    >
                      <Check size={15} /> Aprovar como Dono
                    </button>
                    <button
                      className="btn"
                      onClick={() => void onApprove(claim.requestId, "friend", friendNames[claim.requestId])}
                    >
                      <Check size={15} /> Aprovar como Amigo
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Smartphone size={18} /> Dispositivos Pareados (Tokens SHA-256 individuais)
        </h3>
        {devices.length === 0 ? (
          <p style={{ fontSize: 13, color: "var(--fg-muted)" }}>Nenhum dispositivo pareado ainda.</p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {devices.map((dev) => (
              <div
                key={dev.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "10px 14px",
                  borderRadius: 10,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  opacity: dev.revoked_at ? 0.55 : 1,
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>
                    {dev.name}{" "}
                    <span className={`badge ${dev.role === "owner" ? "ok" : "warn"}`}>
                      {dev.role === "owner" ? "Dono" : "Amigo"}
                    </span>
                    {dev.revoked_at && (
                      <span className="badge danger" style={{ marginLeft: 6 }}>
                        Revogado
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--fg-muted)", marginTop: 2 }}>
                    {dev.display_name} · {dev.platform} · Último acesso:{" "}
                    {dev.last_seen_at ? new Date(dev.last_seen_at).toLocaleString("pt-BR") : "—"}
                  </div>
                </div>
                {!dev.revoked_at && (
                  <button className="btn btn-danger" onClick={() => void onRevokeDevice(dev.id)}>
                    <Trash2 size={14} /> Revogar
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        <p style={{ fontSize: 12, color: "var(--fg-muted)", marginBottom: 0, marginTop: 12, display: "flex", gap: 6 }}>
          <ShieldAlert size={14} />
          Tokens são salvos no servidor somente como hash SHA-256 em <code>devices.json</code> (permissão 0600).
        </p>
      </div>
    </div>
  );
}
