package com.acme.report;

import com.acme.ledger.LedgerTestFixture;
import org.junit.jupiter.api.Test;

public final class ExportCsvTest {
  @Test
  void checksExport() {
    var fx = LedgerTestFixture.sampleUsd();
    if (new ExportCsv().export().isEmpty() || fx == null) {
      throw new AssertionError("invalid export");
    }
  }
}
