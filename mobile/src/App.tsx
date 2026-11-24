import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { FototecaMobileClient, type MobileAlbum, type MobileAsset } from "./api/client";
import { DEMO_MOBILE_ALBUMS, DEMO_MOBILE_ASSETS } from "./demo/demoData";
import {
  clearCredentials,
  loadCredentials,
  type StoredCredentials,
} from "./storage/secureStorage";
import { ConnectScreen } from "./screens/ConnectScreen";
import { GalleryScreen } from "./screens/GalleryScreen";
import { SyncScreen } from "./screens/SyncScreen";
import { AlbumsScreen } from "./screens/AlbumsScreen";
import { registerBackgroundSync } from "./sync/syncEngine";
import { SettingsScreen } from "./screens/SettingsScreen";

type MobileTab = "gallery" | "albums" | "sync" | "settings";

export function App() {
  const [loaded, setLoaded] = useState(false);
  const [credentials, setCredentials] = useState<StoredCredentials | null>(null);
  const [demoMode, setDemoMode] = useState(false);
  const [tab, setTab] = useState<MobileTab>("gallery");
  const [assets, setAssets] = useState<MobileAsset[]>([]);
  const [albums, setAlbums] = useState<MobileAlbum[]>([]);
  const [selectedAlbum, setSelectedAlbum] = useState<MobileAlbum | null>(null);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    void loadCredentials().then((creds) => {
      setCredentials(creds);
      setLoaded(true);
    });
  }, []);

  const client = useMemo(
    () => (credentials && !demoMode ? new FototecaMobileClient(credentials) : null),
    [credentials, demoMode]
  );

  const refreshLibrary = useCallback(async () => {
    if (demoMode) {
      const demoItems = selectedAlbum
        ? DEMO_MOBILE_ASSETS.slice(0, selectedAlbum.assetCount)
        : DEMO_MOBILE_ASSETS;
      setAssets(demoItems);
      setTotal(demoItems.length);
      setAlbums(DEMO_MOBILE_ALBUMS);
      return;
    }
    if (!client) return;
    try {
      const [assetsRes, albumsRes] = await Promise.all([client.listAssets(selectedAlbum?.id), client.listAlbums()]);
      setAssets(assetsRes.assets);
      setTotal(assetsRes.total);
      setAlbums(albumsRes.albums);
    } catch {
      // keep existing items on transient offline error
    }
  }, [client, demoMode, selectedAlbum]);

  useEffect(() => {
    if (demoMode || client) {
      void refreshLibrary();
    }
  }, [client, demoMode, refreshLibrary]);

  useEffect(() => {
    if (client) void registerBackgroundSync().catch((error) => console.warn("Fototeca background sync", error));
  }, [client]);

  const loadMore = async () => {
    if (!client || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await client.listAssets(selectedAlbum?.id, assets.length);
      setAssets((current) => [...new Map([...current, ...next.assets].map((asset) => [asset.id, asset])).values()]);
      setTotal(next.total);
    } catch {
      Alert.alert("Erro", "Não foi possível carregar mais fotos.");
    } finally {
      setLoadingMore(false);
    }
  };

  const handleDisconnect = async () => {
    await clearCredentials();
    setCredentials(null);
    setDemoMode(false);
    setAssets([]);
    setAlbums([]);
    setSelectedAlbum(null);
  };

  if (!loaded) {
    return (
      <SafeAreaProvider>
        <SafeAreaView style={styles.root} />
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <SafeAreaView style={styles.root}>
        {!credentials && !demoMode ? (
          <ConnectScreen
            onConnected={(creds) => {
              setDemoMode(false);
              setCredentials(creds);
            }}
            onEnterDemo={() => setDemoMode(true)}
          />
        ) : (
          <View style={{ flex: 1 }}>
            <View style={{ flex: 1 }}>
              {(tab === "gallery" || (tab === "albums" && selectedAlbum)) && (
                <GalleryScreen
                  assets={assets}
                  title={selectedAlbum?.title}
                  onCloseAlbum={selectedAlbum ? () => {
                    setAssets([]);
                    setSelectedAlbum(null);
                  } : undefined}
                  onLoadMore={assets.length < total && !loadingMore ? () => void loadMore() : undefined}
                  resolveUrl={(u) => (client ? client.mediaUrl(u) : u ?? "")}
                  authHeaders={client?.authHeaders}
                  demoMode={demoMode}
                  onRefresh={() => void refreshLibrary()}
                />
              )}
              {tab === "albums" && !selectedAlbum && (
                <AlbumsScreen albums={albums} client={client} demoMode={demoMode} onOpenAlbum={(album) => {
                  setAssets([]);
                  setSelectedAlbum(album);
                }} />
              )}
              {tab === "sync" && (
                <SyncScreen
                  client={client}
                  demoMode={demoMode}
                  onSyncCompleted={() => void refreshLibrary()}
                />
              )}
              {tab === "settings" && (
                <SettingsScreen
                  credentials={credentials}
                  demoMode={demoMode}
                  onDisconnect={() => void handleDisconnect()}
                />
              )}
            </View>

            <View style={styles.tabBar}>
              {(
                [
                  ["gallery", "Fotos"],
                  ["albums", "Álbuns"],
                  ["sync", "Sync"],
                  ["settings", "Ajustes"],
                ] as const
              ).map(([key, label]) => (
                <Pressable key={key} style={styles.tabBtn} onPress={() => { setSelectedAlbum(null); setTab(key); }}>
                  <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>{label}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0c0e12" },
  tabBar: {
    flexDirection: "row",
    backgroundColor: "#141820",
    borderTopWidth: 1,
    borderTopColor: "rgba(255,255,255,0.08)",
    paddingVertical: 10,
  },
  tabBtn: { flex: 1, alignItems: "center", paddingVertical: 4 },
  tabText: { color: "#98a1b2", fontSize: 13, fontWeight: "600" },
  tabTextActive: { color: "#f59e0b" },
});
