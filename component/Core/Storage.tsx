import {
  BackupCadence,
  MembershipType,
  UserSettings,
  LegacySourceItem,
  QuarantineRecord,
  VAULT_ALGORITHM,
  VAULT_SCHEMA_VERSION,
  VaultItem,
  VaultItemDocument,
  VaultProfile,
} from './DataModel';
import firestore from '@react-native-firebase/firestore';
import * as Device from 'expo-device';
import auth from '@react-native-firebase/auth';
import { Platform } from 'react-native';
import { validateUserSettings, validateVaultItemDocument, validateVaultProfile } from './Contracts';
import { decryptVaultItem, encryptVaultItem, newItemId, VAULT_KEY_LENGTH } from './VaultCrypto';
import AsyncStorage from '@react-native-async-storage/async-storage';

type FirestoreDocData = Record<string, unknown>;
type FirestoreWhereOperator =
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'array-contains'
  | 'in'
  | 'not-in';

type FirestoreDocSnapshot = {
  exists?: boolean;
  data: () => FirestoreDocData | undefined;
};

type FirestoreDocRef = {
  get: () => Promise<FirestoreDocSnapshot>;
  set: (data: FirestoreDocData) => Promise<void>;
  update: (data: Partial<FirestoreDocData>) => Promise<void>;
  delete: () => Promise<void>;
  ref?: {
    delete: () => Promise<void>;
  };
};

type FirestoreQuerySnapshot = {
  empty: boolean;
  docs: Array<{
    id: string;
    data: () => FirestoreDocData;
    ref: {
      delete: () => Promise<void>;
    };
  }>;
};

type FirestoreQueryRef = {
  where: (field: string, op: FirestoreWhereOperator, value: unknown) => FirestoreQueryRef;
  get: () => Promise<FirestoreQuerySnapshot>;
  onSnapshot: (
    onNext: (snapshot: FirestoreQuerySnapshot) => void,
    onError?: (error: unknown) => void
  ) => () => void;
};

type FirestoreCollectionRef = {
  doc: (id: string) => FirestoreDocRef;
  where: (field: string, op: FirestoreWhereOperator, value: unknown) => FirestoreQueryRef;
};

export type StorageFirestore = {
  collection: (name: string) => FirestoreCollectionRef;
  useEmulator?: (host: string, port: number) => void;
  settings?: (settings: { persistence?: boolean; cacheSizeBytes?: number }) => Promise<void>;
};

// ── Offline persistent cache ──────────────────────────────────────────────
// The SDK's offline cache is the only offline mechanism. It is requested
// before any other Firestore use, as the SDK requires settings to be set
// first. Whether it actually took effect is observable through
// isOfflineCacheEnabled; on-device behaviour is not verified by unit
// tests (see the Step 7 manual gate in the action plan).

const offlineCacheResults = new WeakMap<object, boolean>();
const offlineCacheAttempts = new WeakSet<object>();

async function configureOfflineCache(client: StorageFirestore): Promise<boolean> {
  if (offlineCacheAttempts.has(client)) {
    return offlineCacheResults.get(client) ?? false;
  }
  offlineCacheAttempts.add(client);
  if (!client.settings) {
    offlineCacheResults.set(client, false);
    return false;
  }
  try {
    await client.settings({ persistence: true });
    offlineCacheResults.set(client, true);
    return true;
  } catch {
    offlineCacheResults.set(client, false);
    return false;
  }
}

/**
 * Request the Firestore SDK offline/persistent cache for the current
 * client. Returns true when the SDK accepted the setting. When the SDK
 * in use does not expose settings, this returns false and no local
 * offline layer is invented for sensitive data.
 */
export function enableOfflinePersistence(
  client: StorageFirestore = getFirestoreClient()
): Promise<boolean> {
  return configureOfflineCache(client);
}

/** Whether the offline cache setting was accepted for the current client. */
export function isOfflineCacheEnabled(client: StorageFirestore = getFirestoreClient()): boolean {
  return offlineCacheResults.get(client) ?? false;
}

/**
 * Whether Firestore and Auth should be routed to the local Firebase
 * emulator. The emulator loopback addresses (10.0.2.2 on Android,
 * 127.0.0.1 elsewhere) are only reachable from an emulator or
 * simulator: on a physical device they are unreachable, so a dev
 * bundle pointed at the emulator fails every Auth/Firestore call with
 * a network error there. The emulator is therefore used only when
 * the flag is on AND the app is not running on a physical device.
 */
