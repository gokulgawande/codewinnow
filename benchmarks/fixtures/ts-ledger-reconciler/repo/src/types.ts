export interface LedgerEntry {
  entryId: string;
  accountId: string;
  amountCents: number;
  postedAt: string;
}

export interface Discrepancy {
  entryId: string;
  reason: 'missing-settlement' | 'amount-mismatch';
  deltaCents: number;
}
