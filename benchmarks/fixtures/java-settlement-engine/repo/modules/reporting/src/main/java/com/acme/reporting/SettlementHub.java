package com.acme.reporting;

import com.acme.settlement.BatchSettler;
import com.acme.settlement.unrelated.ArchiveScheduler;
import com.acme.settlement.unrelated.CsvExportService;
import com.acme.settlement.unrelated.MetricsCollector;
import com.acme.settlement.unrelated.WebhookDispatcher;

public final class SettlementHub {
  private final BatchSettler settler = new BatchSettler();
  private final CsvExportService csv = new CsvExportService();
  private final WebhookDispatcher webhook = new WebhookDispatcher();
  private final MetricsCollector metrics = new MetricsCollector();
  private final ArchiveScheduler archive = new ArchiveScheduler();

  public String summary() {
    return csv.exportRows() + webhook.dispatch() + metrics.count() + (settler != null) + (archive != null);
  }
}
