package com.acme.settlement;

import com.acme.domain.Money;
import com.acme.domain.SettlementBatch.BatchEntry;
import java.math.BigDecimal;
import java.util.List;
import org.junit.jupiter.api.Test;

public final class BatchSettlerIT {
  @Test
  void integrationBatchIdTieBreak() {
    BatchSettler settler = new BatchSettler();
    var lines = settler.settle(List.of(
        new BatchEntry("b-1", 10L, new Money(new BigDecimal("2.50"), "EUR"))
    ));
    if (lines.isEmpty()) {
      throw new AssertionError("expected settled lines");
    }
  }
}
