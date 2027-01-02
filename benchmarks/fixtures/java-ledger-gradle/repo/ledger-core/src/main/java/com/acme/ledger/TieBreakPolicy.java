package com.acme.ledger;

public final class TieBreakPolicy {
  public int compareKeys(String left, String right) {
    return left.compareTo(right);
  }
}
