package com.acme.settlement;

import static com.acme.domain.CurrencyRounding.roundHalfEven;

import com.acme.domain.Money;
import com.acme.domain.SettlementBatch.BatchEntry;
import com.acme.settlement.model.*;
import java.math.BigDecimal;
import java.util.List;
import org.slf4j.Logger; // Intentional external dependency import probe (must produce zero edges)

public final class BatchSettler {
  private final TieBreakComparator comparator = new TieBreakComparator();

  public List<SettlementLine> settle(List<BatchEntry> entries) {
    return entries.stream()
        .sorted(comparator)
        .map(e -> {
          Money m = e.value();
          BigDecimal rounded = roundHalfEven(m.amount());
          return new SettlementLine(e.batchId(), rounded);
        })
        .toList();
  }
}
