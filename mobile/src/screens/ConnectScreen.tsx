import { useRef, useState } from "react";
import { systemTlsUrl } from "../../../server/src/pairing/route-policy";
import { FototecaMobileClient } from "../api/client";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import {
  parsePairingUri,
  pollPairingUntilResolved,
  startPairingClaim,
  type PairingClaimProgress,
} from "../pairing/pairingV2";
import { saveCredentials, type StoredCredentials } from "../storage/secureStorage";

interface ConnectScreenProps {
  onConnected: (creds: StoredCredentials) => void;
  onEnterDemo: () => void;
}

export function ConnectScreen({ onConnected, onEnterDemo }: ConnectScreenProps) {
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [pendingClaim, setPendingClaim] = useState<PairingClaimProgress | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Collapsed "Avançado" manual fields
  const [manualUri, setManualUri] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [manualToken, setManualToken] = useState("");
  const pairingInProgress = useRef(false);

  const handlePairingUri = async (rawUri: string) => {
    if (pairingInProgress.current) return;
    pairingInProgress.current = true;
    setScanning(false);
    setErrorText(null);
    setStatusText("Validando QR Code do Pareamento v2...");
    try {
      const payload = parsePairingUri(rawUri);
      const deviceName = Platform.OS === "ios" ? "iPhone / iPad" : "Android";
      const { claim } = await startPairingClaim(payload, deviceName, Platform.OS);
      setPendingClaim(claim);
      setStatusText(`Confirme o código ${claim.formattedCode} no servidor "${payload.name}"`);

      const result = await pollPairingUntilResolved(payload, claim, async (res) => {
        await saveCredentials(res);
      });
      setPendingClaim(null);
      setStatusText(null);
      onConnected(result);
    } catch (err) {
      setPendingClaim(null);
      setStatusText(null);
      setErrorText(err instanceof Error ? err.message : "Falha no pareamento");
    } finally {
      pairingInProgress.current = false;
    }
  };

  const handleOpenScanner = async () => {
    setErrorText(null);
    if (!permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) {
        setErrorText("Permissão de câmera necessária para ler o QR Code.");
        return;
      }
    }
    setScanning(true);
  };

  const handleManualConnect = async () => {
    setErrorText(null);
    if (manualUri.trim().startsWith("fototeca://pair")) {
      await handlePairingUri(manualUri.trim());
      return;
    }
    try {
      const cleanUrl = systemTlsUrl(manualUrl.trim());
      const cleanToken = manualToken.trim();
      if (!cleanToken) throw new Error("Informe o token do dispositivo.");
      const creds: StoredCredentials = {
        serverUrl: cleanUrl,
        serverUrls: [cleanUrl],
        serverName: cleanUrl,
        token: cleanToken,
        deviceId: "",
        role: "friend",
        displayName: "",
      };
      const identity = await new FototecaMobileClient(creds).verifyConnection();
      const connected = {
        ...creds,
        serverName: identity.name,
        displayName: identity.user.displayName ?? identity.name,
        deviceId: identity.deviceId ?? "",
        role: identity.role,
      };
      await saveCredentials(connected);
      onConnected(connected);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "Falha na conexão");
    }
  };

  if (scanning) {
    return (
      <View style={styles.scannerContainer}>
        <CameraView
          style={StyleSheet.absoluteFill}
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={(event) => {
            if (event.data) {
              void handlePairingUri(event.data);
            }
          }}
        />
        <View style={styles.scannerOverlay}>
          <Text style={styles.scannerTitle}>Aponte para o QR Code do Fototeca</Text>
          <Pressable style={styles.secondaryBtn} onPress={() => setScanning(false)}>
            <Text style={styles.secondaryBtnText}>Cancelar</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.card}>
        <Text style={styles.brand}>Fototeca</Text>
        <Text style={styles.subtitle}>
          Suas fotos privadas no Homelab pela Tailscale — streaming leve no aparelho, originais intactos em casa.
        </Text>

        {pendingClaim ? (
          <View style={styles.codeBox}>
            <Text style={styles.codeLabel}>Código de confirmação (Pareamento v2)</Text>
            <Text style={styles.codeValue}>{pendingClaim.formattedCode}</Text>
            <ActivityIndicator color="#f59e0b" style={{ marginVertical: 10 }} />
            <Text style={styles.mutedText}>{statusText}</Text>
          </View>
        ) : (
          <>
            <Pressable style={styles.primaryBtn} onPress={() => void handleOpenScanner()}>
              <Text style={styles.primaryBtnText}>Parear com QR Code</Text>
            </Pressable>

            <Pressable style={styles.secondaryBtn} onPress={onEnterDemo}>
              <Text style={styles.secondaryBtnText}>Modo Demonstração (Sem Servidor)</Text>
            </Pressable>
          </>
        )}

        {errorText && <Text style={styles.errorText}>{errorText}</Text>}

        {/* Collapsed by default per Suite UX rules */}
        <Pressable style={styles.advancedToggle} onPress={() => setShowAdvanced((s) => !s)}>
          <Text style={styles.advancedToggleText}>
            {showAdvanced ? "▾ Avançado" : "▸ Avançado (URI, URL manual e token)"}
          </Text>
        </Pressable>

        {showAdvanced && (
          <View style={styles.advancedBox}>
            <Text style={styles.fieldLabel}>URI de Pareamento v2 (fototeca://pair?...)</Text>
            <TextInput
              style={styles.input}
              placeholder="fototeca://pair?v=2&name=...&pair=...&url=https://..."
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              value={manualUri}
              onChangeText={setManualUri}
            />

            <Text style={styles.fieldLabel}>Ou URL HTTPS manual (Tailscale / LAN)</Text>
            <TextInput
              style={styles.input}
              placeholder="https://fototeca.example.com:8480"
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              value={manualUrl}
              onChangeText={setManualUrl}
            />

            <Text style={styles.fieldLabel}>Token do dispositivo (64 hex)</Text>
            <TextInput
              style={styles.input}
              placeholder="Token Bearer"
              placeholderTextColor="#64748b"
              secureTextEntry
              autoCapitalize="none"
              value={manualToken}
              onChangeText={setManualToken}
            />



            <Pressable style={styles.primaryBtn} onPress={() => void handleManualConnect()}>
              <Text style={styles.primaryBtnText}>Conectar manualmente</Text>
            </Pressable>
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flexGrow: 1,
    justifyContent: "center",
    padding: 20,
    backgroundColor: "#0c0e12",
  },
  card: {
    backgroundColor: "#141820",
    borderRadius: 18,
    padding: 22,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.09)",
    gap: 12,
  },
  brand: {
    fontSize: 28,
    fontWeight: "700",
    color: "#f8fafc",
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
    color: "#98a1b2",
    marginBottom: 8,
  },
  primaryBtn: {
    backgroundColor: "#f59e0b",
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: "center",
  },
  primaryBtnText: {
    color: "#0c0e12",
    fontWeight: "700",
    fontSize: 15,
  },
  secondaryBtn: {
    backgroundColor: "#1c222d",
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
  },
  secondaryBtnText: {
    color: "#f8fafc",
    fontWeight: "600",
    fontSize: 14,
  },
  codeBox: {
    backgroundColor: "#0c0e12",
    borderRadius: 14,
    padding: 18,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#f59e0b",
  },
  codeLabel: { color: "#98a1b2", fontSize: 12 },
  codeValue: {
    color: "#f59e0b",
    fontSize: 34,
    fontWeight: "800",
    letterSpacing: 4,
    marginTop: 6,
  },
  mutedText: { color: "#98a1b2", fontSize: 13, textAlign: "center" },
  errorText: { color: "#f87171", fontSize: 13 },
  advancedToggle: { paddingVertical: 8 },
  advancedToggleText: { color: "#98a1b2", fontWeight: "600", fontSize: 13.5 },
  advancedBox: {
    gap: 8,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: "rgba(255,255,255,0.08)",
  },
  fieldLabel: { color: "#98a1b2", fontSize: 12, marginTop: 4 },
  input: {
    backgroundColor: "#0c0e12",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.12)",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: "#f8fafc",
    fontSize: 13.5,
  },
  scannerContainer: { flex: 1, backgroundColor: "#000" },
  scannerOverlay: {
    position: "absolute",
    bottom: 42,
    left: 20,
    right: 20,
    gap: 12,
    backgroundColor: "rgba(12,14,18,0.86)",
    padding: 16,
    borderRadius: 16,
  },
  scannerTitle: { color: "#fff", textAlign: "center", fontWeight: "600", fontSize: 15 },
});
