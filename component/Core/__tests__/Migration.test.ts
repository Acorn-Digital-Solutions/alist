import AsyncStorage from '@react-native-async-storage/async-storage';
import { generateAndStoreKeys } from '../LegacyCrypto';
import { MockFirestore } from '../MockFirestore';
import {
  getVaultItems,
  resetFirestoreClientForTesting,
  setFirestoreClientForTesting,
  type SaveVaultItemInput,
} from '../Storage';
import {
  decryptVaultItem,
  encryptVaultItem,
  newItemId,
  randomBytes,
  VAULT_KEY_LENGTH,
} from '../VaultCrypto';
import {
  migrateLegacyItems,
  runMigration,
  type LegacySourceItem,
  type MigrationDeps,
} from '../Migration';
import type { AListItem, VaultItemDocument } from '../DataModel';
import { decrypt as decryptLegacy } from '../LegacyCrypto';
import {
  corruptBase64Record,
  duplicateRecords,
  foreignKeyRecord,
  legacyDocId,
  missingTimestampRecord,
  plaintextRecord,
  rsaEncryptedRecord,
} from '../LegacyCorpus';

const USER_ID = 'u1';

describe('runMigration integration: old RSA encryption to the vault', () => {
  let mockFirestore: MockFirestore;
  let vaultKey: Uint8Array;

  beforeAll(async () => {
    await generateAndStoreKeys(true);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockFirestore = new MockFirestore();
    setFirestoreClientForTesting(mockFirestore as never);
    vaultKey = randomBytes(VAULT_KEY_LENGTH);
    (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue([]);
    (AsyncStorage.multiGet as jest.Mock).mockResolvedValue([]);
  });

  afterAll(() => {
    resetFirestoreClientForTesting();
  });

  it('migrates two items created with the old encryption method and verifies key and value', async () => {
    // Two items created exactly the way the old app stored them: RSA
    // ciphertext produced by the legacy Security.encrypt path, under
    // content-derived document IDs.
    const first = await rsaEncryptedRecord('Email account', 'email-secret-1', USER_ID, 100);
    const second = await rsaEncryptedRecord('Bank login', 'bank, "vault" secret', USER_ID, 200);
    await mockFirestore.collection('Items').doc(legacyDocId(USER_ID, 'Email account')).set(first);
    await mockFirestore.collection('Items').doc(legacyDocId(USER_ID, 'Bank login')).set(second);

    const report = await runMigration(USER_ID, vaultKey);

    expect(report).toEqual({
      legacyTotal: 2,
      migrated: 2,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });

    const { items } = await getVaultItems(USER_ID, vaultKey);
    expect(items).toHaveLength(2);
    expect(items.map((item) => [item.name, item.value])).toEqual(
      expect.arrayContaining([
        ['Email account', 'email-secret-1'],
        ['Bank login', 'bank, "vault" secret'],
      ])
    );

    // Each successfully migrated remnant is deleted, so a later
    // run does not list it again.
    const goneFirst = await mockFirestore
      .collection('Items')
      .doc(legacyDocId(USER_ID, 'Email account'))
      .get();
    expect(goneFirst.exists).toBe(false);
    const goneSecond = await mockFirestore
      .collection('Items')
      .doc(legacyDocId(USER_ID, 'Bank login'))
      .get();
    expect(goneSecond.exists).toBe(false);

    // Re-running the migration (kill/restart) finds no legacy
    // sources left and migrates nothing twice.
    const rerun = await runMigration(USER_ID, vaultKey);
    expect(rerun).toEqual({
      legacyTotal: 0,
      migrated: 0,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });
    const afterRerun = await getVaultItems(USER_ID, vaultKey);
    expect(afterRerun.items).toHaveLength(2);
  });

  it('migrates a base64-encoded local entry through the real readers', async () => {
    // The old app stored some `_ali_` entries base64-encoded (never
    // encrypted). The listing decodes the envelope, the job migrates
    // the item, and the guarded remover deletes the encoded remnant.
    const decoded = JSON.stringify({
      name: 'local-enc',
      value: 'enc-value',
      timestamp: 100,
      userId: USER_ID,
    });
    const envelope = Buffer.from(decoded, 'utf8').toString('base64');
    (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue(['_ali_enc']);
    (AsyncStorage.multiGet as jest.Mock).mockImplementation(async (keys: string[]) =>
      keys.map((key) => [key, envelope])
    );

    const report = await runMigration(USER_ID, vaultKey);

    expect(report).toEqual({
      legacyTotal: 1,
      migrated: 1,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });
    const { items } = await getVaultItems(USER_ID, vaultKey);
    expect(items.map((item) => [item.name, item.value])).toEqual([['local-enc', 'enc-value']]);
    expect(AsyncStorage.removeItem).toHaveBeenCalledWith('_ali_enc');

    // A rerun after the remnant is gone lists nothing and migrates
    // nothing twice (the mock key store now drops the deleted key).
    (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue([]);
    const rerun = await runMigration(USER_ID, vaultKey);
    expect(rerun.legacyTotal).toBe(0);
    expect(rerun.migrated).toBe(0);
  });
});

describe('migrateLegacyItems with a fake store', () => {
  const vaultKey = randomBytes(VAULT_KEY_LENGTH);

  beforeAll(async () => {
    await generateAndStoreKeys(true);
  });

  function firestoreSource(id: string, record: Record<string, unknown>): LegacySourceItem {
    return { sourceId: id, kind: 'firestore', record };
  }

  function localSource(key: string, raw: string | null): LegacySourceItem {
    return { sourceId: key, kind: 'local', record: raw };
  }

  function makeFakeDeps(
    sources: LegacySourceItem[],
    options: {
      hasKeys?: boolean;
      hasKeysError?: boolean;
      vaultDocs?: VaultItemDocument[];
      failSave?: boolean;
      failRemoveLegacy?: boolean;
      decrypt?: (ciphertext: string) => Promise<string>;
    } = {}
  ): {
    deps: MigrationDeps;
    store: Map<string, VaultItemDocument>;
    removed: string[];
    removedLegacy: string[];
  } {
    const store = new Map<string, VaultItemDocument>();
    for (const doc of options.vaultDocs ?? []) {
      store.set(doc.id, doc);
    }
    const removed: string[] = [];
    const removedLegacy: string[] = [];
    const buildDocument = (input: SaveVaultItemInput): VaultItemDocument => {
      const id = newItemId();
      const encrypted = encryptVaultItem(vaultKey, id, 1, input.name, input.value);
      return {
        id,
        userId: USER_ID,
        ...encrypted,
        algorithm: 'xchacha20-poly1305',
        schemaVersion: 2,
        version: 1,
        createdAt: input.timestamp ?? 1,
        updatedAt: input.timestamp ?? 1,
        ...(input.migratedFrom !== undefined ? { migratedFrom: input.migratedFrom } : {}),
      };
    };
    const deps: MigrationDeps = {
      listLegacySources: async () => sources,
      hasLegacyKeys: async () => {
        if (options.hasKeysError) {
          throw new Error('key store unavailable');
        }
        return options.hasKeys ?? true;
      },
      listVaultItemDocuments: async () => ({
        documents: [...store.values()],
        malformedDocIds: [],
      }),
      decryptLegacyValue: options.decrypt ?? decryptLegacy,
      saveVaultItem: async (input: SaveVaultItemInput) => {
        if (options.failSave) {
          throw new Error('save unavailable');
        }
        const document = buildDocument(input);
        store.set(document.id, document);
        const decrypted = decryptVaultItem(vaultKey, document);
        return {
          id: document.id,
          name: decrypted.name,
          value: decrypted.value,
          timestamp: document.updatedAt,
          userId: USER_ID,
          version: document.version,
          updatedAt: document.updatedAt,
        };
      },
      getVaultItemDocument: async (id: string) => store.get(id) ?? null,
      removeVaultItem: async (id: string) => {
        store.delete(id);
        removed.push(id);
      },
      removeLegacySource: async (source: LegacySourceItem) => {
        removedLegacy.push(source.sourceId);
        if (options.failRemoveLegacy) {
          throw new Error('remnant delete unavailable');
        }
      },
      decryptVaultItem: (document: VaultItemDocument) => decryptVaultItem(vaultKey, document),
    };
    return { deps, store, removed, removedLegacy };
  }

  function assertAccounting(report: {
    legacyTotal: number;
    migrated: number;
    quarantined: number;
    pending: number;
  }): void {
    expect(report.migrated + report.quarantined + report.pending).toBe(report.legacyTotal);
  }

  it('migrates plaintext and RSA items, counting duplicates as separate items', async () => {
    const encrypted = await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100);
    const plain = plaintextRecord('plain', 'plain-value', USER_ID, 200);
    const duplicates = duplicateRecords('dup', 'same', USER_ID, 300);
    const stripSourceDocId = (record: Record<string, unknown>): Record<string, unknown> => {
      const { sourceDocId: _sourceDocId, ...rest } = record;
      return rest;
    };
    const sources = [
      firestoreSource(legacyDocId(USER_ID, 'secret'), encrypted),
      firestoreSource(legacyDocId(USER_ID, 'plain'), plain),
      firestoreSource(
        duplicates[0]?.sourceDocId as string,
        stripSourceDocId(duplicates[0] as Record<string, unknown>)
      ),
      firestoreSource(
        duplicates[1]?.sourceDocId as string,
        stripSourceDocId(duplicates[1] as Record<string, unknown>)
      ),
    ];
    const { deps, store, removedLegacy } = makeFakeDeps(sources);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report).toEqual({
      legacyTotal: 4,
      migrated: 4,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });
    assertAccounting(report);
    expect(store.size).toBe(4);
    const values = [...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value);
    expect(values.sort()).toEqual(['plain-value', 'rsa-value', 'same', 'same']);
    // Every migrated source's remnant is removed, duplicates included.
    expect(removedLegacy.sort()).toEqual(
      [
        legacyDocId(USER_ID, 'secret'),
        legacyDocId(USER_ID, 'plain'),
        duplicates[0]?.sourceDocId,
        duplicates[1]?.sourceDocId,
      ].sort()
    );
  });

  it('quarantines corrupt and foreign-key items without hiding the rest, and migrates items missing a timestamp', async () => {
    const good = await rsaEncryptedRecord('good', 'good-value', USER_ID, 100);
    const corrupt = corruptBase64Record('corrupt', USER_ID, 100);
    const missing = missingTimestampRecord('missing', 'v', USER_ID);
    const foreign = await foreignKeyRecord('foreign', 'secret', USER_ID, 100);
    const sources = [
      firestoreSource(legacyDocId(USER_ID, 'good'), good),
      firestoreSource(legacyDocId(USER_ID, 'corrupt'), corrupt),
      firestoreSource(legacyDocId(USER_ID, 'missing'), missing),
      firestoreSource(legacyDocId(USER_ID, 'foreign'), foreign),
    ];
    const { deps, store, removedLegacy } = makeFakeDeps(sources);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.legacyTotal).toBe(4);
    expect(report.migrated).toBe(2);
    expect(report.quarantined).toBe(2);
    expect(report.pending).toBe(0);
    assertAccounting(report);
    expect(report.quarantinedItems.map((item) => item.reason).sort()).toEqual([
      'malformed-document',
      'undecryptable',
    ]);
    expect(report.quarantinedItems.every((item) => item.legacyDocId !== '')).toBe(true);
    // The missing-timestamp item migrates with a fallback timestamp
    // and its remnant is removed, like the good item's.
    const migratedValues = [...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value);
    expect(migratedValues.sort()).toEqual(['good-value', 'v']);
    expect(removedLegacy.sort()).toEqual(
      [legacyDocId(USER_ID, 'good'), legacyDocId(USER_ID, 'missing')].sort()
    );
  });

  it('migrates legacy documents with unknown extra fields and without the encrypted flag', async () => {
    const plain = plaintextRecord('plain', 'plain-value', USER_ID, 200);
    delete plain.encrypted;
    const withExtra = {
      ...plaintextRecord('extra', 'extra-value', USER_ID, 300),
      unexpectedField: 'ignored',
      anotherOne: 42,
    };
    const sources = [
      firestoreSource(legacyDocId(USER_ID, 'plain'), plain),
      firestoreSource(legacyDocId(USER_ID, 'extra'), withExtra),
    ];
    const { deps, store, removedLegacy } = makeFakeDeps(sources);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report).toEqual({
      legacyTotal: 2,
      migrated: 2,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });
    assertAccounting(report);
    expect(store.size).toBe(2);
    expect(removedLegacy.sort()).toEqual(
      [legacyDocId(USER_ID, 'plain'), legacyDocId(USER_ID, 'extra')].sort()
    );
  });

  it('decodes a short flag-less base64-shaped value as plain base64, not ciphertext', async () => {
    // Pre-flag documents stored plain values base64-encoded (see the
    // production logs behind the master decoding fix). At 14 decoded
    // bytes this cannot be RSA ciphertext under any key size used,
    // so it migrates as the decoded plaintext.
    const record = plaintextRecord(
      'shaped',
      Buffer.from('not-ciphertext').toString('base64'),
      USER_ID,
      100
    );
    delete record.encrypted;
    const { deps, store, removedLegacy } = makeFakeDeps([
      firestoreSource(legacyDocId(USER_ID, 'shaped'), record),
    ]);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(1);
    expect(report.quarantined).toBe(0);
    expect(report.pending).toBe(0);
    assertAccounting(report);
    expect(store.size).toBe(1);
    expect([...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value)).toEqual([
      'not-ciphertext',
    ]);
    expect(removedLegacy).toEqual([legacyDocId(USER_ID, 'shaped')]);
  });

  it('decodes a short base64 value flagged encrypted:false', async () => {
    const record = plaintextRecord(
      'legacy',
      Buffer.from('plain-value').toString('base64'),
      USER_ID,
      100
    );
    const { deps, store } = makeFakeDeps([firestoreSource(legacyDocId(USER_ID, 'legacy'), record)]);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(1);
    expect([...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value)).toEqual([
      'plain-value',
    ]);
  });

  it('decodes a flag-less base64 value of 63 decoded bytes and quarantines one of 64', async () => {
    // The RSA-ciphertext floor is 64 decoded bytes (512-bit key).
    // 63 bytes cannot be ciphertext and decode as plaintext; 64
    // bytes take the RSA path and quarantine when decryption fails.
    const shortRecord = plaintextRecord(
      'short63',
      Buffer.from('a'.repeat(63)).toString('base64'),
      USER_ID,
      100
    );
    delete shortRecord.encrypted;
    const longRecord = plaintextRecord(
      'long64',
      Buffer.from('a'.repeat(64)).toString('base64'),
      USER_ID,
      100
    );
    delete longRecord.encrypted;
    const { deps, store } = makeFakeDeps([
      firestoreSource(legacyDocId(USER_ID, 'short63'), shortRecord),
      firestoreSource(legacyDocId(USER_ID, 'long64'), longRecord),
    ]);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(1);
    expect(report.quarantined).toBe(1);
    expect(report.quarantinedItems[0]?.reason).toBe('undecryptable');
    expect([...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value)).toEqual([
      'a'.repeat(63),
    ]);
  });

  it('does not base64-decode local entries, even when the value is base64-shaped', async () => {
    const stored = Buffer.from('local-secret').toString('base64');
    const { deps, store } = makeFakeDeps([
      localSource(
        '_ali_local',
        JSON.stringify({ name: 'local', value: stored, timestamp: 100, userId: USER_ID })
      ),
    ]);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(1);
    expect([...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value)).toEqual([
      stored,
    ]);
  });

  it('treats a base64 envelope passed straight to the job as malformed, not plaintext', async () => {
    // The job itself never decodes envelopes: decoding happens in the
    // Storage listing. An undecodable-input guard for the raw form.
    const envelope = Buffer.from(
      JSON.stringify({ name: 'local-enc', value: 'enc-value', timestamp: 100, userId: USER_ID }),
      'utf8'
    ).toString('base64');
    const { deps } = makeFakeDeps([localSource('_ali_enc', envelope)]);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.quarantined).toBe(1);
    expect(report.quarantinedItems[0]?.reason).toBe('malformed-legacy-entry');
    assertAccounting(report);
  });

  it('still treats a long flag-less base64-shaped value as RSA ciphertext', async () => {
    // 100 decoded bytes is at least 512-bit ciphertext size, so it
    // takes the RSA path and quarantines when decryption fails —
    // never guess-decoded as plaintext.
    const record = plaintextRecord(
      'long-shaped',
      Buffer.from('x'.repeat(100)).toString('base64'),
      USER_ID,
      100
    );
    delete record.encrypted;
    const { deps, store, removedLegacy } = makeFakeDeps([
      firestoreSource(legacyDocId(USER_ID, 'long-shaped'), record),
    ]);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(0);
    expect(report.quarantined).toBe(1);
    expect(report.pending).toBe(0);
    expect(report.quarantinedItems[0]?.reason).toBe('undecryptable');
    expect(store.size).toBe(0);
    expect(removedLegacy).toEqual([]);
  });

  it('logs the quarantine reason and failing fields, never values', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nameless: Record<string, unknown> = {
        value: 'v',
        timestamp: 1,
        userId: USER_ID,
        encrypted: false,
      };
      const foreign = await foreignKeyRecord('foreign', 'secret', USER_ID, 100);
      const { deps } = makeFakeDeps([
        firestoreSource(legacyDocId(USER_ID, 'nameless'), nameless),
        firestoreSource(legacyDocId(USER_ID, 'foreign'), foreign),
      ]);
      const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
      expect(report.quarantined).toBe(2);
      const warned = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
      expect(warned).toContain('malformed-document');
      expect(warned).toContain('name');
      expect(warned).toContain('undecryptable');
      expect(warned).not.toContain('secret');
    } finally {
      warn.mockRestore();
    }
  });

  it('migrates local entries, quarantines malformed JSON and foreign owners, and attributes ownerless entries', async () => {
    const localPlain: AListItem = {
      name: 'local-plain',
      value: 'local-value',
      timestamp: 100,
      userId: USER_ID,
      encrypted: false,
    };
    const sources = [
      localSource('_ali_local-plain', JSON.stringify(localPlain)),
      localSource('_ali_broken', '{not json'),
      localSource(
        '_ali_other',
        JSON.stringify({ name: 'other', value: 'v', timestamp: 100, userId: 'u2' })
      ),
      localSource(
        '_ali_ownerless',
        JSON.stringify({ name: 'ownerless', value: 'v', timestamp: 100 })
      ),
    ];
    const { deps, store } = makeFakeDeps(sources);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.legacyTotal).toBe(4);
    expect(report.migrated).toBe(2);
    expect(report.quarantined).toBe(2);
    expect(report.pending).toBe(0);
    assertAccounting(report);
    expect(report.quarantinedItems.map((item) => item.reason).sort()).toEqual([
      'malformed-legacy-entry',
      'owner-mismatch',
    ]);
    expect(store.size).toBe(2);
  });

  it('quarantines ciphertext without keys, migrates plaintext, and never attempts a decrypt', async () => {
    const encrypted = await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100);
    const plain = plaintextRecord('plain', 'plain-value', USER_ID, 200);
    let decryptCalls = 0;
    const { deps, store } = makeFakeDeps(
      [
        firestoreSource(legacyDocId(USER_ID, 'secret'), encrypted),
        firestoreSource(legacyDocId(USER_ID, 'plain'), plain),
      ],
      {
        hasKeys: false,
        decrypt: async () => {
          decryptCalls += 1;
          throw new Error('decrypt must not run without keys');
        },
      }
    );
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.legacyTotal).toBe(2);
    expect(report.migrated).toBe(1);
    expect(report.quarantined).toBe(1);
    // Pending must reach zero: nothing here can succeed on a retry.
    expect(report.pending).toBe(0);
    assertAccounting(report);
    expect(report.quarantinedItems.map((item) => item.reason)).toEqual(['undecryptable']);
    expect(decryptCalls).toBe(0);
    expect(store.size).toBe(1);
    const migrated = [...store.values()].map((doc) => decryptVaultItem(vaultKey, doc).value);
    expect(migrated).toEqual(['plain-value']);
  });

  it('counts already-migrated sources as migrated on a device without legacy keys', async () => {
    const record = await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100);
    const sourceId = legacyDocId(USER_ID, 'secret');
    const existingId = newItemId();
    const encrypted = encryptVaultItem(vaultKey, existingId, 1, 'secret', 'rsa-value');
    const existing = {
      id: existingId,
      userId: USER_ID,
      ...encrypted,
      algorithm: 'xchacha20-poly1305',
      schemaVersion: 2,
      version: 1,
      createdAt: 100,
      updatedAt: 100,
      migratedFrom: sourceId,
    } as VaultItemDocument;
    const { deps, store } = makeFakeDeps([firestoreSource(sourceId, record)], {
      hasKeys: false,
      vaultDocs: [existing],
    });
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report).toEqual({
      legacyTotal: 1,
      migrated: 1,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });
    expect(store.size).toBe(1);
  });

  it('keeps deduped items migrated and the rest pending when the key check throws', async () => {
    const record = await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100);
    const sourceId = legacyDocId(USER_ID, 'secret');
    const existingId = newItemId();
    const encrypted = encryptVaultItem(vaultKey, existingId, 1, 'secret', 'rsa-value');
    const existing = {
      id: existingId,
      userId: USER_ID,
      ...encrypted,
      algorithm: 'xchacha20-poly1305',
      schemaVersion: 2,
      version: 1,
      createdAt: 100,
      updatedAt: 100,
      migratedFrom: sourceId,
    } as VaultItemDocument;
    const fresh = await rsaEncryptedRecord('fresh', 'fresh-value', USER_ID, 200);
    const { deps, store } = makeFakeDeps(
      [firestoreSource(sourceId, record), firestoreSource(legacyDocId(USER_ID, 'fresh'), fresh)],
      { hasKeysError: true, vaultDocs: [existing] }
    );
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.legacyTotal).toBe(2);
    expect(report.migrated).toBe(1);
    expect(report.quarantined).toBe(0);
    expect(report.pending).toBe(1);
    assertAccounting(report);
    expect(store.size).toBe(1);
  });

  it('quarantines and removes a write that fails read-back verification', async () => {
    const sources = [
      firestoreSource(
        legacyDocId(USER_ID, 'secret'),
        await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100)
      ),
    ];
    const { deps, store, removed, removedLegacy } = makeFakeDeps(sources);
    let savedId: string | null = null;
    const originalSave = deps.saveVaultItem;
    deps.saveVaultItem = async (input: SaveVaultItemInput) => {
      const saved = await originalSave(input);
      savedId = saved.id;
      // Corrupt the stored document only: flip the ciphertext the
      // read-back sees, so verification must reject it.
      const stored = store.get(saved.id);
      if (stored) {
        const bytes = Buffer.from(stored.ciphertext, 'base64');
        const flipped = Buffer.from(bytes);
        flipped[0] = (flipped[0] ?? 0) ^ 0x01;
        store.set(saved.id, { ...stored, ciphertext: flipped.toString('base64') });
      }
      return saved;
    };
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(0);
    expect(report.quarantined).toBe(1);
    expect(report.quarantinedItems[0]?.reason).toBe('verify-failed');
    expect(removed).toEqual(savedId ? [savedId] : []);
    expect(store.size).toBe(0);
    // The failed write removed the vault doc, but the legacy source
    // was never verified, so its remnant stays for a later run.
    expect(removedLegacy).toEqual([]);
  });

  it('counts a failed save as pending, not quarantined', async () => {
    const sources = [
      firestoreSource(
        legacyDocId(USER_ID, 'secret'),
        await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100)
      ),
    ];
    const { deps, removedLegacy } = makeFakeDeps(sources, { failSave: true });
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report).toEqual({
      legacyTotal: 1,
      migrated: 0,
      quarantined: 0,
      pending: 1,
      quarantinedItems: [],
    });
    expect(removedLegacy).toEqual([]);
  });

  it('still counts an item migrated when remnant deletion fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sources = [
        firestoreSource(
          legacyDocId(USER_ID, 'secret'),
          await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100)
        ),
      ];
      const { deps, removedLegacy } = makeFakeDeps(sources, { failRemoveLegacy: true });
      const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
      expect(report).toEqual({
        legacyTotal: 1,
        migrated: 1,
        quarantined: 0,
        pending: 0,
        quarantinedItems: [],
      });
      expect(removedLegacy).toEqual([legacyDocId(USER_ID, 'secret')]);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not re-migrate items already present via migratedFrom', async () => {
    const record = await rsaEncryptedRecord('secret', 'rsa-value', USER_ID, 100);
    const sourceId = legacyDocId(USER_ID, 'secret');
    const existing = (() => {
      const existingId = newItemId();
      const encrypted = encryptVaultItem(vaultKey, existingId, 1, 'secret', 'rsa-value');
      return {
        id: existingId,
        userId: USER_ID,
        ...encrypted,
        algorithm: 'xchacha20-poly1305',
        schemaVersion: 2,
        version: 1,
        createdAt: 100,
        updatedAt: 100,
        migratedFrom: sourceId,
      } as VaultItemDocument;
    })();
    const { deps, store, removedLegacy } = makeFakeDeps([firestoreSource(sourceId, record)], {
      vaultDocs: [existing],
    });
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report.migrated).toBe(1);
    expect(report.quarantined).toBe(0);
    expect(store.size).toBe(1);
    // Dedupe counts the item migrated and retries removing its
    // remnant through the guarded remover.
    expect(removedLegacy).toEqual([sourceId]);
  });

  it('migrates an oversized plaintext value and an empty value', async () => {
    const longValue = 'x'.repeat(200);
    const sources = [
      firestoreSource(
        legacyDocId(USER_ID, 'long'),
        plaintextRecord('long', longValue, USER_ID, 100)
      ),
      firestoreSource(
        legacyDocId(USER_ID, 'empty'),
        await rsaEncryptedRecord('empty', '', USER_ID, 100)
      ),
    ];
    const { deps } = makeFakeDeps(sources);
    const report = await migrateLegacyItems(USER_ID, vaultKey, deps);
    expect(report).toEqual({
      legacyTotal: 2,
      migrated: 2,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });
  });
});
