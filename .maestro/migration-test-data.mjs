import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PROJECT_ID = 'alist-397309';
const TEST_EMAIL = 'test@alist.local';
const COLLECTIONS = ['VaultProfiles', 'VaultItems', 'Items'];
const ITEMS = Array.from({ length: 8 }, (_, index) => {
  const number = String(index + 1).padStart(2, '0');
  return {
    id: `maestro-migration-item-${number}`,
    name: `Migration item ${number}`,
    value: `pre-migration-value-${number}`,
    timestamp: 1_700_000_000_000 + index,
  };
});

const emulatorUrl = new URL(process.env.FIRESTORE_EMULATOR_URL ?? 'http://127.0.0.1:8080');
if (
  emulatorUrl.protocol !== 'http:' ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(emulatorUrl.hostname)
) {
  throw new Error('Migration test data may only be changed on a local Firestore emulator.');
}

const baseUrl = `/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const authHeaders = { Authorization: 'Bearer owner' };

async function request(pathname, options = {}) {
  const response = await fetch(new URL(pathname, emulatorUrl), {
    ...options,
    headers: {
      ...authHeaders,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Firestore emulator request failed (${response.status} ${response.statusText}): ${text}`
    );
  }
  return text ? JSON.parse(text) : null;
}

async function listDocuments(collection) {
  const documents = [];
  let pageToken;
  do {
    const url = new URL(`${baseUrl}/${collection}`, emulatorUrl);
    url.searchParams.set('pageSize', '1000');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }
    const result = await request(`${url.pathname}${url.search}`);
    documents.push(...(result.documents ?? []));
    pageToken = result.nextPageToken;
  } while (pageToken);
  return documents;
}

async function getTestUserId() {
  const seedPath = fileURLToPath(
    new URL('../firebase-emulator/seed/auth_export/accounts.json', import.meta.url)
  );
  const seed = JSON.parse(await readFile(seedPath, 'utf8'));
  const user = seed.users.find((candidate) => candidate.email === TEST_EMAIL);
  if (!user?.localId) {
    throw new Error(`The Firebase Auth emulator seed has no ${TEST_EMAIL} user.`);
  }
  return user.localId;
}

async function deleteDocument(document) {
  const expectedPrefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
  if (!document.name?.startsWith(expectedPrefix)) {
    throw new Error('Refusing to delete a Firestore document outside the local test project.');
  }
  await request(`/v1/${document.name}`, { method: 'DELETE' });
}

async function prepare() {
  const userId = await getTestUserId();
  for (const collection of COLLECTIONS) {
    const documents = await listDocuments(collection);
    const ownedDocuments = documents.filter(
      (document) => document.fields?.userId?.stringValue === userId
    );
    for (const document of ownedDocuments) {
      await deleteDocument(document);
    }
  }

  for (const item of ITEMS) {
    const value = Buffer.from(item.value, 'utf8').toString('base64');
    await request(`${baseUrl}/Items/${item.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: `projects/${PROJECT_ID}/databases/(default)/documents/Items/${item.id}`,
        fields: {
          name: { stringValue: item.name },
          value: { stringValue: value },
          timestamp: { integerValue: String(item.timestamp) },
          userId: { stringValue: userId },
          encrypted: { booleanValue: false },
        },
      }),
    });
  }
  console.log(`Seeded ${ITEMS.length} pre-migration items for the local test account.`);
}

async function verify() {
  const userId = await getTestUserId();
  const [profiles, vaultItems, legacyItems] = await Promise.all(
    COLLECTIONS.map((collection) => listDocuments(collection))
  );
  const remainingLegacyItems = legacyItems.filter(
    (document) => document.fields?.userId?.stringValue === userId
  );
  const migratedItems = vaultItems.filter(
    (document) => document.fields?.userId?.stringValue === userId
  );
  const profileExists = profiles.some(
    (document) => document.fields?.userId?.stringValue === userId
  );
  const migratedFrom = new Set(
    migratedItems.map((document) => document.fields?.migratedFrom?.stringValue)
  );
  const allItemsMigrated = ITEMS.every((item) => migratedFrom.has(item.id));

  if (
    remainingLegacyItems.length > 0 ||
    migratedItems.length !== ITEMS.length ||
    !allItemsMigrated
  ) {
    throw new Error(
      `Migration verification failed: ${migratedItems.length}/${ITEMS.length} vault items, ` +
        `${remainingLegacyItems.length} legacy items remain.`
    );
  }
  if (!profileExists) {
    throw new Error('Migration verification failed: the test account has no vault profile.');
  }
  console.log(`Verified all ${ITEMS.length} items migrated in the local Firestore emulator.`);
}

const operation = process.argv[2];
if (operation === 'prepare') {
  await prepare();
} else if (operation === 'verify') {
  await verify();
} else {
  throw new Error('Usage: node .maestro/migration-test-data.mjs <prepare|verify>');
}
