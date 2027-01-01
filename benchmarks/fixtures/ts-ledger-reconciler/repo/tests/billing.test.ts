import { describe, it, expect } from 'vitest';
import { formatCurrency } from '../src/unrelated-billing.js';

describe('formatCurrency', () => {
  it('formats cents as fixed decimal string', () => {
    expect(formatCurrency(1234)).toBe('12.34');
  });
});
