import { LegacySourceItem, MigrationReport, VaultItem, VaultItemDocument } from './DataModel';

export type { LegacySourceItem, LegacySourceKind } from './DataModel';
import { isBase64Encoded, validateLegacyFirestoreItem, validateLegacyLocalItem } from './Contracts';
import { decodeBase64, decrypt as decryptLegacyValueReal, hasLegacyKeyPair } from './LegacyCrypto';
import {
  getVaultItemDocument as getVaultItemDocumentReal,
  listLegacySources as listLegacySourcesReal,
  listVaultItemDocuments as listVaultItemDocumentsReal,
  removeLegacySource as removeLegacySourceReal,
  removeVaultItem as removeVaultItemReal,
  saveVaultItem as saveVaultItemReal,
  VaultLockedError,
  type SaveVaultItemInput,
} from './Storage';
import { decryptVaultItem as decryptVaultItemReal, VAULT_KEY_LENGTH } from './VaultCrypto';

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
async function removeRemnant(source: LegacySourceItem, deps: MigrationDeps): Promise<void> {
  try {
    await deps.removeLegacySource(source);
  } catch {
    console.warn(`Legacy remnant could not be removed for "${source.sourceId}".`);
  }
}

function requireVaultKey(vaultKey: Uint8Array | null | undefined): void {
  if (!(vaultKey instanceof Uint8Array) || vaultKey.length !== VAULT_KEY_LENGTH) {
    throw new VaultLockedError();
  }
}

/**
 * Smallest RSA ciphertext this app ever produced, in bytes: a 512-bit
 * test keypair. Production keys were 1024-bit (LegacyCrypto) and
 * 2048-bit (the original Security.ts). A base64 value decoding to
 * fewer bytes cannot be RSA ciphertext under any of them, so a
 * flag-less Firestore document holding one is the pre-flag
 * base64-plaintext shape: short base64 values with no `encrypted`
 * flag, as seen in production logs. Decode those as plaintext
 * instead of sending them to RSA decryption, which would quarantine
 * readable data. Plausible ciphertext (at least this many bytes)
 * still takes the RSA path and is never guess-decoded.
 */
const MIN_RSA_CIPHERTEXT_BYTES = 64;

