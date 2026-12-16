import { decryptVaultItem } from './VaultCrypto';
import {
  getVaultItemDocument,
  getVaultItems,
  saveVaultItem,
  type SaveVaultItemInput,
} from './Storage';

export class CsvParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvParseError';
  }
}

export type CsvRow = { name: string; value: string; line: number };

export type CsvParseResult = {
  rows: CsvRow[];
  /** 1-based line numbers of rows skipped as malformed. Never content. */
  malformedLines: number[];
};

type ParsedRecord = { fields: string[]; line: number };

function parseRecords(text: string): ParsedRecord[] {
  const records: ParsedRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldClosed = false;
  let fieldTouched = false;
  let recordTouched = false;
  let recordStartLine = 1;
  let line = 1;

  const endField = () => {
    fields.push(field);
    field = '';
    fieldClosed = false;
    fieldTouched = false;
  };
  const endRecord = () => {
    endField();
    if (recordTouched) {
      records.push({ fields, line: recordStartLine });
    }
    fields = [];
    recordTouched = false;
    recordStartLine = line;
  };
  const fail = (message: string): never => {
    throw new CsvParseError(`${message} (line ${line})`);
  };

  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    if (inQuotes) {
      if (char === '"') {
        const next = text[i + 1];
        if (next === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        fieldClosed = true;
        i += 1;
        continue;
      }
      if (char === '\n') {
        line += 1;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      if (!fieldTouched && !fieldClosed) {
        inQuotes = true;
        fieldTouched = true;
        recordTouched = true;
        i += 1;
        continue;
      }
      return fail('Unexpected quote in CSV field');
    }
    if (char === ',') {
      recordTouched = true;
      endField();
      i += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      // One record separator: CRLF counts once. A separator alone
      // does not mark the record touched, so blank lines are
      // skipped instead of reported as malformed rows.
      if (char === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      endRecord();
      line += 1;
      recordStartLine = line;
      i += 1;
      continue;
    }
    if (fieldClosed) {
      return fail('Unexpected character after closing quote in CSV field');
    }
    field += char;
    fieldTouched = true;
    recordTouched = true;
    i += 1;
  }
  if (inQuotes) {
    return fail('Unclosed quoted field in CSV');
  }
  if (recordTouched || field !== '' || fields.length > 0) {
    endRecord();
  }
  return records;
}

/**
 * Parses CSV text with a strict RFC 4180 state machine. Structural
 * failures (unclosed quotes, stray quotes) throw CsvParseError and
 * nothing is written. Rows that do not parse as exactly two fields,
 * or whose key or value is empty, are skipped and listed by line
 * number in `malformedLines`. Blank lines are skipped silently.
 */
export function parseCsvContent(content: string): CsvParseResult {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const records = parseRecords(text);
  if (records.length === 0) {
    return { rows: [], malformedLines: [] };
  }
  const [header, ...rest] = records as [ParsedRecord, ...ParsedRecord[]];
  if (header.fields.length !== 2 || header.fields[0] !== 'key' || header.fields[1] !== 'value') {
    throw new CsvParseError('CSV must start with a key,value header (line 1)');
  }
  const rows: CsvRow[] = [];
  const malformedLines: number[] = [];
  for (const record of rest) {
    if (record.fields.length !== 2 || record.fields[0] === '' || record.fields[1] === '') {
      malformedLines.push(record.line);
      continue;
    }
    rows.push({
      name: record.fields[0] as string,
      value: record.fields[1] as string,
      line: record.line,
    });
  }
  return { rows, malformedLines };
}

export type CsvImportPreview = {
  rows: CsvRow[];
  malformedLines: number[];
  newCount: number;
  updateCount: number;
};

/** Parses the file and classifies each row as new or overriding, before any write. */
export async function previewCsvImport(
  userId: string,
  vaultKey: Uint8Array,
  content: string
): Promise<CsvImportPreview> {
  if (!userId) {
    throw new Error('previewCsvImport requires a signed-in user.');
  }
  const parsed = parseCsvContent(content);
  const { items } = await getVaultItems(userId, vaultKey);
  const existing = new Set(items.map((item) => item.name));
  const seen = new Set<string>();
  let newCount = 0;
  let updateCount = 0;
  for (const row of parsed.rows) {
    if (existing.has(row.name) || seen.has(row.name)) {
      updateCount += 1;
    } else {
      newCount += 1;
    }
    seen.add(row.name);
  }
  return { rows: parsed.rows, malformedLines: parsed.malformedLines, newCount, updateCount };
}

export type CsvImportReport = {
  created: number;
  updated: number;
  failed: number;
  imported: number;
  malformedLines: number[];
};

/**
 * Writes each row to the vault like a manual add or edit: a matching
 * key overrides the existing item through its document ID, any other
 * row creates a new item. Each write is verified by read-back decrypt;
 * a failed row is counted and never stops the remaining rows.
 */
export async function importCsvItems(
  userId: string,
  vaultKey: Uint8Array,
  rows: CsvRow[],
  malformedLines: number[] = []
): Promise<CsvImportReport> {
  if (!userId) {
    throw new Error('importCsvItems requires a signed-in user.');
  }
  const { items } = await getVaultItems(userId, vaultKey);
  const ids = new Map(items.map((item) => [item.name, item.id]));
  let created = 0;
  let updated = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const existingId = ids.get(row.name);
      const input: SaveVaultItemInput =
        existingId !== undefined
          ? { id: existingId, name: row.name, value: row.value }
          : { name: row.name, value: row.value, migratedFrom: 'csv-export' };
      const saved = await saveVaultItem(userId, input, vaultKey);
      const stored = await getVaultItemDocument(userId, saved.id);
      if (!stored) {
        throw new Error('Imported item was not found on read-back.');
      }
      const readBack = decryptVaultItem(vaultKey, stored);
      if (readBack.name !== row.name || readBack.value !== row.value) {
        throw new Error('Imported item does not match on read-back.');
      }
      if (existingId !== undefined) {
        updated += 1;
      } else {
        created += 1;
      }
      ids.set(row.name, saved.id);
    } catch {
      failed += 1;
    }
  }
  return { created, updated, failed, imported: created + updated, malformedLines };
}
