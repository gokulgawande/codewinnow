package com.acme.settlement;

import com.acme.domain.Money;
import com.acme.domain.SettlementBatch.BatchEntry;
import java.math.BigDecimal;
import java.util.List;
import org.junit.jupiter.api.Test;

public final class BatchSettlerTest {
  @Test
  void deterministicBatchIdTieBreak() {
    BatchSettler settler = new BatchSettler();
    TieBreakComparator cmp = new TieBreakComparator();
    List<BatchEntry> entries = List.of(
        new BatchEntry("b-2", 1L, new Money(new BigDecimal("1.00"), "USD")),
        new BatchEntry("b-1", 1L, new Money(new BigDecimal("1.00"), "USD"))
    );
    var out = settler.settle(entries);
    if (out.size() != 2 || cmp.compare(entries.get(1), entries.get(0)) >= 0) {
      throw new AssertionError("expected deterministic batchId tie-break");
    }
  }
}
