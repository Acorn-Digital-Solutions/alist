import {
  createUserSettings,
  deleteVaultAccountData,
  deleteVaultItems,
  enableOfflinePersistence,
  filterVaultItems,
  getUserSettings,
  getAutoLockEnabled,
  getVaultItemDocument,
  getVaultItems,
  getVaultProfile,
  isOfflineCacheEnabled,
  listLegacyLocalSources,
  listLegacySources,
  listVaultItemDocuments,
  mergeVaultSnapshot,
  removeLegacySource,
  removeVaultItem,
  restoreFromFirestore,
  saveAutoLockEnabled,
  saveVaultItem,
  saveVaultProfile,
  type StorageFirestore,
  subscribeToVaultItems,
  VaultLockedError,
  resetFirestoreClientForTesting,
  setFirestoreClientForTesting,
  shouldUseFirebaseEmulator,
} from '../Storage';
import {
  BackupCadence,
  MembershipType,
  type VaultItemDocument,
  type VaultProfile,
} from '../DataModel';
import { encryptVaultItem, newItemId, randomBytes, VAULT_KEY_LENGTH } from '../VaultCrypto';
import { ZodError } from 'zod';
import { MockFirestore } from '../MockFirestore';
import AsyncStorage from '@react-native-async-storage/async-storage';

