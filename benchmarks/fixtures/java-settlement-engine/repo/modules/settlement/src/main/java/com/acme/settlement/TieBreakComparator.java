package com.acme.settlement;

import com.acme.domain.SettlementBatch.BatchEntry;
import java.util.Comparator;

public final class TieBreakComparator implements Comparator<BatchEntry> {
  @Override
  public int compare(BatchEntry left, BatchEntry right) {
    int seq = Long.compare(left.sequenceNo(), right.sequenceNo());
    if (seq != 0) return seq;
    return left.batchId().compareTo(right.batchId());
  }
}
