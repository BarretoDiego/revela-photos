import * as SecureStore from "expo-secure-store";

export interface StoredCredentials {
  serverUrl: string;
  serverUrls: string[];
  serverName: string;
  token: string;
  deviceId: string;
  role: "owner" | "friend";
  displayName: string;
  lanTlsFp?: string;
}

export interface SyncPreferences {
  autoSyncEnabled: boolean;
  wifiOnly: boolean;
  tailscalePreferred: boolean;
  whileChargingOnly: boolean;
}

const CREDS_KEY = "fototeca.credentials.v2";
const SYNC_PREFS_KEY = "fototeca.syncPrefs.v1";

export const DEFAULT_SYNC_PREFS: SyncPreferences = {
  autoSyncEnabled: true,
  wifiOnly: true,
  tailscalePreferred: true,
  whileChargingOnly: false,
};

export async function saveCredentials(creds: StoredCredentials): Promise<void> {
  await SecureStore.setItemAsync(CREDS_KEY, JSON.stringify(creds), {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
  });
}

export async function loadCredentials(): Promise<StoredCredentials | null> {
  const raw = await SecureStore.getItemAsync(CREDS_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredCredentials;
  } catch {
    return null;
  }
}

export async function clearCredentials(): Promise<void> {
  await SecureStore.deleteItemAsync(CREDS_KEY);
}

export async function saveSyncPreferences(prefs: SyncPreferences): Promise<void> {
  await SecureStore.setItemAsync(SYNC_PREFS_KEY, JSON.stringify(prefs));
}

export async function loadSyncPreferences(): Promise<SyncPreferences> {
  const raw = await SecureStore.getItemAsync(SYNC_PREFS_KEY);
  if (!raw) return DEFAULT_SYNC_PREFS;
  try {
    return { ...DEFAULT_SYNC_PREFS, ...(JSON.parse(raw) as Partial<SyncPreferences>) };
  } catch {
    return DEFAULT_SYNC_PREFS;
  }
}
