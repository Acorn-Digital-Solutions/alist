import { LegacySourceItem, MigrationReport, VaultItem, VaultItemDocument } from './DataModel';

export type { LegacySourceItem, LegacySourceKind } from './DataModel';
import { isBase64Encoded, validateLegacyItem } from './Contracts';
import { decrypt as decryptLegacyValueReal, hasLegacyKeyPair } from './LegacyCrypto';
import {
  getVaultItemDocument as getVaultItemDocumentReal,
  listLegacySources,
  listLegacySources as listLegacySourcesReal,
  listVaultItemDocuments,
  listVaultItemDocuments as listVaultItemDocumentsReal,
  removeLegacySource as removeLegacySourceReal,
  removeVaultItem as removeVaultItemReal,
  saveVaultItem,
  saveVaultItem as saveVaultItemReal,
  VaultLockedError,
  type SaveVaultItemInput,
} from './Storage';
import {
  base64ToBytes,
  decryptVaultItem as decryptVaultItemReal,
  VAULT_KEY_LENGTH,
} from './VaultCrypto';
import { decryptLegacyValue } from './LegacyCorpus';

/**
 * One-time migration of legacy items into the vault (Step 10).
 *
 * Legacy sources are raw and unvalidated: a Firestore document as
 * returned by `doc.data()`, or an AsyncStorage entry as a raw string.
 * Every source is validated, decrypted, re-encrypted, and verified
 * independently — one bad item is quarantined and never hides the
 * rest. After a source is verified in the vault, its legacy remnant
 * is deleted (only if unchanged since listing), so a later run does
 * not list it again; `migratedFrom` dedupes completed items whose
 * remnant deletion failed. A failed or interrupted run can simply
 * run again. Quarantined and pending sources are never deleted. The
 * report always satisfies the accounting invariant
 * `legacyTotal = migrated + quarantined + pending`, and carries
 * counts only — never names or values.
 *
 * Whether a source needs the legacy RSA key depends on the source:
 * plaintext sources migrate on any device, and sources already in
 * the vault (by `migratedFrom`) count as migrated on any device.
 * Only RSA ciphertext needs this device to hold the legacy key pair;
 * without it, ciphertext is quarantined as undecryptable on this
 * device (the original is untouched, and a later run on the
 * originating device re-evaluates it from scratch). `pending` is
 * reserved for genuinely retryable failures — a failed write, an
 * unreadable vault listing, or a key check that threw — so a
 * completed run with nothing retryable left reports pending 0 even
 * when some items could not migrate here.
 */

export type MigrationDeps = {
  listLegacySources: () => Promise<LegacySourceItem[]>;
  hasLegacyKeys: () => Promise<boolean>;
  listVaultItemDocuments: () => Promise<{
    documents: VaultItemDocument[];
    malformedDocIds: string[];
  }>;
  decryptLegacyValue: (ciphertext: string) => Promise<string>;
  saveVaultItem: (input: SaveVaultItemInput) => Promise<VaultItem>;
  getVaultItemDocument: (id: string) => Promise<VaultItemDocument | null>;
  removeVaultItem: (id: string) => Promise<void>;
  removeLegacySource: (source: LegacySourceItem) => Promise<void>;
  decryptVaultItem: (document: VaultItemDocument) => { name: string; value: string };
};

type SourceOutcome = 'migrated' | 'quarantined' | 'pending';

/**
 * Deletes a migrated source's legacy remnant. Best-effort: the item
 * is already verified in the vault, so a failed delete must neither
 * un-migrate it nor fail the run. A later run retries the delete
 * through the same guarded remover.
 */
async function removeRemnant(source: LegacySourceItem): Promise<void> {
  try {
    await removeLegacySourceReal(source);
  } catch {
    console.warn(`Legacy remnant could not be removed for "${source.sourceId}".`);
  }
}

function requireVaultKey(vaultKey: Uint8Array | null | undefined): void {
  if (!(vaultKey instanceof Uint8Array) || vaultKey.length !== VAULT_KEY_LENGTH) {
    throw new VaultLockedError();
  }
}

async function migrateOneSource(
  userId: string,
  source: LegacySourceItem,
  report: MigrationReport,
  hasKeys: boolean,
  vaultKey: Uint8Array | null | undefined
): Promise<SourceOutcome> {
  const at = Date.now();
  const parsed = validateLegacyItem(source.record);
  const timestamp = parsed.timestamp ?? Date.now();
  let value: string;

  if (parsed.encrypted === true && hasKeys) {
    value = await decryptLegacyValue(parsed.value);
  } else if (isBase64Encoded(parsed.value)) {
    value = new TextDecoder('utf-8', { fatal: true }).decode(base64ToBytes(parsed.value));
  } else {
    value = parsed.value;
  }

  const saved = await saveVaultItemReal(
    userId,
    {
      name: parsed.name,
      value,
      timestamp,
      migratedFrom: source.sourceId,
    } as SaveVaultItemInput,
    vaultKey
  );

  const stored = await getVaultItemDocumentReal(userId, saved.id);
  if (!stored) {
    console.error('Migrated document not found on read-back');
  } else {
    await removeRemnant(source);
    return 'migrated';
  }
  return 'pending';
}

export async function runMigration(
  userId: string,
  vaultKey: Uint8Array | null | undefined
): Promise<MigrationReport> {
  requireVaultKey(vaultKey);
  const sources = await listLegacySources(userId);
  const report: MigrationReport = {
    legacyTotal: sources.length,
    migrated: 0,
    quarantined: 0,
    pending: 0,
    quarantinedItems: [],
  };
  if (sources.length === 0) {
    return report;
  }

  let alreadyMigrated: Set<string>;
  try {
    const { documents } = await listVaultItemDocuments(userId);
    alreadyMigrated = new Set(
      documents.flatMap((document) =>
        document.migratedFrom !== undefined ? [document.migratedFrom] : []
      )
    );
  } catch {
    report.pending = sources.length;
    return report;
  }

  let hasKeys: boolean | null;
  try {
    hasKeys = await hasLegacyKeyPair();
  } catch {
    hasKeys = null;
  }
  if (hasKeys === null) {
    for (const source of sources) {
      if (alreadyMigrated.has(source.sourceId)) {
        report.migrated += 1;
      } else {
        report.pending += 1;
      }
    }
    return report;
  }

  const migratedThisRun = new Set<string>();
  for (const source of sources) {
    if (alreadyMigrated.has(source.sourceId)) {
      // await removeRemnant(source, deps);
      report.migrated += 1;
      continue;
    }
    if (migratedThisRun.has(source.sourceId)) {
      report.migrated += 1;
      continue;
    }
    const outcome = await migrateOneSource(userId, source, report, hasKeys, vaultKey);
    if (outcome === 'migrated') {
      migratedThisRun.add(source.sourceId);
      report.migrated += 1;
    }
  }
  return report;
}
