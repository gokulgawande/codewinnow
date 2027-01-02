package com.acme.settlement;

import com.acme.domain.shared.Audit;
import org.junit.jupiter.api.Test;

public final class AuditTest {
  @Test
  void recordsAuditEvent() {
    Audit audit = new Audit();
    if (!audit.recordEvent("ok").equals("audit:ok")) {
      throw new AssertionError("unexpected audit output");
    }
  }
}
