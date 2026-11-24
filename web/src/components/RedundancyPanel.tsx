import { useState } from "react";
import { AlertTriangle, CheckCircle2, CloudUpload, Play, RefreshCw, ShieldCheck } from "lucide-react";
import type { RedundancyAdapterKind, RedundancyStatus } from "../types";

interface RedundancyPanelProps {
  status: RedundancyStatus | null;
  demoMode: boolean;
  onSaveConfig: (patch: {
    enabled?: boolean;
    adapter?: RedundancyAdapterKind;
    dryRun?: boolean;
    rcloneRemote?: string;
    rcloneDestPath?: string;
    oauthClientId?: string;
    rateLimitPerMin?: number;
  }) => Promise<void>;
  onRunNow: () => Promise<void>;
  onRetryFailed: () => Promise<void>;
}

export function RedundancyPanel({
  status,
  demoMode,
  onSaveConfig,
  onRunNow,
  onRetryFailed,
}: RedundancyPanelProps) {
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(status ? status.config.enabled === 1 : false);
  const [adapter, setAdapter] = useState<RedundancyAdapterKind>(status?.config.adapter ?? "dry_run");
  const [dryRun, setDryRun] = useState(status ? status.config.dry_run === 1 : true);
  const [rcloneRemote, setRcloneRemote] = useState(status?.config.rclone_remote ?? "gphotos:album");
  const [rcloneDestPath, setRcloneDestPath] = useState(status?.config.rclone_dest_path ?? "Fototeca");
  const [oauthClientId, setOauthClientId] = useState(status?.config.oauth_client_id ?? "");
  const [rateLimit, setRateLimit] = useState(status?.config.rate_limit_per_min ?? 20);
  const [feedback, setFeedback] = useState<string | null>(null);

  if (!status) {
    return <div className="card">Carregando status da redundância Google Photos...</div>;
  }

  const pct =
    status.counts.total > 0 ? Math.round((status.counts.backedUpGphotos / status.counts.total) * 100) : 100;

  const handleSave = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await onSaveConfig({
        enabled,
        adapter,
        dryRun,
        rcloneRemote,
        rcloneDestPath,
        oauthClientId,
        rateLimitPerMin: rateLimit,
      });
      setFeedback("Configuração de redundância salva.");
    } catch (err) {
      setFeedback(`Erro: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRun = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await onRunNow();
      setFeedback("Ciclo de redundância executado.");
    } catch (err) {
      setFeedback(`Erro: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 19, display: "flex", alignItems: "center", gap: 8 }}>
              <CloudUpload size={20} color="var(--accent)" />
              Redundância Homelab → Google Photos
            </h2>
            <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--fg-muted)" }}>
              Fluxo <code>local_only</code> → <code>synced_homelab</code> (fonte da verdade) →{" "}
              <code>backed_up_gphotos</code> (backup secundário). Mesmo sem credenciais Google configuradas, o uso local
              nunca é bloqueado.
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" disabled={busy} onClick={() => void onRetryFailed()}>
              <RefreshCw size={15} /> Reprocessar falhas
            </button>
            <button className="btn btn-primary" disabled={busy} onClick={() => void handleRun()}>
              <Play size={15} /> Executar ciclo agora
            </button>
          </div>
        </div>

        {!status.readiness.ready && (
          <div
            style={{
              marginTop: 14,
              padding: "10px 14px",
              borderRadius: 10,
              background: "var(--warn-soft)",
              color: "var(--warn)",
              display: "flex",
              alignItems: "center",
              gap: 10,
              fontSize: 13,
            }}
          >
            <AlertTriangle size={17} />
            <span>
              <strong>Credenciais pendentes:</strong> {status.readiness.reason} O modo <code>dry-run</code> continua
              disponível para testes e sua biblioteca local funciona normalmente.
            </span>
          </div>
        )}

        <div className="grid-3" style={{ marginTop: 18 }}>
          <div style={{ padding: 14, borderRadius: 12, background: "var(--bg)", border: "1px solid var(--border)" }}>
            <div className="stat-label">Confirmados no Homelab</div>
            <div className="stat-value">{status.counts.syncedHomelab + status.counts.backedUpGphotos}</div>
            <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>Originais verificados por SHA-256</div>
          </div>

          <div style={{ padding: 14, borderRadius: 12, background: "var(--bg)", border: "1px solid var(--border)" }}>
            <div className="stat-label">Redundância Google Photos</div>
            <div className="stat-value" style={{ color: "var(--ok)" }}>
              {status.counts.backedUpGphotos} <span style={{ fontSize: 15 }}>({pct}%)</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>
              {status.counts.syncedHomelab} aguardando envio
            </div>
          </div>

          <div style={{ padding: 14, borderRadius: 12, background: "var(--bg)", border: "1px solid var(--border)" }}>
            <div className="stat-label">Fila de Retry / Falhas</div>
            <div className="stat-value" style={{ color: status.counts.failedPendingRetry > 0 ? "var(--warn)" : undefined }}>
              {status.counts.failedPendingRetry + status.counts.failedExhausted}
            </div>
            <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>Backoff exponencial automático</div>
          </div>
        </div>

        <div style={{ marginTop: 14, height: 8, borderRadius: 999, background: "var(--bg-subtle)", overflow: "hidden" }}>
          <div style={{ width: `${pct}%`, height: "100%", background: "var(--ok)", transition: "width 0.3s ease" }} />
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h3 style={{ marginTop: 0, fontSize: 16 }}>Configuração do Worker</h3>
          {demoMode && (
            <p style={{ fontSize: 12.5, color: "var(--accent)", marginTop: 0 }}>
              Modo demonstração: alterações são simuladas localmente no navegador.
            </p>
          )}

          <div className="field">
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              <span>Worker automático habilitado em segundo plano</span>
            </label>
          </div>

          <div className="field">
            <label>Adaptador de Redundância</label>
            <select
              className="select"
              value={adapter}
              onChange={(e) => setAdapter(e.target.value as RedundancyAdapterKind)}
            >
              <option value="dry_run">Dry-run (Simulação segura sem envio externo)</option>
              <option value="rclone">rclone (Remote Google Photos no Homelab)</option>
              <option value="gphotos_oauth">Google Photos Library API (OAuth2)</option>
            </select>
          </div>

          <div className="field">
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />
              <span>Modo Dry-run (valida fila e taxa sem enviar bytes externos)</span>
            </label>
          </div>

          {adapter === "rclone" && (
            <>
              <div className="field">
                <label>Remote rclone</label>
                <input className="input" value={rcloneRemote} onChange={(e) => setRcloneRemote(e.target.value)} />
              </div>
              <div className="field">
                <label>Pasta de destino no remote</label>
                <input className="input" value={rcloneDestPath} onChange={(e) => setRcloneDestPath(e.target.value)} />
              </div>
            </>
          )}

          {adapter === "gphotos_oauth" && (
            <div className="field">
              <label>OAuth Client ID (Secret e Refresh Token ficam apenas no .env do servidor)</label>
              <input
                className="input"
                placeholder="xxxxxx.apps.googleusercontent.com"
                value={oauthClientId}
                onChange={(e) => setOauthClientId(e.target.value)}
              />
            </div>
          )}

          <div className="field">
            <label>Limite de taxa (arquivos por minuto)</label>
            <input
              className="input"
              type="number"
              min={1}
              max={120}
              value={rateLimit}
              onChange={(e) => setRateLimit(Number(e.target.value) || 20)}
            />
          </div>

          <button className="btn btn-primary" disabled={busy} onClick={() => void handleSave()}>
            <ShieldCheck size={16} /> Salvar configuração
          </button>

          {feedback && <p style={{ marginTop: 10, fontSize: 13, color: "var(--fg-muted)" }}>{feedback}</p>}
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0, fontSize: 16 }}>Logs Recentes da Fila</h3>
          {status.recentLogs.length === 0 ? (
            <p style={{ fontSize: 13, color: "var(--fg-muted)" }}>Nenhum evento registrado ainda.</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 340, overflowY: "auto" }}>
              {status.recentLogs.map((log) => (
                <div
                  key={log.id}
                  style={{
                    padding: "9px 11px",
                    borderRadius: 10,
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
                    <span
                      className={`badge ${log.status === "error" ? "danger" : log.status === "skipped" ? "warn" : "ok"}`}
                    >
                      <CheckCircle2 size={11} /> {log.status} · {log.adapter}
                    </span>
                    <span style={{ fontSize: 11, color: "var(--fg-muted)" }}>
                      {new Date(log.created_at).toLocaleTimeString("pt-BR")}
                    </span>
                  </div>
                  <div>{log.message}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
