import { describe, it, expect } from 'vitest';
import { reconcileLedgerEntries } from '../src/reconciler/index.js';
import type { LedgerEntry } from '../src/types.js';

describe('reconcileLedgerEntries', () => {
  it('reconciles identical postedAt timestamps deterministically by entryId', () => {
    const expected: LedgerEntry[] = [
      { entryId: 'e-002', accountId: 'acct-1', amountCents: 1500, postedAt: '2026-06-01T00:00:00Z' },
      { entryId: 'e-001', accountId: 'acct-1', amountCents: 2500, postedAt: '2026-06-01T00:00:00Z' },
    ];
    const settled: LedgerEntry[] = [
      { entryId: 'e-002', accountId: 'acct-1', amountCents: 1400, postedAt: '2026-06-01T00:00:00Z' },
    ];

    const discrepancies = reconcileLedgerEntries(expected, settled);
    expect(discrepancies.map(d => d.entryId)).toEqual(['e-001', 'e-002']);
    expect(discrepancies[0].reason).toBe('missing-settlement');
    expect(discrepancies[1].reason).toBe('amount-mismatch');
  });
});
