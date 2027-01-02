package com.acme.ledger;

import com.acme.ledger.types.MoneyAmount;
import java.math.BigDecimal;

public final class LedgerTestFixture {
  public static MoneyAmount sampleUsd() {
    return new MoneyAmount(new BigDecimal("10.00"), "USD");
  }
}