describe('Storage', () => {
  let mockFirestore: MockFirestore;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFirestore = new MockFirestore();
    setFirestoreClientForTesting(mockFirestore);
  });

  afterAll(() => {
    resetFirestoreClientForTesting();
  });

  it('creates default user settings when none exist', async () => {
    const settings = await createUserSettings('user123');

    expect(settings).toEqual({
      userId: 'user123',
      backup: BackupCadence.DAILY,
      membership: MembershipType.FREE,
    });

    await expect(getUserSettings('user123')).resolves.toEqual(settings);
  });

  it('deletes only the selected account data and local auto-lock preference', async () => {
    await mockFirestore.collection('VaultItems').doc('vault-u1').set({ userId: 'u1' });
    await mockFirestore.collection('VaultItems').doc('vault-u2').set({ userId: 'u2' });
    await mockFirestore.collection('Items').doc('legacy-u1').set({ userId: 'u1' });
    await mockFirestore.collection('Items').doc('legacy-u2').set({ userId: 'u2' });
    await mockFirestore.collection('VaultProfiles').doc('u1').set({ userId: 'u1' });
    await mockFirestore.collection('VaultProfiles').doc('u2').set({ userId: 'u2' });
    await mockFirestore.collection('UserSettings').doc('u1').set({ userId: 'u1' });
    await mockFirestore.collection('UserSettings').doc('u2').set({ userId: 'u2' });

    await deleteVaultAccountData('u1');

    await expect(
      mockFirestore.collection('VaultItems').doc('vault-u1').get()
    ).resolves.toMatchObject({
      exists: false,
    });
    await expect(mockFirestore.collection('Items').doc('legacy-u1').get()).resolves.toMatchObject({
      exists: false,
    });
    await expect(mockFirestore.collection('VaultProfiles').doc('u1').get()).resolves.toMatchObject({
      exists: false,
    });
    await expect(mockFirestore.collection('UserSettings').doc('u1').get()).resolves.toMatchObject({
      exists: false,
    });
    await expect(
      mockFirestore.collection('VaultItems').doc('vault-u2').get()
    ).resolves.toMatchObject({
      exists: true,
    });
    await expect(mockFirestore.collection('VaultProfiles').doc('u2').get()).resolves.toMatchObject({
      exists: true,
    });
    expect(AsyncStorage.removeItem).toHaveBeenCalledWith('alist:autoLockEnabled:u1');
  });

  it('returns existing user settings without overwriting them', async () => {
    await mockFirestore.collection('UserSettings').doc('user123').set({
      userId: 'user123',
      backup: BackupCadence.NONE,
      membership: MembershipType.PREMIUM,
    });

    await expect(createUserSettings('user123')).resolves.toEqual({
      userId: 'user123',
      backup: BackupCadence.NONE,
      membership: MembershipType.PREMIUM,
    });
  });

  describe('Vault profiles', () => {
    function validProfile(overrides: Partial<VaultProfile> = {}): VaultProfile {
      return {
        userId: 'u1',
        schemaVersion: 1,
        kdf: {
          kdf: 'pbkdf2-hmac-sha256',
          salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
          iterations: 100,
          dkLen: 32,
          version: 1,
        },
        verifier: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        biometricEnabled: false,
        ...overrides,
      };
    }

    it('saves and reads back a vault profile', async () => {
      const profile = validProfile({
        wrappedVaultKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        wrappedVaultKeyNonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      });
      await saveVaultProfile(profile);
      await expect(getVaultProfile('u1')).resolves.toEqual(profile);
    });

    it('stores the auto-lock preference per device and reads it back', async () => {
      const getItem = AsyncStorage.getItem as jest.Mock;
      getItem.mockResolvedValueOnce('true');
      await expect(getAutoLockEnabled('u1')).resolves.toBe(true);
      getItem.mockResolvedValueOnce('false');
      await expect(getAutoLockEnabled('u1')).resolves.toBe(false);
      getItem.mockResolvedValueOnce(null);
      await expect(getAutoLockEnabled('u1')).resolves.toBeNull();
      getItem.mockResolvedValueOnce('garbage');
      await expect(getAutoLockEnabled('u1')).resolves.toBeNull();
      await saveAutoLockEnabled('u1', true);
      expect(AsyncStorage.setItem).toHaveBeenCalledWith('alist:autoLockEnabled:u1', 'true');
      await saveAutoLockEnabled('u1', false);
      expect(AsyncStorage.setItem).toHaveBeenCalledWith('alist:autoLockEnabled:u1', 'false');
      await expect(getAutoLockEnabled('')).resolves.toBeNull();
    });

    it('returns null for a missing profile or an empty user id', async () => {
      await expect(getVaultProfile('missing')).resolves.toBeNull();
      await expect(getVaultProfile('')).resolves.toBeNull();
    });

    it('rejects saving a malformed profile and writes nothing', async () => {
      const bad = {
        ...validProfile(),
        schemaVersion: 2,
      } as unknown as VaultProfile;
      await expect(saveVaultProfile(bad)).rejects.toThrow(ZodError);
      const stored = await mockFirestore.collection('VaultProfiles').doc('u1').get();
      expect(stored.exists).toBe(false);
    });

    it('rejects saving a profile with an extra field', async () => {
      const bad = {
        ...validProfile(),
        recoveryKey: 'nope',
      } as unknown as VaultProfile;
      await expect(saveVaultProfile(bad)).rejects.toThrow(ZodError);
    });

    it('throws when reading a malformed stored profile', async () => {
      await mockFirestore
        .collection('VaultProfiles')
        .doc('u1')
        .set({ userId: 'u1', schemaVersion: 99 });
      await expect(getVaultProfile('u1')).rejects.toThrow(ZodError);
    });
  });

  describe('Vault items', () => {
    const vaultKey = randomBytes(VAULT_KEY_LENGTH);

    async function seedVaultDocument(document: VaultItemDocument): Promise<void> {
      await mockFirestore.collection('VaultItems').doc(document.id).set(document);
    }

    async function seedForeignEncrypted(
      name: string,
      value: string,
      userId: string
    ): Promise<string> {
      const otherKey = randomBytes(VAULT_KEY_LENGTH);
      const id = newItemId();
      const encrypted = encryptVaultItem(otherKey, id, 1, name, value);
      await seedVaultDocument({
        id,
        userId,
        ...encrypted,
        algorithm: 'xchacha20-poly1305',
        schemaVersion: 2,
        version: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      return id;
    }

    it('saves an item encrypted and reads it back decrypted', async () => {
      const saved = await saveVaultItem(
        'u1',
        { name: 'secret', value: 'decrypted-value' },
        vaultKey
      );
      expect(saved.version).toBe(1);
      expect(saved.name).toBe('secret');
      expect(saved.value).toBe('decrypted-value');
      expect(saved.timestamp).toBe(saved.updatedAt);

      const stored = await getVaultItemDocument('u1', saved.id);
      expect(stored).not.toBeNull();
      expect(stored?.ciphertext).not.toContain('decrypted-value');
      expect(stored?.userId).toBe('u1');
      expect(stored?.algorithm).toBe('xchacha20-poly1305');
      expect(stored?.schemaVersion).toBe(2);

      const { items, quarantined } = await getVaultItems('u1', vaultKey);
      expect(items).toEqual([saved]);
      expect(quarantined).toEqual([]);
    });

    it('increments the version and preserves creation time on edit', async () => {
      const nowSpy = jest.spyOn(Date, 'now');
      nowSpy.mockReturnValueOnce(1000).mockReturnValueOnce(2000);
      try {
        const created = await saveVaultItem('u1', { name: 'secret', value: 'one' }, vaultKey);
        const edited = await saveVaultItem(
          'u1',
          { id: created.id, name: 'secret', value: 'two' },
          vaultKey
        );
        expect(edited.id).toBe(created.id);
        expect(edited.version).toBe(2);
        expect(edited.value).toBe('two');
        const stored = await getVaultItemDocument('u1', created.id);
        expect(stored?.createdAt).toBe(1000);
        expect(stored?.updatedAt).toBe(2000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('preserves a caller-supplied timestamp for a brand-new item', async () => {
      const saved = await saveVaultItem(
        'u1',
        { name: 'old', value: 'v', timestamp: 500 },
        vaultKey
      );
      expect(saved.timestamp).toBe(500);
      const stored = await getVaultItemDocument('u1', saved.id);
      expect(stored?.createdAt).toBe(500);
      expect(stored?.updatedAt).toBe(500);
    });

    it('stores migratedFrom and preserves it on edit', async () => {
      const saved = await saveVaultItem(
        'u1',
        { name: 'migrated', value: 'v', migratedFrom: 'u1_old' },
        vaultKey
      );
      expect((await getVaultItemDocument('u1', saved.id))?.migratedFrom).toBe('u1_old');
      await saveVaultItem('u1', { id: saved.id, name: 'migrated', value: 'v2' }, vaultKey);
      expect((await getVaultItemDocument('u1', saved.id))?.migratedFrom).toBe('u1_old');
    });

    it('fails closed without a vault key', async () => {
      await expect(saveVaultItem('u1', { name: 'x', value: 'y' }, null)).rejects.toThrow(
        VaultLockedError
      );
      await expect(saveVaultItem('u1', { name: 'x', value: 'y' }, randomBytes(31))).rejects.toThrow(
        VaultLockedError
      );
      await expect(getVaultItems('u1', undefined)).rejects.toThrow(VaultLockedError);
      await expect(restoreFromFirestore('u1', null)).rejects.toThrow(VaultLockedError);
    });

    it('rejects empty names, missing users, and invalid timestamps without writing', async () => {
      await expect(saveVaultItem('u1', { name: '', value: 'y' }, vaultKey)).rejects.toThrow();
      await expect(saveVaultItem('', { name: 'x', value: 'y' }, vaultKey)).rejects.toThrow();
      await expect(
        saveVaultItem('u1', { name: 'x', value: 'y', timestamp: -1 }, vaultKey)
      ).rejects.toThrow();
      const { documents } = await listVaultItemDocuments('u1');
      expect(documents).toEqual([]);
    });

    it('returns items newest first and quarantines undecryptable documents', async () => {
      await saveVaultItem('u1', { name: 'newer', value: 'n', timestamp: 200 }, vaultKey);
      await saveVaultItem('u1', { name: 'older', value: 'o', timestamp: 100 }, vaultKey);
      const foreignId = await seedForeignEncrypted('foreign', 'secret', 'u1');
      const { items, quarantined } = await getVaultItems('u1', vaultKey);
      expect(items.map((item) => item.name)).toEqual(['newer', 'older']);
      expect(quarantined).toEqual([
        expect.objectContaining({ legacyDocId: foreignId, reason: 'undecryptable' }),
      ]);
    });

    it('quarantines malformed documents in reads and restore reports', async () => {
      await saveVaultItem('u1', { name: 'good', value: 'v' }, vaultKey);
      await mockFirestore
        .collection('VaultItems')
        .doc('bad-doc')
        .set({ userId: 'u1', ciphertext: 'x' });
      const { items, quarantined } = await getVaultItems('u1', vaultKey);
      expect(items.map((item) => item.name)).toEqual(['good']);
      expect(quarantined).toEqual([
        expect.objectContaining({ legacyDocId: 'bad-doc', reason: 'malformed-document' }),
      ]);

      const report = await restoreFromFirestore('u1', vaultKey);
      expect(report.firestoreTotal).toBe(2);
      expect(report.decrypted).toBe(1);
      expect(report.quarantined).toBe(1);
      expect(report.items.map((item) => item.name)).toEqual(['good']);
      expect(report.quarantinedItems.map((record) => [record.legacyDocId, record.reason])).toEqual([
        ['bad-doc', 'malformed-document'],
      ]);
    });

    it('restoreFromFirestore reports counts with no quarantine when all decrypt', async () => {
      await saveVaultItem('u1', { name: 'a', value: '1' }, vaultKey);
      await saveVaultItem('u1', { name: 'b', value: '2' }, vaultKey);
      const report = await restoreFromFirestore('u1', vaultKey);
      expect(report.firestoreTotal).toBe(2);
      expect(report.decrypted).toBe(2);
      expect(report.quarantined).toBe(0);
      expect(report.quarantinedItems).toEqual([]);
    });

    it('getVaultItemDocument returns null for missing, foreign, and malformed docs', async () => {
      const saved = await saveVaultItem('u1', { name: 'mine', value: 'v' }, vaultKey);
      await expect(getVaultItemDocument('u1', 'missing')).resolves.toBeNull();
      await expect(getVaultItemDocument('u2', saved.id)).resolves.toBeNull();
      await mockFirestore
        .collection('VaultItems')
        .doc('bad-doc')
        .set({ userId: 'u1', ciphertext: 'x' });
      await expect(getVaultItemDocument('u1', 'bad-doc')).resolves.toBeNull();
    });

    it('listVaultItemDocuments separates documents from malformed ids', async () => {
      await saveVaultItem('u1', { name: 'good', value: 'v' }, vaultKey);
      await mockFirestore
        .collection('VaultItems')
        .doc('bad-doc')
        .set({ userId: 'u1', ciphertext: 'x' });
      const { documents, malformedDocIds } = await listVaultItemDocuments('u1');
      expect(documents.map((document) => document.id)).toHaveLength(1);
      expect(malformedDocIds).toEqual(['bad-doc']);
    });

    it('removeVaultItem deletes only the caller’s item', async () => {
      const mine = await saveVaultItem('u1', { name: 'mine', value: 'v' }, vaultKey);
      const foreignId = await seedForeignEncrypted('theirs', 'secret', 'u2');
      await removeVaultItem('u1', mine.id);
      await expect(getVaultItemDocument('u1', mine.id)).resolves.toBeNull();
      await removeVaultItem('u1', foreignId);
      await expect(getVaultItemDocument('u2', foreignId)).resolves.not.toBeNull();
      await removeVaultItem('u1', 'missing');
    });

    it('deleteVaultItems deletes only the caller’s items and counts them', async () => {
      await saveVaultItem('u1', { name: 'a', value: '1' }, vaultKey);
      await saveVaultItem('u1', { name: 'b', value: '2' }, vaultKey);
      await saveVaultItem('u2', { name: 'c', value: '3' }, vaultKey);
      expect(await deleteVaultItems('u1')).toBe(2);
      expect(await getVaultItems('u1', vaultKey)).toEqual({ items: [], quarantined: [] });
      expect((await getVaultItems('u2', vaultKey)).items).toHaveLength(1);
      expect(await deleteVaultItems('u1')).toBe(0);
    });

    it('filterVaultItems searches decrypted names client-side', async () => {
      const items = [
        {
          id: '1',
          name: 'National Insurance',
          value: 'x',
          timestamp: 1,
          userId: 'u1',
          version: 1,
          updatedAt: 1,
        },
        {
          id: '2',
          name: 'Passport',
          value: 'y',
          timestamp: 1,
          userId: 'u1',
          version: 1,
          updatedAt: 1,
        },
      ];
      expect(filterVaultItems(items, null)).toEqual(items);
      expect(filterVaultItems(items, '  ')).toEqual(items);
      expect(filterVaultItems(items, 'NAT')).toEqual([items[0]]);
      expect(filterVaultItems(items, 'pass')).toEqual([items[1]]);
      expect(filterVaultItems(items, 'zzz')).toEqual([]);
    });
  });

  describe('mergeVaultSnapshot', () => {
    const vaultKey = randomBytes(VAULT_KEY_LENGTH);
    const otherKey = randomBytes(VAULT_KEY_LENGTH);

    function vaultDocument(
      id: string,
      userId: string,
      name: string,
      value: string,
      key: Uint8Array,
      version = 1,
      updatedAt = 1
    ): VaultItemDocument {
      const encrypted = encryptVaultItem(key, id, version, name, value);
      return {
        id,
        userId,
        ...encrypted,
        algorithm: 'xchacha20-poly1305',
        schemaVersion: 2,
        version,
        createdAt: updatedAt,
        updatedAt,
      };
    }

    function raw(document: VaultItemDocument) {
      return { id: document.id, data: () => document };
    }

    it('keeps the newest version and never regresses to an older one', async () => {
      const id = newItemId();
      const old = vaultDocument(id, 'u1', 'name', 'old', vaultKey, 1, 100);
      const newer = vaultDocument(id, 'u1', 'name', 'new', vaultKey, 2, 200);
      const result = await mergeVaultSnapshot('u1', vaultKey, [raw(old), raw(newer)]);
      expect(result.items).toEqual([expect.objectContaining({ id, value: 'new', version: 2 })]);
      const regressed = await mergeVaultSnapshot('u1', vaultKey, [raw(newer), raw(old)]);
      expect(regressed.items).toEqual([expect.objectContaining({ id, value: 'new', version: 2 })]);
    });

    it('breaks same-version ties by updatedAt', async () => {
      const id = newItemId();
      const first = vaultDocument(id, 'u1', 'name', 'first', vaultKey, 1, 100);
      const second = vaultDocument(id, 'u1', 'name', 'second', vaultKey, 1, 200);
      const result = await mergeVaultSnapshot('u1', vaultKey, [raw(first), raw(second)]);
      expect(result.items).toEqual([expect.objectContaining({ value: 'second' })]);
    });

    it('quarantines foreign documents and keeps the rest', async () => {
      const mine = vaultDocument(newItemId(), 'u1', 'mine', 'v', vaultKey);
      const foreign = vaultDocument(newItemId(), 'u2', 'theirs', 'v', vaultKey);
      const result = await mergeVaultSnapshot('u1', vaultKey, [raw(mine), raw(foreign)]);
      expect(result.items.map((item) => item.name)).toEqual(['mine']);
      expect(result.quarantined).toEqual([
        expect.objectContaining({ legacyDocId: foreign.id, reason: 'owner-mismatch' }),
      ]);
    });

    it('quarantines malformed documents once each', async () => {
      const bad = { id: 'bad-doc', data: () => ({ userId: 'u1', ciphertext: 'x' }) };
      const result = await mergeVaultSnapshot('u1', vaultKey, [bad, bad]);
      expect(result.items).toEqual([]);
      expect(result.quarantined).toEqual([
        expect.objectContaining({ legacyDocId: 'bad-doc', reason: 'malformed-document' }),
      ]);
    });

    it('quarantines undecryptable documents and keeps the rest', async () => {
      const good = vaultDocument(newItemId(), 'u1', 'good', 'v', vaultKey);
      const bad = vaultDocument(newItemId(), 'u1', 'bad', 'v', otherKey);
      const result = await mergeVaultSnapshot('u1', vaultKey, [raw(good), raw(bad)]);
      expect(result.items.map((item) => item.name)).toEqual(['good']);
      expect(result.quarantined).toEqual([
        expect.objectContaining({ legacyDocId: bad.id, reason: 'undecryptable' }),
      ]);
    });

    it('fails closed without a vault key', async () => {
      await expect(mergeVaultSnapshot('u1', null, [])).rejects.toThrow(VaultLockedError);
    });
  });

  describe('subscribeToVaultItems', () => {
    const vaultKey = randomBytes(VAULT_KEY_LENGTH);
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    it('delivers snapshots after saves and edits, then stops on unsubscribe', async () => {
      const seen: string[][] = [];
      const unsubscribe = subscribeToVaultItems('u1', vaultKey, ({ items }) => {
        seen.push(items.map((item) => `${item.name}:${item.value}`));
      });
      await flush();
      expect(seen).toEqual([[]]);

      const saved = await saveVaultItem('u1', { name: 'one', value: '1' }, vaultKey);
      await flush();
      expect(seen).toEqual([[], ['one:1']]);

      await saveVaultItem('u1', { id: saved.id, name: 'one', value: '2' }, vaultKey);
      await flush();
      expect(seen).toEqual([[], ['one:1'], ['one:2']]);

      unsubscribe();
      await saveVaultItem('u1', { name: 'two', value: '2' }, vaultKey);
      await flush();
      expect(seen).toHaveLength(3);
    });

    it('throws synchronously without a vault key', () => {
      expect(() => subscribeToVaultItems('u1', null, () => {})).toThrow(VaultLockedError);
    });
  });

  describe('Offline persistent cache', () => {
    it('requests persistence once when the SDK exposes settings', async () => {
      const settings = jest.fn().mockResolvedValue(undefined);
      const client = { settings } as unknown as StorageFirestore;
      await expect(enableOfflinePersistence(client)).resolves.toBe(true);
      expect(settings).toHaveBeenCalledWith({ persistence: true });
      expect(isOfflineCacheEnabled(client)).toBe(true);
      await expect(enableOfflinePersistence(client)).resolves.toBe(true);
      expect(settings).toHaveBeenCalledTimes(1);
    });

    it('reports false when the SDK does not expose settings', async () => {
      const client = {} as unknown as StorageFirestore;
      await expect(enableOfflinePersistence(client)).resolves.toBe(false);
      expect(isOfflineCacheEnabled(client)).toBe(false);
    });

    it('reports false when settings rejects', async () => {
      const settings = jest.fn().mockRejectedValue(new Error('already started'));
      const client = { settings } as unknown as StorageFirestore;
      await expect(enableOfflinePersistence(client)).resolves.toBe(false);
      expect(isOfflineCacheEnabled(client)).toBe(false);
    });

    it('reports false for the mock Firestore client without settings', async () => {
      await expect(enableOfflinePersistence()).resolves.toBe(false);
      expect(isOfflineCacheEnabled()).toBe(false);
    });
  });

  describe('shouldUseFirebaseEmulator', () => {
    it('uses the emulator when the flag is on and the device is virtual', () => {
      expect(shouldUseFirebaseEmulator('true', false)).toBe(true);
    });

    it('never uses the emulator on a physical device, even with the flag on', () => {
      expect(shouldUseFirebaseEmulator('true', true)).toBe(false);
    });

    it('never uses the emulator when the flag is off or missing', () => {
      expect(shouldUseFirebaseEmulator('false', false)).toBe(false);
      expect(shouldUseFirebaseEmulator(undefined, false)).toBe(false);
      expect(shouldUseFirebaseEmulator('false', true)).toBe(false);
    });
  });

  describe('Legacy migration sources', () => {
    it('returns raw Firestore documents and AsyncStorage entries without decrypting or writing', async () => {
      const legacyDoc = {
        name: 'legacy',
        value: '!!!not-base64!!!',
        timestamp: 1,
        userId: 'u1',
        encrypted: true,
      };
      await mockFirestore.collection('Items').doc('u1_legacy').set(legacyDoc);
      const localRaw = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue(['_ali_local', 'other']);
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_local', localRaw]]);

      const sources = await listLegacySources('u1');

      expect(sources).toEqual([
        { sourceId: 'u1_legacy', kind: 'firestore', record: legacyDoc },
        { sourceId: '_ali_local', kind: 'local', record: localRaw },
      ]);
      expect(AsyncStorage.multiGet).toHaveBeenCalledWith(['_ali_local']);
      expect(AsyncStorage.multiRemove).not.toHaveBeenCalled();
      expect(AsyncStorage.setItem).not.toHaveBeenCalled();
      const untouched = await mockFirestore.collection('Items').doc('u1_legacy').get();
      expect(untouched.data()).toEqual(legacyDoc);
    });

    it('decodes a base64-encoded local entry that holds valid UTF-8', async () => {
      const decoded = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      const encoded = Buffer.from(decoded, 'utf8').toString('base64');
      (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue(['_ali_enc']);
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_enc', encoded]]);

      const sources = await listLegacyLocalSources();

      expect(sources).toEqual([{ sourceId: '_ali_enc', kind: 'local', record: decoded }]);
      expect(AsyncStorage.multiRemove).not.toHaveBeenCalled();
      expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    });

    it('leaves a base64-shaped local entry as stored when it is not valid UTF-8', async () => {
      const raw = Buffer.from([0xff, 0xfe, 0xfd]).toString('base64');
      (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue(['_ali_bin']);
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_bin', raw]]);

      const sources = await listLegacyLocalSources();

      expect(sources).toEqual([{ sourceId: '_ali_bin', kind: 'local', record: raw }]);
    });

    it('leaves a plain JSON local entry untouched', async () => {
      const raw = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue(['_ali_plain']);
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_plain', raw]]);

      const sources = await listLegacyLocalSources();

      expect(sources).toEqual([{ sourceId: '_ali_plain', kind: 'local', record: raw }]);
    });
  });

  describe('removeLegacySource', () => {
    it('deletes a Firestore remnant that still holds the listed record', async () => {
      const record = { name: 'legacy', value: 'abc', timestamp: 1, userId: 'u1', encrypted: false };
      await mockFirestore.collection('Items').doc('u1_legacy').set(record);
      await removeLegacySource({ sourceId: 'u1_legacy', kind: 'firestore', record });
      const gone = await mockFirestore.collection('Items').doc('u1_legacy').get();
      expect(gone.exists).toBe(false);
    });

    it('leaves a Firestore remnant whose content changed since listing', async () => {
      const record = { name: 'legacy', value: 'abc', timestamp: 1, userId: 'u1', encrypted: false };
      await mockFirestore.collection('Items').doc('u1_legacy').set(record);
      await mockFirestore
        .collection('Items')
        .doc('u1_legacy')
        .set({ ...record, value: 'new-value' });
      await removeLegacySource({ sourceId: 'u1_legacy', kind: 'firestore', record });
      const kept = await mockFirestore.collection('Items').doc('u1_legacy').get();
      expect(kept.exists).toBe(true);
      expect(kept.data()?.value).toBe('new-value');
    });

    it('does nothing when the Firestore remnant is already gone', async () => {
      const record = { name: 'legacy', value: 'abc', timestamp: 1, userId: 'u1', encrypted: false };
      await expect(
        removeLegacySource({ sourceId: 'u1_missing', kind: 'firestore', record })
      ).resolves.toBeUndefined();
    });

    it('removes a local entry that still holds the listed raw string', async () => {
      const raw = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_local', raw]]);
      await removeLegacySource({ sourceId: '_ali_local', kind: 'local', record: raw });
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('_ali_local');
    });

    it('leaves a local entry whose raw string changed since listing', async () => {
      const raw = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([
        ['_ali_local', JSON.stringify({ name: 'local', value: 'changed', timestamp: 1 })],
      ]);
      await removeLegacySource({ sourceId: '_ali_local', kind: 'local', record: raw });
      expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    });

    it('removes a base64-stored local remnant listed in decoded form', async () => {
      const decoded = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      const encoded = Buffer.from(decoded, 'utf8').toString('base64');
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_enc', encoded]]);
      await removeLegacySource({ sourceId: '_ali_enc', kind: 'local', record: decoded });
      expect(AsyncStorage.removeItem).toHaveBeenCalledWith('_ali_enc');
    });

    it('leaves a base64-stored local entry whose content changed since listing', async () => {
      const decoded = JSON.stringify({ name: 'local', value: 'v', timestamp: 1 });
      const other = Buffer.from(
        JSON.stringify({ name: 'local', value: 'other', timestamp: 1 }),
        'utf8'
      ).toString('base64');
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_enc', other]]);
      await removeLegacySource({ sourceId: '_ali_enc', kind: 'local', record: decoded });
      expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    });

    it('does nothing when the local entry is already gone', async () => {
      (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([['_ali_local', null]]);
      await expect(
        removeLegacySource({ sourceId: '_ali_local', kind: 'local', record: 'raw' })
      ).resolves.toBeUndefined();
      expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    });
  });
});