export function shouldUseFirebaseEmulator(
  envFlag: string | undefined,
  isPhysicalDevice: boolean
): boolean {
  return envFlag === 'true' && !isPhysicalDevice;
}

function createFirestoreClient(): StorageFirestore {
  const client = firestore() as StorageFirestore;
  void configureOfflineCache(client);
  if (
    shouldUseFirebaseEmulator(process.env.EXPO_PUBLIC_FIREBASE_EMULATOR, Device.isDevice) &&
    client.useEmulator
  ) {
    console.debug('Connecting to firebase emulator');
    if (Platform.OS === 'android') {
      console.debug('Operating System ', Platform.OS);
      client.useEmulator('10.0.2.2', 8080);
      auth().useEmulator('http://10.0.2.2:9099');
    } else {
      console.debug('Operating System ', Platform.OS);
      client.useEmulator('127.0.0.1', 8080);
      auth().useEmulator('http://127.0.0.1:9099');
    }
  }
  return client;
}

let firestoreClient: StorageFirestore = createFirestoreClient();

function getFirestoreClient(): StorageFirestore {
  return firestoreClient;
}

export function setFirestoreClientForTesting(client: StorageFirestore) {
  firestoreClient = client;
}

export function resetFirestoreClientForTesting() {
  firestoreClient = createFirestoreClient();
}

// ── Vault profiles (schema v2) ────────────────────────────────────────────
// The profile holds KDF parameters, a password verifier, and wrapped key
// material only — never a master password or a cleartext key. A malformed
// stored profile fails closed by throwing; it is never guessed at.

export async function getVaultProfile(userId: string): Promise<VaultProfile | null> {
  if (!userId) {
    return null;
  }
  const doc = await getFirestoreClient().collection('VaultProfiles').doc(userId).get();
  if (!doc.exists) {
    return null;
  }
  const data = doc.data();
  if (!data) {
    return null;
  }
  return validateVaultProfile(data);
}

export async function saveVaultProfile(profile: VaultProfile): Promise<void> {
  const validated = validateVaultProfile(profile);
  await getFirestoreClient().collection('VaultProfiles').doc(validated.userId).set(validated);
}

// ── Auto-lock preference (per device, non-sensitive) ───────────────────────
// A boolean only; it never holds a key or a password. It is stored
// locally, not in Firestore, because it gates the remembered unlock
// on this device: a remembered copy must never be used on a device
// whose own preference is on, even if the copy still exists in the
// shared profile. The key deliberately does not start with `_ali_`,
// so the legacy migration never treats it as legacy data.

function autoLockPreferenceKey(userId: string): string {
  return `alist:autoLockEnabled:${userId}`;
}

/** The stored auto-lock preference, or null when it was never set. */
export async function getAutoLockEnabled(userId: string): Promise<boolean | null> {
  if (!userId) {
    return null;
  }
  const raw = await AsyncStorage.getItem(autoLockPreferenceKey(userId));
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  return null;
}

export async function saveAutoLockEnabled(userId: string, enabled: boolean): Promise<void> {
  if (!userId) {
    return;
  }
  await AsyncStorage.setItem(autoLockPreferenceKey(userId), enabled ? 'true' : 'false');
}

// ── Vault items (schema v2) ───────────────────────────────────────────────
// Vault reads and writes require the in-memory vault key held by the
// vault provider; without it they fail closed. Each document is
// fault-isolated: one undecryptable or malformed document is
// quarantined and the rest of the vault still loads.

export class VaultLockedError extends Error {
  constructor(message = 'The vault is locked') {
    super(message);
    this.name = 'VaultLockedError';
  }
}

function requireVaultKey(key: Uint8Array | null | undefined): Uint8Array {
  if (!(key instanceof Uint8Array) || key.length !== VAULT_KEY_LENGTH) {
    throw new VaultLockedError();
  }
  return key;
}

/** Lists raw vault documents for a user, without decrypting them. */
export async function listVaultItemDocuments(userId: string): Promise<{
  documents: VaultItemDocument[];
  malformedDocIds: string[];
}> {
  const querySnapshot = await getFirestoreClient()
    .collection('VaultItems')
    .where('userId', '==', userId)
    .get();
  const documents: VaultItemDocument[] = [];
  const malformedDocIds: string[] = [];
  for (const doc of querySnapshot.docs) {
    try {
      documents.push(validateVaultItemDocument(doc.data()));
    } catch {
      malformedDocIds.push(doc.id);
    }
  }
  return { documents, malformedDocIds };
}

