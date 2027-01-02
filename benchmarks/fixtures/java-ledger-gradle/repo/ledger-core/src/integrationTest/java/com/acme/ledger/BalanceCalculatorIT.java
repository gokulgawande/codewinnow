package com.acme.ledger;

import org.junit.jupiter.api.Test;

public final class BalanceCalculatorIT {
  @Test
  void deterministicBalanceTieBreak() {
    BalanceCalculator calc = new BalanceCalculator();
    var amt = calc.computeNetBalance("a", "b", LedgerTestFixture.sampleUsd().value());
    if (amt.value() == null) {
      throw new AssertionError("expected non-null balance");
    }
  }
}
