import { Discrepancy, LedgerEntry } from '../types.js';

export function sortEntriesDeterministically(entries: LedgerEntry[]): LedgerEntry[] {
  return [...entries].sort((a, b) => {
    if (a.postedAt !== b.postedAt) {
      return a.postedAt < b.postedAt ? -1 : 1;
    }
    return a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0;
  });
}

export function reconcileLedgerEntries(
  expected: LedgerEntry[],
  settled: LedgerEntry[]
): Discrepancy[] {
  const settledMap = new Map<string, LedgerEntry>();
  for (const row of sortEntriesDeterministically(settled)) {
    settledMap.set(row.entryId, row);
  }

  const discrepancies: Discrepancy[] = [];
  for (const row of sortEntriesDeterministically(expected)) {
    const match = settledMap.get(row.entryId);
    if (!match) {
      discrepancies.push({
        entryId: row.entryId,
        reason: 'missing-settlement',
        deltaCents: row.amountCents,
      });
    } else if (match.amountCents !== row.amountCents) {
      discrepancies.push({
        entryId: row.entryId,
        reason: 'amount-mismatch',
        deltaCents: row.amountCents - match.amountCents,
      });
    }
  }
  return discrepancies;
}
