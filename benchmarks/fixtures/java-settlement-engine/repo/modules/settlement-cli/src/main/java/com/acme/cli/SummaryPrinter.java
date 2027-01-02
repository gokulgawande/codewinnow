package com.acme.cli;

import com.acme.settlement.ambig.ConflictMarker; // Intentional cross-module FQN ambiguity (modules/settlement vs modules/reporting)

public final class SummaryPrinter {
  public String print(ConflictMarker marker) {
    return marker.source();
  }
}
