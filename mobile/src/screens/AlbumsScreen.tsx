import { Alert, FlatList, Pressable, Share, StyleSheet, Text, View } from "react-native";
import type { FototecaMobileClient, MobileAlbum } from "../api/client";

interface AlbumsScreenProps {
  albums: MobileAlbum[];
  client: FototecaMobileClient | null;
  demoMode: boolean;
  onOpenAlbum: (album: MobileAlbum) => void;
}

export function AlbumsScreen({ albums, client, demoMode, onOpenAlbum }: AlbumsScreenProps) {
  const handleShareAlbum = async (album: MobileAlbum) => {
    if (demoMode || !client) {
      Alert.alert("Link com expiração (Demo)", `Álbum "${album.title}" compartilhável por 7 dias.`);
      return;
    }
    try {
      const created = await client.createShareLink(album.id, 168);
      const url = created.shareUrl ?? `${client.baseUrl}${created.sharePath}`;
      await Share.share({
        title: album.title,
        message: `Veja o álbum "${album.title}" na Fototeca (expira em 7 dias): ${url}`,
      });
    } catch (err) {
      Alert.alert("Erro ao compartilhar", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Álbuns & Compartilhados</Text>
        <Text style={styles.subtitle}>Álbuns pessoais e compartilhados com amigos na rede privada</Text>
      </View>

      <FlatList
        data={albums}
        keyExtractor={(a) => a.id}
        contentContainerStyle={{ padding: 16, gap: 12 }}
        ListEmptyComponent={<Text style={styles.empty}>Nenhum álbum criado ainda.</Text>}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <Pressable style={styles.cardHeader} onPress={() => onOpenAlbum(item)} accessibilityRole="button">
              <View style={{ flex: 1 }}>
                <Text style={styles.cardTitle}>{item.title}</Text>
                {item.description ? <Text style={styles.muted}>{item.description}</Text> : null}
              </View>
              <Text style={styles.badge}>{item.assetCount} itens</Text>
            </Pressable>

            {item.shared && (
              <Text style={styles.sharedTag}>
                Compartilhado com: {item.members.map((m) => m.displayName).join(", ") || "Amigos"}
              </Text>
            )}

            <Pressable style={styles.shareBtn} onPress={() => void handleShareAlbum(item)}>
              <Text style={styles.shareBtnText}>Criar link temporário (7 dias)</Text>
            </Pressable>
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0c0e12" },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.08)",
  },
  title: { color: "#f8fafc", fontSize: 22, fontWeight: "700" },
  subtitle: { color: "#98a1b2", fontSize: 12, marginTop: 2 },
  card: {
    backgroundColor: "#141820",
    borderRadius: 16,
    padding: 16,
    gap: 8,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  cardHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  cardTitle: { color: "#f8fafc", fontSize: 16, fontWeight: "700" },
  muted: { color: "#98a1b2", fontSize: 13, marginTop: 2 },
  badge: {
    backgroundColor: "#1c222d",
    color: "#f8fafc",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    fontSize: 12,
    overflow: "hidden",
  },
  sharedTag: { color: "#34d399", fontSize: 12.5, fontWeight: "600" },
  shareBtn: {
    marginTop: 4,
    backgroundColor: "#1c222d",
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: "center",
  },
  shareBtnText: { color: "#f59e0b", fontWeight: "600", fontSize: 13.5 },
  empty: { color: "#98a1b2", textAlign: "center", marginTop: 40 },
});
