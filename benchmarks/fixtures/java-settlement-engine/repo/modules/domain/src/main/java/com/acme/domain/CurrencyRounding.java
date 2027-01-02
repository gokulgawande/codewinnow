package com.acme.domain;

import java.math.BigDecimal;
import java.math.RoundingMode;

public final class CurrencyRounding {
  private CurrencyRounding() {}

  public static BigDecimal roundHalfEven(BigDecimal value) {
    return value.setScale(2, RoundingMode.HALF_EVEN);
  }
}
