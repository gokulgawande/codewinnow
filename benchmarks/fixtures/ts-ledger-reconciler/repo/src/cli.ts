import { reconcileLedgerEntries } from './reconciler/index.js';
import { runReports } from './modules/reports.js';
import { runAlerts } from './modules/alerts.js';
import { runExports } from './modules/exports.js';
import { runImports } from './modules/imports.js';
import { runArchiving } from './modules/archiving.js';
import { runAuditTrail } from './modules/audit.js';

export function dispatchCliCommand(command: string): unknown {
  switch (command) {
    case 'reconcile':
      return reconcileLedgerEntries([], []);
    case 'reports':
      return runReports();
    case 'alerts':
      return runAlerts();
    case 'exports':
      return runExports();
    case 'imports':
      return runImports();
    case 'archive':
      return runArchiving();
    case 'audit':
      return runAuditTrail();
    default:
      return null;
  }
}

export function describeCliUsage(): string {
  // Verbose CLI command reference banner
  return [
    'Usage: ledger-cli <command> [options]',
    'Commands: reconcile, reports, alerts, exports, imports, archive, audit',
    'Options: --format json|csv --strict --output <path>',
  ].join('\n');
}
