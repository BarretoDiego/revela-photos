import * as BackgroundTask from "expo-background-task";
import * as Battery from "expo-battery";
import { Directory, File } from "expo-file-system";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import * as MediaLibrary from "expo-media-library/legacy";
import * as Network from "expo-network";
import * as SecureStore from "expo-secure-store";
import * as TaskManager from "expo-task-manager";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { FototecaMobileClient } from "../api/client";
import { loadCredentials, loadSyncPreferences, type StoredCredentials, type SyncPreferences } from "../storage/secureStorage";

export const FOTOTECA_BACKGROUND_SYNC_TASK = "FOTOTECA_BACKGROUND_SYNC_TASK";
const CURSOR_KEY = "fototeca.sync.cursor.v1";
const READ_SIZE = 1024 * 1024;

export interface SyncRunSummary {
  scanned: number;
  alreadyInHomelab: number;
  uploaded: number;
  failed: number;
  skippedReason?: string;
}

interface FileDigest {
  sha256: string;
  sizeBytes: number;
}

export interface FreeSpaceCandidate extends FileDigest {
  localAssetId: string;
  filename: string;
  components?: FileDigest[];
}

interface LocalFile extends FileDigest {
  uri: string;
  filename: string;
}

interface SyncMedia {
  primary: LocalFile;
  motion?: LocalFile;
  alternates: LocalFile[];
  temporaryDirectory?: Directory;
}

function skipped(skippedReason: string): SyncRunSummary {
  return { scanned: 0, alreadyInHomelab: 0, uploaded: 0, failed: 0, skippedReason };
}

async function policyBlock(prefs: SyncPreferences): Promise<string | undefined> {
  if (!prefs.autoSyncEnabled) return "Sync automático desativado";
  const net = await Network.getNetworkStateAsync();
  if (!net.isConnected) return "Sem conexão de rede";
  if (prefs.wifiOnly && net.type !== Network.NetworkStateType.WIFI) return "Aguardando Wi-Fi";

  if (prefs.whileChargingOnly) {
    const state = await Battery.getBatteryStateAsync();
    if (state !== Battery.BatteryState.CHARGING && state !== Battery.BatteryState.FULL) {
      return "Aguardando carregamento da bateria";
    }
  }
}

async function readDigest(file: File): Promise<FileDigest> {
  const handle = file.open();
  const hash = sha256.create();
  let sizeBytes = 0;
  try {
    while (true) {
      const bytes = await handle.readBytes(READ_SIZE);
      if (!bytes.length) break;
      hash.update(bytes);
      sizeBytes += bytes.length;
    }
  } finally {
    handle.close();
  }
  if (!sizeBytes) throw new Error("Arquivo de mídia vazio");
  return { sha256: bytesToHex(hash.digest()), sizeBytes };
}

async function describeFile(uri: string, filename: string): Promise<LocalFile> {
  return { uri, filename, ...await readDigest(new File(uri)) };
}

type ExportedResource = { role: "primary" | "motion" | "alternate"; uri: string; filename: string };
const iosOriginals = requireOptionalNativeModule<{
  exportOriginals(id: string, allowNetwork: boolean): Promise<ExportedResource[]>;
}>("FototecaOriginals");

async function readMedia(assetId: string, allowNetwork = false): Promise<SyncMedia> {
  if (Platform.OS === "ios") {
    if (!iosOriginals) throw new Error("Use uma build nativa do Fototeca para acessar os originais no iOS.");
    const [primary, ...remaining] = await iosOriginals.exportOriginals(assetId, allowNetwork);
    if (!primary || primary.role !== "primary") throw new Error("Original indisponível");
    const temporaryDirectory = new File(primary.uri).parentDirectory;
    try {
      const files = await Promise.all(remaining.map(async (resource) => ({
        role: resource.role, file: await describeFile(resource.uri, resource.filename),
      })));
      return {
        primary: await describeFile(primary.uri, primary.filename), temporaryDirectory,
        motion: files.find((resource) => resource.role === "motion")?.file,
        alternates: files.filter((resource) => resource.role === "alternate").map((resource) => resource.file),
      };
    } catch (error) {
      temporaryDirectory.delete();
      throw error;
    }
  }

  const info = await MediaLibrary.getAssetInfoAsync(assetId, { shouldDownloadFromNetwork: false });
  const primary = await describeFile(info.localUri ?? info.uri, info.filename);
  return { primary, alternates: [] };
}

function mediaFiles(item: SyncMedia): LocalFile[] {
  return item.motion ? [item.primary, item.motion, ...item.alternates] : [item.primary, ...item.alternates];
}