export async function getVaultItemDocument(
  userId: string,
  itemId: string
): Promise<VaultItemDocument | null> {
  const doc = await getFirestoreClient().collection('VaultItems').doc(itemId).get();
  if (!doc.exists) {
    return null;
  }
  const data = doc.data();
  if (!data) {
    return null;
  }
  try {
    const validated = validateVaultItemDocument(data);
    return validated.userId === userId ? validated : null;
  } catch {
    return null;
  }
}

export type SaveVaultItemInput = {
  id?: string;
  name: string;
  value: string;
  /**
   * Original time for a brand-new item (migration preserving a legacy
   * timestamp). Ignored on edits, where updatedAt is always now.
   */
  timestamp?: number;
  migratedFrom?: string;
};

/**
 * Encrypts and writes one vault item. A new item gets a random UUID and
 * version 1; an existing item keeps its ID and creation time with an
 * incremented version. The write is validated against the vault
 * contract before it reaches Firestore.
 */
export async function saveVaultItem(
  userId: string,
  input: SaveVaultItemInput,
  vaultKey: Uint8Array | null | undefined
): Promise<VaultItem> {
  const key = requireVaultKey(vaultKey);
  if (!userId) {
    throw new Error('saveVaultItem requires userId');
  }
  if (!input.name) {
    throw new Error('saveVaultItem requires a name');
  }
  if (input.timestamp !== undefined && (!Number.isFinite(input.timestamp) || input.timestamp < 0)) {
    throw new Error('saveVaultItem requires a valid timestamp');
  }
  const now = Date.now();
  const existing = input.id ? await getVaultItemDocument(userId, input.id) : null;
  const id = existing?.id ?? newItemId();
  const version = existing ? existing.version + 1 : 1;
  const createdAt = existing?.createdAt ?? input.timestamp ?? now;
  const updatedAt = existing ? now : (input.timestamp ?? now);
  const migratedFrom = input.migratedFrom ?? existing?.migratedFrom;
  const encrypted = encryptVaultItem(key, id, version, input.name, input.value);
  const document: VaultItemDocument = {
    id,
    userId,
    ...encrypted,
    algorithm: VAULT_ALGORITHM,
    schemaVersion: VAULT_SCHEMA_VERSION,
    version,
    createdAt,
    updatedAt,
    ...(migratedFrom !== undefined ? { migratedFrom } : {}),
  };
  const validated = validateVaultItemDocument(document);
  await getFirestoreClient().collection('VaultItems').doc(id).set(validated);
  return {
    id,
    name: input.name,
    value: input.value,
    timestamp: updatedAt,
    userId,
    version,
    updatedAt,
  };
}

