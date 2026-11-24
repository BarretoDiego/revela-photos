import { useState } from "react";
import {
  Alert,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Image } from "expo-image";
import { useVideoPlayer, VideoView } from "expo-video";
import * as FileSystem from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library/legacy";
import type { MobileAsset } from "../api/client";

interface GalleryScreenProps {
  assets: MobileAsset[];
  resolveUrl: (url: string | null) => string;
  authHeaders?: Record<string, string>;
  demoMode: boolean;
  onRefresh: () => void;
  onLoadMore?: () => void;
  title?: string;
  onCloseAlbum?: () => void;
}

export function GalleryScreen({
  assets,
  resolveUrl,
  authHeaders,
  demoMode,
  onRefresh,
  onLoadMore,
  title = "Fotos",
  onCloseAlbum,
}: GalleryScreenProps) {
  const [selected, setSelected] = useState<MobileAsset | null>(null);
  const [downloading, setDownloading] = useState(false);

  const handleDownloadOriginal = async (asset: MobileAsset) => {
    if (demoMode) {
      Alert.alert("Modo Demonstração", "No servidor real, este botão baixa o arquivo original intocado do Homelab.");
      return;
    }
    const url = resolveUrl(asset.urls.original);
    if (!url) return;
    setDownloading(true);
    const dest = `${FileSystem.cacheDirectory}${asset.id}_${asset.filename.replace(/[^\w.-]/g, "_")}`;
    try {
      const perm = await MediaLibrary.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permissão necessária", "Conceda acesso à galeria para salvar o original.");
        return;
      }
      const res = await FileSystem.downloadAsync(url, dest, { headers: authHeaders });
      if (res.status !== 200) throw new Error(`Falha ao baixar original (HTTP ${res.status})`);
      await MediaLibrary.saveToLibraryAsync(res.uri);
      Alert.alert("Original salvo", `${asset.filename} foi salvo em resolução original na galeria.`);
    } catch (err) {
      Alert.alert("Erro ao baixar original", err instanceof Error ? err.message : String(err));
    } finally {
      await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => undefined);
      setDownloading(false);
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.subtitle}>
            {assets.length} itens · Streaming leve (WebP 320px / HD 1600px)
          </Text>
        </View>
        <Pressable style={styles.refreshBtn} onPress={onRefresh}>
          <Text style={styles.refreshText}>Atualizar</Text>
        </Pressable>
      </View>

      {onCloseAlbum && <Pressable style={styles.refreshBtn} onPress={onCloseAlbum}>
        <Text style={styles.refreshText}>Voltar aos álbuns</Text>
      </Pressable>}
      <FlatList
        data={assets}
        keyExtractor={(item) => item.id}
        numColumns={3}
        ListFooterComponent={onLoadMore ? (
          <Pressable style={styles.refreshBtn} onPress={onLoadMore}>
            <Text style={styles.refreshText}>Carregar mais</Text>
          </Pressable>
        ) : undefined}
        contentContainerStyle={{ padding: 6, gap: 4 }}
        columnWrapperStyle={{ gap: 4 }}
        ListEmptyComponent={
          <Text style={styles.empty}>Nenhuma foto encontrada. Ative o backup na aba Sync.</Text>
        }
        renderItem={({ item }) => (
          <Pressable style={styles.tile} onPress={() => setSelected(item)}>
            <Image
              source={item.urls.thumb ? { uri: resolveUrl(item.urls.thumb), headers: demoMode ? undefined : authHeaders } : undefined}
              style={styles.tileImg}
              contentFit="cover"
              transition={150}
            />
            <View style={styles.syncDotWrap}>
              <View
                style={[
                  styles.syncDot,
                  { backgroundColor: item.syncState === "backed_up_gphotos" ? "#34d399" : "#f59e0b" },
                ]}
              />
            </View>
          </Pressable>
        )}
      />

      <Modal visible={Boolean(selected)} animationType="fade" onRequestClose={() => setSelected(null)}>
        {selected && (
          <View style={styles.modalRoot}>
            <View style={styles.modalBar}>
              <Pressable onPress={() => setSelected(null)}>
                <Text style={styles.modalBtnText}>Fechar</Text>
              </Pressable>
              <Text style={styles.modalTitle} numberOfLines={1}>
                {selected.filename}
              </Text>
              <Pressable
                disabled={downloading}
                onPress={() => void handleDownloadOriginal(selected)}
              >
                <Text style={[styles.modalBtnText, { color: "#f59e0b" }]}>
                  {downloading ? "Baixando..." : "Original"}
                </Text>
              </Pressable>
            </View>

            {selected.urls.stream ? (
              <StreamingVideo key={selected.id} asset={selected} resolveUrl={resolveUrl} authHeaders={authHeaders} />
            ) : selected.urls.preview ? (
              <Image
                source={{ uri: resolveUrl(selected.urls.preview), headers: demoMode ? undefined : authHeaders }}
                style={styles.modalImage}
                contentFit="contain"
              />
            ) : <Text style={styles.empty}>Prévia indisponível.</Text>}

            <View style={styles.modalFooter}>
              <Text style={styles.modalMeta}>
                {new Date(selected.takenAt).toLocaleString("pt-BR")}
                {selected.location?.placeName ? ` · ${selected.location.placeName}` : ""}
              </Text>
              <Text style={styles.modalMeta}>
                {selected.syncState === "backed_up_gphotos"
                  ? "Original no Homelab + Redundância Google Photos"
                  : "Original confirmado no Homelab (SHA-256)"}
              </Text>
            </View>
          </View>
        )}
      </Modal>
    </View>
  );
}

function StreamingVideo({ asset, resolveUrl, authHeaders }: {
  asset: MobileAsset;
  resolveUrl: GalleryScreenProps["resolveUrl"];
  authHeaders?: GalleryScreenProps["authHeaders"];
}) {
  const player = useVideoPlayer({
    uri: resolveUrl(asset.urls.hls ?? asset.urls.stream),
    headers: authHeaders,
    contentType: asset.urls.hls ? "hls" : "progressive",
  });
  return <VideoView player={player} style={styles.modalImage} nativeControls contentFit="contain" />;
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0c0e12" },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.08)",
  },
  title: { color: "#f8fafc", fontSize: 22, fontWeight: "700" },
  subtitle: { color: "#98a1b2", fontSize: 12, marginTop: 2 },
  refreshBtn: {
    backgroundColor: "#1c222d",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
  },
  refreshText: { color: "#f8fafc", fontSize: 13, fontWeight: "600" },
  tile: { flex: 1 / 3, aspectRatio: 1, borderRadius: 6, overflow: "hidden", backgroundColor: "#1c222d" },
  tileImg: { width: "100%", height: "100%" },
  syncDotWrap: { position: "absolute", top: 6, right: 6 },
  syncDot: { width: 8, height: 8, borderRadius: 4, borderWidth: 1, borderColor: "#0c0e12" },
  empty: { color: "#98a1b2", textAlign: "center", marginTop: 48, paddingHorizontal: 24 },
  modalRoot: { flex: 1, backgroundColor: "#05070a", paddingTop: 48 },
  modalBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  modalTitle: { color: "#f8fafc", fontWeight: "600", flex: 1, textAlign: "center", marginHorizontal: 10 },
  modalBtnText: { color: "#f8fafc", fontWeight: "600", fontSize: 15 },
  modalImage: { flex: 1, width: "100%" },
  modalFooter: { padding: 16, gap: 4, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.08)" },
  modalMeta: { color: "#98a1b2", fontSize: 12.5 },
});
