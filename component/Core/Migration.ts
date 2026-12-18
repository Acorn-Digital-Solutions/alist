import { LegacySourceItem, MigrationProgress, MigrationReport } from './DataModel';

export type { LegacySourceItem, LegacySourceKind } from './DataModel';
import { isBase64Encoded, validateLegacyItem } from './Contracts';
import { hasLegacyKeyPair } from './LegacyCrypto';
import {
  getVaultItemDocument as getVaultItemDocumentReal,
  listLegacySources,
  listVaultItemDocuments,
  removeLegacySource as removeLegacySourceReal,
  saveVaultItem as saveVaultItemReal,
  VaultLockedError,
  type SaveVaultItemInput,
} from './Storage';
import { base64ToBytes, VAULT_KEY_LENGTH } from './VaultCrypto';
import { decryptLegacyValue } from './LegacyCorpus';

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
  vaultKey: Uint8Array | null | undefined,
  onProgress?: (progress: MigrationProgress) => void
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
  const notifyProgress = () => {
    onProgress?.({ migrated: report.migrated, total: report.legacyTotal });
  };
  notifyProgress();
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
    notifyProgress();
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
      notifyProgress();
    }
    return report;
  }

  const migratedThisRun = new Set<string>();
  for (const source of sources) {
    if (alreadyMigrated.has(source.sourceId)) {
      await removeRemnant(source);
      report.migrated += 1;
      notifyProgress();
      continue;
    }
    if (migratedThisRun.has(source.sourceId)) {
      report.migrated += 1;
      notifyProgress();
      continue;
    }
    const outcome = await migrateOneSource(userId, source, report, hasKeys, vaultKey);
    if (outcome === 'migrated') {
      migratedThisRun.add(source.sourceId);
      report.migrated += 1;
    }
    notifyProgress();
  }
  return report;
}
