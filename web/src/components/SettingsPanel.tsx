import { useState } from "react";
import { Info, Moon, Shield, Sun, Terminal } from "lucide-react";
import type { ConnectionSettings } from "../api/client";
import type { ServerIdentity } from "../types";

interface SettingsPanelProps {
  theme: "light" | "dark" | "system";
  onChangeTheme: (next: "light" | "dark" | "system") => void;
  connection: ConnectionSettings;
  onUpdateConnection: (next: ConnectionSettings) => void;
  identity: ServerIdentity | null;
}

export function SettingsPanel({
  theme,
  onChangeTheme,
  connection,
  onUpdateConnection,
  identity,
}: SettingsPanelProps) {
  const [baseUrl, setBaseUrl] = useState(connection.baseUrl);
  const [token, setToken] = useState(connection.token);
  const [savedNotice, setSavedNotice] = useState(false);

  const handleSaveAdvanced = () => {
    onUpdateConnection({
      baseUrl: baseUrl.trim().replace(/\/+$/, ""),
      token: token.trim(),
      demoMode: false,
    });
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 2500);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18, maxWidth: 820 }}>
      <div className="card">
        <h2 style={{ margin: 0, fontSize: 18 }}>Configurações</h2>
        <p style={{ fontSize: 13, color: "var(--fg-muted)", marginTop: 6 }}>
          Preferências simples em primeiro plano. Opções técnicas ficam recolhidas em <strong>Avançado</strong>.
        </p>

        <div className="field" style={{ marginTop: 14 }}>
          <label>Aparência</label>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              className={`btn ${theme === "system" ? "btn-primary" : ""}`}
              onClick={() => onChangeTheme("system")}
            >
              Sistema
            </button>
            <button
              className={`btn ${theme === "light" ? "btn-primary" : ""}`}
              onClick={() => onChangeTheme("light")}
            >
              <Sun size={15} /> Claro
            </button>
            <button
              className={`btn ${theme === "dark" ? "btn-primary" : ""}`}
              onClick={() => onChangeTheme("dark")}
            >
              <Moon size={15} /> Escuro
            </button>
          </div>
        </div>

        <div className="field" style={{ marginTop: 16 }}>
          <label>Modo Demonstração (App Store / Google Play Review)</label>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <span style={{ fontSize: 13, color: "var(--fg-muted)" }}>
              Usa galeria de amostra offline sem precisar conectar a um servidor Homelab.
            </span>
            <button
              className={`btn ${connection.demoMode ? "btn-primary" : ""}`}
              onClick={() => onUpdateConnection({ ...connection, demoMode: !connection.demoMode })}
            >
              {connection.demoMode ? "Ativo — Desativar" : "Ativar Modo Demo"}
            </button>
          </div>
        </div>

        {identity && !connection.demoMode && (
          <div
            style={{
              marginTop: 14,
              padding: 12,
              borderRadius: 10,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              fontSize: 13,
            }}
          >
            <div>
              <strong>Servidor conectado:</strong> {identity.name} (v{identity.version})
            </div>
            <div style={{ color: "var(--fg-muted)", marginTop: 4 }}>
              Conta: {identity.user.displayName} ({identity.role === "owner" ? "Dono" : "Amigo"})
              {identity.viaLoopbackAdmin ? " · Acesso local 127.0.0.1" : ""}
            </div>
          </div>
        )}

        {/* Collapsed by default per Suite UX rules */}
        <details className="advanced-box">
          <summary>
            <Terminal size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
            Avançado (URL manual, token e diagnóstico de rota)
          </summary>

          <div style={{ marginTop: 14 }}>
            <div className="field">
              <label>URL do Servidor Fototeca (vazio = mesma origem)</label>
              <input
                className="input"
                placeholder="https://fototeca.example.com:8480"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Token Bearer manual do aparelho</label>
              <input
                className="input"
                type="password"
                placeholder="Cole o token de 64 hex se não usar Pareamento v2"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button className="btn btn-primary" onClick={handleSaveAdvanced}>
                Aplicar conexão manual
              </button>
              {savedNotice && <span style={{ fontSize: 12.5, color: "var(--ok)" }}>Salvo!</span>}
            </div>

            <div style={{ marginTop: 14, fontSize: 12, color: "var(--fg-muted)" }}>
              Descoberta da suite: <code>/.well-known/suite-service.json</code> · Saúde: <code>/healthz</code> · Porta
              Tailscale padrão: <code>8480</code> (local <code>127.0.0.1:4880</code>).
            </div>
          </div>
        </details>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Info size={17} color="var(--accent)" /> Sobre & Licenças
        </h3>
        <p style={{ fontSize: 13.5, lineHeight: 1.55, marginTop: 6 }}>
          <strong>Fototeca</strong> faz parte da <strong>Barreto Personal Suite</strong>, criada por{" "}
          <strong>Diego Barreto</strong> (
          <a href="https://github.com/BarretoDiego" target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
            github.com/BarretoDiego
          </a>
          ) e licenciada sob <strong>GNU AGPL-3.0-or-later</strong>.
        </p>
        <p style={{ fontSize: 12.5, color: "var(--fg-muted)", marginBottom: 0, display: "flex", gap: 8 }}>
          <Shield size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          Software 100% gratuito, sem anúncios e sem telemetria. Seus arquivos originais permanecem exclusivamente sob
          seu controle no seu Homelab. Veja <code>LICENSE</code>, <code>PRIVACY_POLICY.md</code> e{" "}
          <code>THIRD-PARTY-NOTICES.md</code> no repositório.
        </p>
      </div>
    </div>
  );
}
