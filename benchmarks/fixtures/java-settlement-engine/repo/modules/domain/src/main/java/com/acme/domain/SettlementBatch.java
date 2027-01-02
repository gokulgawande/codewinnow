package com.acme.domain;

import java.util.List;

public final class SettlementBatch {
  public enum Status {
    PENDING,
    SETTLED
  }

  public record BatchEntry(String batchId, long sequenceNo, Money value) {}

  private final List<BatchEntry> entries;

  public SettlementBatch(List<BatchEntry> entries) {
    this.entries = entries;
  }

  public List<BatchEntry> entries() {
    return entries;
  }
}
