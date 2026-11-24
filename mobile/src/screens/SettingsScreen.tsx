import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { StoredCredentials } from "../storage/secureStorage";

interface SettingsScreenProps {
  credentials: StoredCredentials | null;
  demoMode: boolean;
  onDisconnect: () => void;
}

export function SettingsScreen({ credentials, demoMode, onDisconnect }: SettingsScreenProps) {
  const [showAdvanced, setShowAdvanced] = useState(false);

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Ajustes</Text>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Conexão Atual</Text>
        {demoMode ? (
          <Text style={styles.muted}>Modo Demonstração offline ativo (galeria de avaliação).</Text>
        ) : credentials ? (
          <>
            <Text style={styles.value}>{credentials.serverName}</Text>
            <Text style={styles.muted}>
              Perfil: {credentials.displayName} ({credentials.role === "owner" ? "Dono" : "Amigo"})
            </Text>
          </>
        ) : null}

        <Pressable style={styles.advancedToggle} onPress={() => setShowAdvanced((s) => !s)}>
          <Text style={styles.advancedToggleText}>
            {showAdvanced ? "▾ Avançado" : "▸ Avançado (URL, rota e dispositivo)"}
          </Text>
        </Pressable>

        {showAdvanced && credentials && (
          <View style={styles.advancedBox}>
            <Text style={styles.mono}>URL: {credentials.serverUrl}</Text>
            <Text style={styles.mono}>Device ID: {credentials.deviceId}</Text>
            <Text style={styles.mono}>Bundle: dev.barreto.fototeca</Text>
            <Text style={styles.mono}>TLS Pin (LAN): {credentials.lanTlsFp ?? "Sistema (Tailscale)"}</Text>
          </View>
        )}

        <Pressable style={styles.dangerBtn} onPress={onDisconnect}>
          <Text style={styles.dangerBtnText}>
            {demoMode ? "Sair do Modo Demonstração" : "Desconectar deste servidor"}
          </Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Sobre & Licenças</Text>
        <Text style={styles.muted}>
          Fototeca faz parte da Barreto Personal Suite, criada por Diego Barreto (github.com/BarretoDiego), licenciada
          sob GNU AGPL-3.0-or-later.
        </Text>
        <Text style={styles.muted}>
          Sem telemetria, sem anúncios e sem servidores centrais. Tokens salvos exclusivamente no Keychain / Android
          Keystore via expo-secure-store.
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, gap: 16, backgroundColor: "#0c0e12", flexGrow: 1 },
  title: { color: "#f8fafc", fontSize: 22, fontWeight: "700" },
  card: {
    backgroundColor: "#141820",
    borderRadius: 16,
    padding: 16,
    gap: 10,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  cardTitle: { color: "#f8fafc", fontSize: 16, fontWeight: "700" },
  value: { color: "#f8fafc", fontSize: 15, fontWeight: "600" },
  muted: { color: "#98a1b2", fontSize: 13, lineHeight: 19 },
  advancedToggle: { paddingVertical: 6 },
  advancedToggleText: { color: "#98a1b2", fontWeight: "600", fontSize: 13 },
  advancedBox: {
    backgroundColor: "#0c0e12",
    padding: 10,
    borderRadius: 10,
    gap: 4,
  },
  mono: { color: "#cbd5e1", fontSize: 12 },
  dangerBtn: {
    marginTop: 6,
    backgroundColor: "rgba(248,113,113,0.16)",
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: "center",
  },
  dangerBtnText: { color: "#f87171", fontWeight: "700", fontSize: 14 },
});
