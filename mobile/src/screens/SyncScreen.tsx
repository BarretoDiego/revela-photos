import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import type { FototecaMobileClient } from "../api/client";
import {
  DEFAULT_SYNC_PREFS,
  loadSyncPreferences,
  saveSyncPreferences,
  type SyncPreferences,
} from "../storage/secureStorage";
import {
  executeFreeSpaceDeletion,
  runAutoSyncCycle,
  scanFreeSpaceCandidates,
  type FreeSpaceCandidate,
} from "../sync/syncEngine";

interface SyncScreenProps {
  client: FototecaMobileClient | null;
  demoMode: boolean;
  onSyncCompleted: () => void;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function SyncScreen({ client, demoMode, onSyncCompleted }: SyncScreenProps) {
  const [prefs, setPrefs] = useState<SyncPreferences>(DEFAULT_SYNC_PREFS);
  const [syncing, setSyncing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [checkingSpace, setCheckingSpace] = useState(false);
  const [candidates, setCandidates] = useState<FreeSpaceCandidate[]>([]);
  const [reclaimBytes, setReclaimBytes] = useState(0);

  useEffect(() => {
    void loadSyncPreferences().then(setPrefs);
  }, []);

  const updatePref = async <K extends keyof SyncPreferences>(key: K, value: SyncPreferences[K]) => {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    await saveSyncPreferences(next);
  };

  const handleSyncNow = async () => {
    if (demoMode) {
      setStatusMsg("Modo demonstração: 3/3 fotos já sincronizadas no Homelab (simulado).");
      return;
    }
    setSyncing(true);
    setStatusMsg("Iniciando verificação de hashes...");
    try {
      const res = await runAutoSyncCycle({
        ignorePolicy: true,
        onProgress: setStatusMsg,
      });
      if (res.skippedReason) {
        setStatusMsg(res.skippedReason);
      } else {
        setStatusMsg(
          `Concluído: ${res.uploaded} enviado(s), ${res.alreadyInHomelab} já salvo(s), ${res.failed} erro(s).`
        );
        onSyncCompleted();
      }
    } catch (err) {
      setStatusMsg(`Erro: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncing(false);
    }
  };

  const handleScanFreeSpace = async () => {
    if (demoMode || !client) {
      setReclaimBytes(14_346_090);
      setCandidates([
        { localAssetId: "demo-1", filename: "IMG_serra_amanhecer.jpg", sha256: "a".repeat(64), sizeBytes: 4_820_110 },
        { localAssetId: "demo-2", filename: "IMG_atlantico.heic", sha256: "b".repeat(64), sizeBytes: 3_410_980 },
        { localAssetId: "demo-3", filename: "IMG_alfama.jpg", sha256: "c".repeat(64), sizeBytes: 6_115_000 },
      ]);
      return;
    }
    setCheckingSpace(true);
    try {
      const res = await scanFreeSpaceCandidates(client);
      setCandidates(res.candidates);
      setReclaimBytes(res.totalReclaimableBytes);
    } catch (err) {
      Alert.alert("Erro ao verificar integridade", err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingSpace(false);
    }
  };

  const handleConfirmFreeSpace = () => {
    if (candidates.length === 0) return;
    Alert.alert(
      "Liberar espaço no aparelho",
      `Remover ${candidates.length} item(ns) (${formatMb(reclaimBytes)}) da fototeca do aparelho? Os originais ficam no Homelab. Se sua fototeca for sincronizada, o sistema pode remover os itens também dos outros aparelhos.`,
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Liberar espaço",
          style: "destructive",
          onPress: () => {
            if (demoMode) {
              setCandidates([]);
              setReclaimBytes(0);
              Alert.alert("Modo Demo", "Simulação concluída com segurança!");
              return;
            }
            if (!client) return;
            void executeFreeSpaceDeletion(client, candidates).then((deleted) => {
              if (!deleted) return;
              setCandidates([]);
              setReclaimBytes(0);
              Alert.alert("Espaço liberado", "Cópias locais removidas com segurança.");
            });
          },
        },
      ]
    );
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Sync & Espaço</Text>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Backup Automático → Homelab</Text>
        <Text style={styles.muted}>
          Originais são enviados com deduplicação SHA-256 e retomada automática em blocos.
        </Text>

        <View style={styles.row}>
          <Text style={styles.rowLabel}>Backup automático em segundo plano</Text>
          <Switch value={prefs.autoSyncEnabled} onValueChange={(v) => void updatePref("autoSyncEnabled", v)} />
        </View>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Somente em Wi-Fi</Text>
          <Switch value={prefs.wifiOnly} onValueChange={(v) => void updatePref("wifiOnly", v)} />
        </View>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Priorizar rota mesh</Text>
          <Switch value={prefs.tailscalePreferred} onValueChange={(v) => void updatePref("tailscalePreferred", v)} />
        </View>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Somente carregando a bateria</Text>
          <Switch value={prefs.whileChargingOnly} onValueChange={(v) => void updatePref("whileChargingOnly", v)} />
        </View>

        <Pressable style={styles.primaryBtn} disabled={syncing} onPress={() => void handleSyncNow()}>
          <Text style={styles.primaryBtnText}>{syncing ? "Sincronizando..." : "Sincronizar agora"}</Text>
        </Pressable>

        {statusMsg && <Text style={styles.statusText}>{statusMsg}</Text>}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Liberar espaço no aparelho</Text>
        <Text style={styles.muted}>
          Só remove fotos/vídeos locais cuja integridade SHA-256 foi verificada no disco do seu Homelab.
        </Text>

        <Pressable style={styles.secondaryBtn} disabled={checkingSpace} onPress={() => void handleScanFreeSpace()}>
          <Text style={styles.secondaryBtnText}>
            {checkingSpace ? "Verificando SHA-256 no Homelab..." : "Verificar itens prontos para liberar"}
          </Text>
        </Pressable>

        {candidates.length > 0 && (
          <View style={styles.reclaimBox}>
            <Text style={styles.reclaimTitle}>
              {candidates.length} item(ns) verificado(s) · {formatMb(reclaimBytes)} recuperáveis
            </Text>
            <Pressable style={styles.dangerBtn} onPress={handleConfirmFreeSpace}>
              <Text style={styles.dangerBtnText}>Liberar {formatMb(reclaimBytes)} agora</Text>
            </Pressable>
          </View>
        )}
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
    gap: 12,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  cardTitle: { color: "#f8fafc", fontSize: 16, fontWeight: "700" },
  muted: { color: "#98a1b2", fontSize: 13, lineHeight: 18 },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 4 },
  rowLabel: { color: "#f8fafc", fontSize: 14, flex: 1, paddingRight: 10 },
  primaryBtn: { backgroundColor: "#f59e0b", paddingVertical: 13, borderRadius: 12, alignItems: "center" },
  primaryBtnText: { color: "#0c0e12", fontWeight: "700", fontSize: 14.5 },
  secondaryBtn: {
    backgroundColor: "#1c222d",
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
  },
  secondaryBtnText: { color: "#f8fafc", fontWeight: "600", fontSize: 14 },
  statusText: { color: "#34d399", fontSize: 12.5 },
  reclaimBox: {
    backgroundColor: "#0c0e12",
    padding: 12,
    borderRadius: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: "rgba(245,158,11,0.35)",
  },
  reclaimTitle: { color: "#f8fafc", fontWeight: "600", fontSize: 14 },
  dangerBtn: { backgroundColor: "rgba(248,113,113,0.18)", paddingVertical: 11, borderRadius: 10, alignItems: "center" },
  dangerBtnText: { color: "#f87171", fontWeight: "700" },
});
