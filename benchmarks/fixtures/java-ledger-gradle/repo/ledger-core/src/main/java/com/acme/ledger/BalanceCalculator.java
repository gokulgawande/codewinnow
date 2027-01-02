package com.acme.ledger;

import com.acme.alpha.*;
import com.acme.beta.*;
import com.acme.ledger.types.MoneyAmount;
import java.math.BigDecimal;

public final class BalanceCalculator {
  private final TieBreakPolicy tieBreakPolicy = new TieBreakPolicy();

  public MoneyAmount computeNetBalance(String keyA, String keyB, BigDecimal delta) {
    Status s = null; // Ambiguous across com.acme.alpha.* and com.acme.beta.*
    int order = tieBreakPolicy.compareKeys(keyA, keyB);
    return new MoneyAmount(order == 0 ? delta : delta.negate(), "USD" + (s == null ? "" : s));
  }
}