function sortVaultItems(items: VaultItem[]): VaultItem[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

function decryptDocuments(
  documents: VaultItemDocument[],
  malformedDocIds: string[],
  vaultKey: Uint8Array,
  now: number
): { items: VaultItem[]; quarantined: QuarantineRecord[] } {
  const quarantined: QuarantineRecord[] = malformedDocIds.map((legacyDocId) => ({
    legacyDocId,
    reason: 'malformed-document',
    at: now,
  }));
  const items: VaultItem[] = [];
  for (const document of documents) {
    try {
      const { name, value } = decryptVaultItem(vaultKey, document);
      items.push({
        id: document.id,
        name,
        value,
        timestamp: document.updatedAt,
        userId: document.userId,
        version: document.version,
        updatedAt: document.updatedAt,
      });
    } catch {
      quarantined.push({ legacyDocId: document.id, reason: 'undecryptable', at: now });
    }
  }
  return { items: sortVaultItems(items), quarantined };
}

/**
 * One-shot vault read. Each document is fault-isolated: one
 * undecryptable or malformed document is quarantined (by document ID
 * only) and the rest of the vault still loads.
 */
export async function getVaultItems(
  userId: string,
  vaultKey: Uint8Array | null | undefined
): Promise<{ items: VaultItem[]; quarantined: QuarantineRecord[] }> {
  const key = requireVaultKey(vaultKey);
  const now = Date.now();
  const { documents, malformedDocIds } = await listVaultItemDocuments(userId);
  return decryptDocuments(documents, malformedDocIds, key, now);
}

/** Re-sync report: Firestore count vs decrypted count, with quarantine details. */
export async function restoreFromFirestore(
  userId: string,
  vaultKey: Uint8Array | null | undefined
): Promise<{
  firestoreTotal: number;
  decrypted: number;
  quarantined: number;
  items: VaultItem[];
  quarantinedItems: QuarantineRecord[];
}> {
  const key = requireVaultKey(vaultKey);
  const now = Date.now();
  const { documents, malformedDocIds } = await listVaultItemDocuments(userId);
  const { items, quarantined } = decryptDocuments(documents, malformedDocIds, key, now);
  return {
    firestoreTotal: documents.length + malformedDocIds.length,
    decrypted: items.length,
    quarantined: quarantined.length,
    items,
    quarantinedItems: quarantined,
  };
}

/**
 * Merges a snapshot of raw vault documents into a decrypted item list.
 * Duplicate documents for one ID resolve last-writer-wins by
 * (version, updatedAt); documents belonging to another user or carrying
 * a malformed shape are quarantined once each; the rest decrypt
 * per-item with quarantine isolation. The snapshot is the merge input:
 * Firestore remains the source of truth and no divergent local copy
 * is kept.
 */
export async function mergeVaultSnapshot(
  userId: string,
  vaultKey: Uint8Array | null | undefined,
  rawDocs: Array<{ id: string; data: () => unknown }>
): Promise<{ items: VaultItem[]; quarantined: QuarantineRecord[] }> {
  const key = requireVaultKey(vaultKey);
  const now = Date.now();
  const quarantined: QuarantineRecord[] = [];
  const quarantinedIds = new Set<string>();
  const quarantineOnce = (legacyDocId: string, reason: string) => {
    if (!quarantinedIds.has(legacyDocId)) {
      quarantinedIds.add(legacyDocId);
      quarantined.push({ legacyDocId, reason, at: now });
    }
  };
  const byId = new Map<string, VaultItemDocument>();
  for (const rawDoc of rawDocs) {
    let document: VaultItemDocument;
    try {
      document = validateVaultItemDocument(rawDoc.data());
    } catch {
      quarantineOnce(rawDoc.id, 'malformed-document');
      continue;
    }
    if (document.userId !== userId) {
      quarantineOnce(document.id, 'owner-mismatch');
      continue;
    }
    const previous = byId.get(document.id);
    if (
      !previous ||
      document.version > previous.version ||
      (document.version === previous.version && document.updatedAt > previous.updatedAt)
    ) {
      byId.set(document.id, document);
    }
  }
  const decrypted = decryptDocuments([...byId.values()], [], key, now);
  return { items: decrypted.items, quarantined: [...quarantined, ...decrypted.quarantined] };
}

/**
 * Live sync: subscribes to the user's VaultItems collection. Remote and
 * locally-queued (offline) changes arrive through the same snapshot,
 * merged by mergeVaultSnapshot. A snapshot error is reported through
 * `onError` and keeps the previous list. Returns the unsubscribe
 * function.
 */
export function subscribeToVaultItems(
  userId: string,
  vaultKey: Uint8Array | null | undefined,
  onResult: (result: { items: VaultItem[]; quarantined: QuarantineRecord[] }) => void,
  onError?: (error: unknown) => void
): () => void {
  const key = requireVaultKey(vaultKey);
  return getFirestoreClient()
    .collection('VaultItems')
    .where('userId', '==', userId)
    .onSnapshot(
      (snapshot) => {
        void mergeVaultSnapshot(userId, key, snapshot.docs).then(onResult, onError);
      },
      (error) => {
        onError?.(error);
      }
    );
}

/** Client-side search over decrypted items, after unlock. No server-side index. */
export function filterVaultItems(items: VaultItem[], query: string | null): VaultItem[] {
  const term = (query ?? '').trim().toLowerCase();
  if (!term) {
    return [...items];
  }
  return items.filter((item) => item.name.toLowerCase().includes(term));
}

export async function removeVaultItem(userId: string, itemId: string): Promise<void> {
  const existing = await getVaultItemDocument(userId, itemId);
  if (!existing) {
    return;
  }
  await getFirestoreClient().collection('VaultItems').doc(itemId).delete();
}

export async function deleteVaultItems(userId: string): Promise<number> {
  const querySnapshot = await getFirestoreClient()
    .collection('VaultItems')
    .where('userId', '==', userId)
    .get();
  if (querySnapshot.empty) return 0;
  const results = await Promise.all(
    querySnapshot.docs.map((doc) =>
      doc.ref
        .delete()
        .then(() => 1)
        .catch(() => 0)
    )
  );
  return results.reduce((a, b) => a + b, 0);
}

export async function getUserSettings(userId?: string): Promise<UserSettings | null> {
  if (!userId) {
    return null;
  }
  return getFirestoreClient()
    .collection('UserSettings')
    .doc(userId)
    .get()
    .then((doc) => {
      const data = doc.data();
      if (!data) return null;
      return validateUserSettings(data);
    });
}

export async function createUserSettings(userId: string): Promise<UserSettings> {
  const userSettings = await getUserSettings(userId);
  if (userSettings) return userSettings;
  const defaultSettings = {
    userId,
    backup: BackupCadence.DAILY,
    membership: MembershipType.FREE,
  } as UserSettings;
  const validated = validateUserSettings(defaultSettings);
  return getFirestoreClient()
    .collection('UserSettings')
    .doc(userId)
    .set(validated)
    .then(() => validated);
}

// ── Legacy migration sources (Step 10, read-only) ───────────────────────
// These readers return legacy material RAW — unvalidated Firestore
// document data and unparsed AsyncStorage strings. Validation,
// ownership, and decryption all happen in the migration job, so a
// malformed entry here can never crash the listing or hide the rest.
// Nothing here writes, deletes, or modifies any source.

/** Raw documents from the legacy "Items" collection for a user. */
export async function listLegacyFirestoreSources(userId: string): Promise<LegacySourceItem[]> {
  const querySnapshot = await getFirestoreClient()
    .collection('Items')
    .where('userId', '==', userId)
    .get();
  return querySnapshot.docs.map((doc) => ({
    sourceId: doc.id,
    kind: 'firestore' as const,
    record: doc.data(),
  }));
}

/** Raw `_ali_`-prefixed AsyncStorage entries (any owner, any shape). */
export async function listLegacyLocalSources(): Promise<LegacySourceItem[]> {
  const keys = await AsyncStorage.getAllKeys();
  const entries = await AsyncStorage.multiGet(keys.filter((k) => k.startsWith('_ali_')));
  return entries.map(([key, raw]) => ({
    sourceId: key,
    kind: 'local' as const,
    record: raw,
  }));
}

/** All legacy sources for a user: Firestore documents plus local entries. */
export async function listLegacySources(userId: string): Promise<LegacySourceItem[]> {
  const [firestoreSources, localSources] = await Promise.all([
    listLegacyFirestoreSources(userId),
    listLegacyLocalSources(),
  ]);
  return [...firestoreSources, ...localSources];
}

function isSameLegacyRecord(current: FirestoreDocData | undefined, expected: unknown): boolean {
  if (!current || typeof expected !== 'object' || expected === null) {
    return false;
  }
  const record = expected as Record<string, unknown>;
  return (
    current.name === record.name &&
    current.value === record.value &&
    current.timestamp === record.timestamp &&
    current.userId === record.userId
  );
}

/**
 * Deletes one legacy remnant after it has been migrated and verified,
 * but only if it still holds exactly the record that was listed for
 * migration. A missing remnant is already gone (a no-op); a remnant
 * whose content changed since listing is left alone, so a concurrent
 * edit from another device is never destroyed. Quarantined and
 * pending sources must never be passed here.
 */
export async function removeLegacySource(source: LegacySourceItem): Promise<void> {
  if (source.kind === 'firestore') {
    const doc = await getFirestoreClient().collection('Items').doc(source.sourceId).get();
    if (!doc.exists) {
      return;
    }
    if (!isSameLegacyRecord(doc.data(), source.record)) {
      return;
    }
    await getFirestoreClient().collection('Items').doc(source.sourceId).delete();
    return;
  }
  const entries = await AsyncStorage.multiGet([source.sourceId]);
  const current = entries[0]?.[1] ?? null;
  if (current === null || typeof source.record !== 'string' || current !== source.record) {
    return;
  }
  await AsyncStorage.removeItem(source.sourceId);
}