/** Decoded byte length of a base64-shaped string, from its length. */
function base64DecodedByteLength(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

/** Field paths from a Zod validation error, if any. Field names only. */
function zodFieldPaths(error: unknown): string | undefined {
  const issues = (error as { issues?: Array<{ path?: Array<string | number> }> })?.issues;
  if (!issues) {
    return undefined;
  }
  const paths = issues.map((issue) => (issue.path ?? []).join('.')).filter((path) => path !== '');
  return paths.length > 0 ? paths.join(',') : undefined;
}

async function migrateOneSource(
  userId: string,
  source: LegacySourceItem,
  deps: MigrationDeps,
  report: MigrationReport,
  hasKeys: boolean
): Promise<SourceOutcome> {
  const at = Date.now();
  const quarantine = (reason: string, detail?: string): SourceOutcome => {
    report.quarantined += 1;
    report.quarantinedItems.push({ legacyDocId: source.sourceId, reason, at });
    // Reason and field detail only: never a name, value, or document
    // content. Without this, a quarantined item is undiagnosable from
    // logs — the report carries counts, not causes.
    if (detail !== undefined) {
      console.warn('Legacy item quarantined.', reason, detail);
    } else {
      console.warn('Legacy item quarantined.', reason);
    }
    return 'quarantined';
  };

  // ── Parse and validate the raw source. ──
  let parsed: {
    name: string;
    value: string;
    timestamp?: number | undefined;
    userId?: string | undefined;
    encrypted?: boolean | undefined;
  };
  if (source.kind === 'firestore') {
    try {
      parsed = validateLegacyFirestoreItem(source.record);
    } catch (error) {
      return quarantine('malformed-document', zodFieldPaths(error));
    }
    if (parsed.userId !== userId) {
      return quarantine('owner-mismatch');
    }
  } else {
    if (typeof source.record !== 'string') {
      return quarantine('malformed-legacy-entry', 'not-a-string');
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(source.record);
    } catch {
      return quarantine('malformed-legacy-entry', 'invalid-json');
    }
    try {
      parsed = validateLegacyLocalItem(decoded);
    } catch (error) {
      return quarantine('malformed-legacy-entry', zodFieldPaths(error));
    }
    if (parsed.userId !== undefined && parsed.userId !== userId) {
      return quarantine('owner-mismatch');
    }
  }

  // A missing timestamp falls back to now: the name/value are
  // readable, and the vault needs a timestamp, not the original one.
  const timestamp = parsed.timestamp ?? Date.now();

  // ── Resolve the plaintext value. ──
  // Plaintext stays plaintext. RSA ciphertext must be base64-shaped,
  // and must decrypt with this device's keys. A document without the
  // encrypted flag takes the ciphertext path only when its value is
  // base64-shaped and long enough to be ciphertext: a value that is
  // not base64-shaped cannot be RSA ciphertext, so it is plaintext
  // left over from before the flag existed, and a short base64 value
  // cannot be ciphertext either, so it is the pre-flag base64
  // plaintext shape and is decoded below. A local entry without the
  // flag is likewise plaintext, never base64-decoded: local values
  // were stored as-is.
  let value: string;
  if (
    parsed.encrypted !== true &&
    source.kind === 'firestore' &&
    isBase64Encoded(parsed.value) &&
    base64DecodedByteLength(parsed.value) < MIN_RSA_CIPHERTEXT_BYTES
  ) {
    // Short base64, no RSA flag: plain base64 plaintext. A payload
    // that decodes to non-UTF-8 bytes keeps its stored form, as the
    // old read path did, rather than failing the run.
    try {
      value = decodeBase64(parsed.value);
    } catch {
      value = parsed.value;
    }
  } else if (parsed.encrypted === false) {
    value = parsed.value;
  } else if (
    parsed.encrypted === undefined &&
    source.kind === 'firestore' &&
    !isBase64Encoded(parsed.value)
  ) {
    value = parsed.value;
  } else if (parsed.encrypted === true || source.kind === 'firestore') {
    if (!isBase64Encoded(parsed.value)) {
      return quarantine(
        source.kind === 'firestore' ? 'malformed-document' : 'malformed-legacy-entry'
      );
    }
    if (!hasKeys) {
      // This device cannot decrypt this ciphertext, and no retry
      // here will change that: the key pair is per-device and is
      // never fetched from anywhere. Quarantine it (original kept)
      // instead of reporting it pending forever.
      return quarantine('undecryptable');
    }
    try {
      value = await deps.decryptLegacyValue(parsed.value);
    } catch {
      return quarantine('undecryptable');
    }
  } else {
    value = parsed.value;
  }

  // ── Re-encrypt into the vault. A failed write is transient ──
  // (offline, permissions) and stays pending for a later run; it is
  // never quarantined, because the source itself is fine.
  let saved: VaultItem;
  try {
    saved = await deps.saveVaultItem({
      name: parsed.name,
      value,
      timestamp,
      migratedFrom: source.sourceId,
    });
  } catch {
    report.pending += 1;
    return 'pending';
  }

  // ── Verify by read-back: the stored document must decrypt to ──
  // exactly the migrated name and value. A write that fails
  // verification is quarantined and removed, so corrupt data never
  // poses as a migrated item.
  try {
    const stored = await deps.getVaultItemDocument(saved.id);
    if (!stored) {
      throw new Error('Migrated document not found on read-back');
    }
    const readBack = deps.decryptVaultItem(stored);
    if (readBack.name !== parsed.name || readBack.value !== value) {
      throw new Error('Migrated document does not match on read-back');
    }
  } catch {
    try {
      await deps.removeVaultItem(saved.id);
    } catch {
      // Best effort: the report still quarantines the item, and the
      // leftover document is quarantined again by normal vault reads.
    }
    return quarantine('verify-failed');
  }

  // Only now, with the vault write verified, is the legacy remnant
  // removed, so it cannot show up in a later run.
  await removeRemnant(source, deps);
  report.migrated += 1;
  return 'migrated';
}

export async function migrateLegacyItems(
  userId: string,
  vaultKey: Uint8Array | null | undefined,
  deps: MigrationDeps
): Promise<MigrationReport> {
  requireVaultKey(vaultKey);
  const sources = await deps.listLegacySources();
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
    const { documents } = await deps.listVaultItemDocuments();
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
    hasKeys = await deps.hasLegacyKeys();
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
      await removeRemnant(source, deps);
      report.migrated += 1;
      continue;
    }
    if (migratedThisRun.has(source.sourceId)) {
      report.migrated += 1;
      continue;
    }
    const outcome = await migrateOneSource(userId, source, deps, report, hasKeys);
    if (outcome === 'migrated') {
      migratedThisRun.add(source.sourceId);
    }
  }
  return report;
}

/** Runs the migration against the real Firestore and AsyncStorage readers. */
export async function runMigration(userId: string, vaultKey: Uint8Array): Promise<MigrationReport> {
  return migrateLegacyItems(userId, vaultKey, {
    listLegacySources: () => listLegacySourcesReal(userId),
    hasLegacyKeys: hasLegacyKeyPair,
    listVaultItemDocuments: () => listVaultItemDocumentsReal(userId),
    decryptLegacyValue: decryptLegacyValueReal,
    saveVaultItem: (input) => saveVaultItemReal(userId, input, vaultKey),
    getVaultItemDocument: (id) => getVaultItemDocumentReal(userId, id),
    removeVaultItem: (id) => removeVaultItemReal(userId, id),
    removeLegacySource: (source) => removeLegacySourceReal(source),
    decryptVaultItem: (document) => decryptVaultItemReal(vaultKey, document),
  });
}
