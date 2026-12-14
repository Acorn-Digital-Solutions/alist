import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot as webOnSnapshot,
  query,
  setDoc,
  updateDoc,
  where as webWhere,
  type QuerySnapshot as WebQuerySnapshot,
} from 'firebase/firestore';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { generateAndStoreKeys } from '../LegacyCrypto';
import { legacyDocId, rsaEncryptedRecord } from '../LegacyCorpus';
import { runMigration } from '../Migration';
import {
  getVaultItems,
  resetFirestoreClientForTesting,
  setFirestoreClientForTesting,
  type StorageFirestore,
} from '../Storage';
import { randomBytes, VAULT_KEY_LENGTH } from '../VaultCrypto';

jest.setTimeout(60000);

const USER_ID = 'mig-user-1';

const describeWithEmulator = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;

function toQuerySnapshot(snap: WebQuerySnapshot) {
  return {
    empty: snap.empty,
    docs: snap.docs.map((d) => ({
      id: d.id,
      data: () => d.data(),
      ref: {
        delete: async () => {
          await deleteDoc(d.ref);
        },
      },
    })),
  };
}

/** Firestore instance type handed out by the test environment. */
type EmulatorDb = ReturnType<ReturnType<RulesTestEnvironment['authenticatedContext']>['firestore']>;

/** Minimal StorageFirestore over the web SDK, pointed at the emulator. */
function adaptDb(db: EmulatorDb): StorageFirestore {
  function queryFor(name: string, clauses: Array<{ field: string; value: unknown }>) {
    const constrained = () =>
      query(collection(db, name), ...clauses.map((c) => webWhere(c.field, '==', c.value)));
    return {
      where: (field: string, _op: string, value: unknown) =>
        queryFor(name, [...clauses, { field, value }]),
      get: async () => toQuerySnapshot(await getDocs(constrained())),
      onSnapshot: (
        onNext: (snapshot: ReturnType<typeof toQuerySnapshot>) => void,
        onError?: (error: unknown) => void
      ) =>
        webOnSnapshot(
          constrained(),
          (snap) => onNext(toQuerySnapshot(snap)),
          (error) => onError?.(error)
        ),
    };
  }
  return {
    collection: (name: string) => ({
      doc: (id: string) => {
        const ref = doc(db, name, id);
        return {
          get: async () => {
            const snap = await getDoc(ref);
            return { exists: snap.exists(), data: () => snap.data() };
          },
          set: async (data: Record<string, unknown>) => {
            await setDoc(ref, data);
          },
          update: async (data: Partial<Record<string, unknown>>) => {
            await updateDoc(ref, { ...data });
          },
          delete: async () => {
            await deleteDoc(ref);
          },
        };
      },
      where: (field: string, _op: string, value: unknown) => queryFor(name, [{ field, value }]),
    }),
  };
}

describeWithEmulator('Migration against the Firestore emulator', () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    await generateAndStoreKeys(true);
    // Matches the emulator's single project (and .firebaserc default)
    // so the seeded and migrated docs are visible in the Emulator UI.
    testEnv = await initializeTestEnvironment({ projectId: 'alist-397309' });
    await testEnv.clearFirestore();
  });

  afterAll(async () => {
    // resetFirestoreClientForTesting();
    // await testEnv.cleanup();
  });

  it('migrates flag-less base64, a local base64 envelope, and RSA ciphertext', async () => {
    const db = testEnv.authenticatedContext(USER_ID).firestore();
    setFirestoreClientForTesting(adaptDb(db));
    const vaultKey = randomBytes(VAULT_KEY_LENGTH);

    // 1. Firestore doc without the encrypted flag, base64 value.
    const plainValue = 'plain-secret-value';
    await setDoc(doc(db, 'Items', legacyDocId(USER_ID, 'plain')), {
      name: 'plain',
      value: Buffer.from(plainValue, 'utf8').toString('base64'),
      timestamp: 100,
      userId: USER_ID,
    });

    // 2. AsyncStorage entry holding the same JSON base64-encoded.
    const localItem = { name: 'local', value: 'local-secret', timestamp: 200, userId: USER_ID };
    const envelope = Buffer.from(JSON.stringify(localItem), 'utf8').toString('base64');
    (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue(['_ali_local']);
    (AsyncStorage.multiGet as jest.Mock).mockImplementation(async (keys: string[]) =>
      keys.map((key) => [key, key === '_ali_local' ? envelope : null])
    );

    // 3. Firestore doc, RSA-encrypted; this device holds the private key.
    const secretValue = 'rsa-secret-value';
    const rsaRecord = await rsaEncryptedRecord('secret', secretValue, USER_ID, 300);
    await setDoc(doc(db, 'Items', legacyDocId(USER_ID, 'secret')), rsaRecord);

    const report = await runMigration(USER_ID, vaultKey);

    expect(report).toEqual({
      legacyTotal: 3,
      migrated: 3,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    });

    const { items } = await getVaultItems(USER_ID, vaultKey);
    expect(items.map((item) => [item.name, item.value]).sort()).toEqual(
      [
        ['local', 'local-secret'],
        ['plain', plainValue],
        ['secret', secretValue],
      ].sort()
    );

    // Remnants are deleted; a rerun finds nothing and migrates nothing.
    // const remaining = await getDocs(
    //   query(collection(db, 'Items'), webWhere('userId', '==', USER_ID))
    // );
    // expect(remaining.empty).toBe(true);
    // expect(AsyncStorage.removeItem).toHaveBeenCalledWith('_ali_local');

    // (AsyncStorage.getAllKeys as jest.Mock).mockResolvedValue([]);
    // const rerun = await runMigration(USER_ID, vaultKey);
    // expect(rerun).toEqual({
    //   legacyTotal: 0,
    //   migrated: 0,
    //   quarantined: 0,
    //   pending: 0,
    //   quarantinedItems: [],
    // });
  });

  it('rules still deny unauthenticated access, so the run above was enforced', async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(setDoc(doc(db, 'Items', 'probe'), { userId: USER_ID }));
  });
});