async function uploadFile(client: FototecaMobileClient, file: LocalFile, takenAt: string): Promise<void> {
  const upload = await client.initResumableUpload({
    filename: file.filename, mimeType: "application/octet-stream",
    totalBytes: file.sizeBytes, sha256: file.sha256, takenAt,
  });
  if (upload.deduplicated) return;

  const handle = new File(file.uri).open();
  try {
    handle.offset = upload.receivedBytes;
    let offset = upload.receivedBytes;
    while (offset < file.sizeBytes) {
      const bytes = await handle.readBytes(Math.min(file.sizeBytes - offset, upload.chunkSize));
      if (!bytes.length) throw new Error("O arquivo mudou durante o upload");
      const result = await client.uploadChunk(upload.uploadId, offset, bytes);
      if (result.receivedBytes !== offset + bytes.length) throw new Error("Offset inválido do servidor");
      offset = result.receivedBytes;
    }
    await client.completeResumableUpload(upload.uploadId);
  } finally {
    handle.close();
  }
}

function getPage(first: number, after?: string) {
  return MediaLibrary.getAssetsAsync({
    first, after,
    mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
    sortBy: [[MediaLibrary.SortBy.creationTime, false]],
    resolveWithFullInfo: true,
  });
}

async function getSyncClient(creds: StoredCredentials, preferMesh: boolean): Promise<FototecaMobileClient> {
  if (!preferMesh) return new FototecaMobileClient(creds);
  // The QR advertises routes in mesh-first order. TLS and the paired identity are checked on each candidate.
  for (const serverUrl of new Set([...creds.serverUrls, creds.serverUrl])) {
    const client = new FototecaMobileClient({ ...creds, serverUrl });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const identity = await client.verifyConnection(controller.signal);
      if (!creds.deviceId || identity.deviceId === creds.deviceId) return client;
    } catch {
      // Try the next advertised route.
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error("O servidor pareado não está acessível.");
}

let activeSync: Promise<SyncRunSummary> | undefined;

export async function runAutoSyncCycle(
  options: { ignorePolicy?: boolean; maxBatch?: number; onProgress?: (msg: string) => void } = {},
): Promise<SyncRunSummary> {
  if (activeSync) return activeSync;
  activeSync = syncPage(options);
  try {
    return await activeSync;
  } finally {
    activeSync = undefined;
  }
}

async function syncPage(options: { ignorePolicy?: boolean; maxBatch?: number; onProgress?: (msg: string) => void }) {
  const creds = await loadCredentials();
  if (!creds) return skipped("Não pareado");
  const prefs = await loadSyncPreferences();
  if (!options.ignorePolicy) {
    const block = await policyBlock(prefs);
    if (block) return skipped(block);
  }

  const permission = await (options.ignorePolicy
    ? MediaLibrary.requestPermissionsAsync() : MediaLibrary.getPermissionsAsync());
  if (!permission.granted) return skipped("Sem permissão de fotos");

  const client = await getSyncClient(creds, prefs.tailscalePreferred);
  const cursorKey = `${CURSOR_KEY}.${bytesToHex(sha256(new TextEncoder().encode(creds.serverUrl + creds.deviceId)))}`;
  const after = await SecureStore.getItemAsync(cursorKey) ?? undefined;
  const first = options.maxBatch ?? 25;
  let page = await getPage(first, after).catch((error: unknown) => {
    if (!after) throw error;
    return getPage(first);
  });
  if (!page.assets.length && after) page = await getPage(first);

  const items: Array<{ asset: MediaLibrary.Asset; hashes: string[]; pair?: [string, string] }> = [];
  const summary = { scanned: page.assets.length, alreadyInHomelab: 0, uploaded: 0, failed: 0 };
  for (const asset of page.assets) {
    try {
      const item = await readMedia(asset.id, options.ignorePolicy);
      try {
        items.push({
          asset, hashes: mediaFiles(item).map((file) => file.sha256),
          pair: item.motion && [item.primary.sha256, item.motion.sha256],
        });
      } finally {
        item.temporaryDirectory?.delete();
      }
    } catch {
      summary.failed += 1;
    }
  }

  if (items.length) {
    const hashes = items.flatMap((item) => item.hashes);
    options.onProgress?.(`Verificando ${hashes.length} hashes no Homelab…`);
    const { missing } = await client.checkHashes(hashes);
    const pending = new Set(missing);
    for (const { asset, hashes: originalHashes, pair } of items) {
      try {
        const needsUpload = originalHashes.some((hash) => pending.has(hash));
        if (needsUpload) {
          const item = await readMedia(asset.id, options.ignorePolicy);
          try {
            const files = mediaFiles(item);
            if (files.length !== originalHashes.length || files.some((file, index) => file.sha256 !== originalHashes[index])) {
              throw new Error("A mídia mudou durante a sincronização.");
            }
            const takenAt = new Date(asset.creationTime || Date.now()).toISOString();
            for (const file of files) {
              if (!pending.has(file.sha256)) continue;
              options.onProgress?.(`Enviando ${file.filename}…`);
              await uploadFile(client, file, takenAt);
              pending.delete(file.sha256);
            }
          } finally {
            item.temporaryDirectory?.delete();
          }
        }
        if (pair) await client.linkLivePhoto(...pair);
        if (needsUpload) summary.uploaded += 1;
        else summary.alreadyInHomelab += 1;
      } catch {
        summary.failed += 1;
      }
    }
  }
  if (page.hasNextPage) await SecureStore.setItemAsync(cursorKey, page.endCursor);
  else await SecureStore.deleteItemAsync(cursorKey);
  return summary;
}

async function verifiedCandidates(client: FototecaMobileClient, candidates: FreeSpaceCandidate[]) {
  if (!candidates.length) return { candidates: [], totalReclaimableBytes: 0 };
  const checks = candidates.flatMap(({ sha256, sizeBytes, components }) => [
    { sha256, sizeBytes }, ...(components ?? []),
  ]);
  const verification = await client.verifyFreeSpace(checks);
  const verified = new Set(verification.safeToDelete.map((file) => `${file.sha256}:${file.sizeBytes}`));
  const safe = candidates.filter(({ sha256, sizeBytes, components }) =>
    verified.has(`${sha256}:${sizeBytes}`) && (components ?? []).every((file) =>
      verified.has(`${file.sha256}:${file.sizeBytes}`)),
  );
  return {
    candidates: safe,
    totalReclaimableBytes: safe.reduce((total, file) => total + file.sizeBytes + (file.components ?? []).reduce((sum, component) => sum + component.sizeBytes, 0), 0),
  };
}

export async function scanFreeSpaceCandidates(client: FototecaMobileClient, maxItems = 50) {
  const permission = await MediaLibrary.requestPermissionsAsync();
  if (!permission.granted) return { candidates: [], totalReclaimableBytes: 0 };
  const page = await getPage(maxItems);
  const candidates: FreeSpaceCandidate[] = [];
  for (const asset of page.assets) {
    try {
      const item = await readMedia(asset.id);
      try {
        const [primary, ...components] = mediaFiles(item);
        candidates.push({
          localAssetId: asset.id, filename: asset.filename, sha256: primary.sha256, sizeBytes: primary.sizeBytes,
          components: components.map(({ sha256, sizeBytes }) => ({ sha256, sizeBytes })),
        });
      } finally {
        item.temporaryDirectory?.delete();
      }
    } catch {
      // Unreadable or incomplete media stays on the device.
    }
  }
  return verifiedCandidates(client, candidates);
}

export async function executeFreeSpaceDeletion(client: FototecaMobileClient, candidates: FreeSpaceCandidate[]): Promise<boolean> {
  for (const candidate of candidates) {
    const item = await readMedia(candidate.localAssetId);
    try {
      const digestKeys = (files: FileDigest[]) => files.map((file) => `${file.sha256}:${file.sizeBytes}`).sort().join(",");
      if (digestKeys(mediaFiles(item)) !== digestKeys([candidate, ...(candidate.components ?? [])])) {
        throw new Error("Uma mídia mudou. Verifique os arquivos novamente antes de liberar espaço.");
      }
    } finally {
      item.temporaryDirectory?.delete();
    }
  }
  const verified = await verifiedCandidates(client, candidates);
  if (verified.candidates.length !== candidates.length) {
    throw new Error("O Homelab não confirmou todos os originais. Verifique os arquivos novamente.");
  }
  if (!candidates.length) return true;
  return MediaLibrary.deleteAssetsAsync(candidates.map((candidate) => candidate.localAssetId));
}

if (!TaskManager.isTaskDefined(FOTOTECA_BACKGROUND_SYNC_TASK)) {
  TaskManager.defineTask(FOTOTECA_BACKGROUND_SYNC_TASK, async () => {
    try {
      await runAutoSyncCycle({ maxBatch: 15 });
      return BackgroundTask.BackgroundTaskResult.Success;
    } catch {
      return BackgroundTask.BackgroundTaskResult.Failed;
    }
  });
}

export async function registerBackgroundSync(): Promise<void> {
  if (!await TaskManager.isAvailableAsync()) return;
  if (!await TaskManager.isTaskRegisteredAsync(FOTOTECA_BACKGROUND_SYNC_TASK)) {
    await BackgroundTask.registerTaskAsync(FOTOTECA_BACKGROUND_SYNC_TASK, { minimumInterval: 30 });
  }
}
