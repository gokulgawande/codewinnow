import { describe, it, expect } from 'vitest';
import { ValidatedFile } from '../types.js';
import { buildLocalDependencyGraph, makeEdgeKey } from './index.js';
import { selectTaskFiles, ALGORITHM_VERSION, CODE_EXTENSIONS } from '../selector.js';

function makeFile(relativePath: string, content: string): ValidatedFile {
  return {
    relativePath,
    content,
    bytes: Buffer.byteLength(content, 'utf-8'),
    redacted: false,
  };
}

describe('SQL / dbt Dependency Resolver (SQL Slice 1)', () => {
  it('admits .sql in CODE_EXTENSIONS and bumps ALGORITHM_VERSION to 1.5.0', () => {
    expect(CODE_EXTENSIONS.has('.sql')).toBe(true);
    expect(ALGORITHM_VERSION).toBe('1.5.0');
  });

  it('dbt: resolves unique ref(), abstains on ambiguous/missing ref(), resolves source() only with in-repo definition, handles quotes & spacing', () => {
    const files: ValidatedFile[] = [
      makeFile('models/staging/stg_orders.sql', 'SELECT 1 AS order_id\n'),
      makeFile('models/staging/stg_payments.sql', 'SELECT 1 AS payment_id\n'),
      makeFile('models/staging/dup_model.sql', 'SELECT 1\n'),
      makeFile('models/marts/dup_model.sql', 'SELECT 2\n'),
      makeFile(
        'models/staging/sources.yml',
        [
          'version: 2',
          'sources:',
          '  - name: raw_shop',
          '    tables:',
          '      - name: orders',
          '      - name: customers',
        ].join('\n')
      ),
      makeFile(
        'models/marts/fct_orders.sql',
        [
          'SELECT *',
          "FROM {{ ref('stg_orders') }}",
          'JOIN {{ref("stg_payments")}} ON 1=1',
          "LEFT JOIN {{- ref( 'dup_model' ) -}} ON 1=1",
          "LEFT JOIN {{ ref('missing_model') }} ON 1=1",
          "LEFT JOIN {{ source('raw_shop', 'orders') }} ON 1=1",
          'LEFT JOIN {{ source("unknown_src", "tbl") }} ON 1=1',
          "{% for m in ['stg_orders'] %}",
          "  UNION ALL SELECT * FROM {{ ref('stg_orders') }}",
          '{% endfor %}',
          "{% if true %}",
          "  UNION ALL SELECT * FROM {{ source('raw_shop', 'customers') }}",
          '{% endif %}',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    const out = Array.from(graph.imports.get('models/marts/fct_orders.sql')!).sort();

    expect(out).toEqual([
      'models/staging/sources.yml',
      'models/staging/stg_orders.sql',
      'models/staging/stg_payments.sql',
    ]);
    expect(graph.edgeKinds?.get(makeEdgeKey('models/marts/fct_orders.sql', 'models/staging/stg_orders.sql'))).toBe('dbt-ref');
    expect(graph.edgeKinds?.get(makeEdgeKey('models/marts/fct_orders.sql', 'models/staging/stg_payments.sql'))).toBe('dbt-ref');
    expect(graph.edgeKinds?.get(makeEdgeKey('models/marts/fct_orders.sql', 'models/staging/sources.yml'))).toBe('dbt-ref');
  });

  it('registry: supports CREATE TABLE/VIEW, OR REPLACE, IF NOT EXISTS, temp local-only, and abstains on duplicate definitions', () => {
    const files: ValidatedFile[] = [
      makeFile('ddl/base.sql', 'CREATE TABLE users (id INT);\n'),
      makeFile('ddl/view.sql', 'CREATE OR REPLACE VIEW IF NOT EXISTS active_users AS SELECT * FROM users;\n'),
      makeFile('ddl/temp_def.sql', 'CREATE TEMPORARY TABLE scratch_buf (id INT);\nCREATE TEMP TABLE scratch_buf2 (id INT);\n'),
      makeFile('ddl/dup1.sql', 'CREATE TABLE shared_tbl (id INT);\n'),
      makeFile('ddl/dup2.sql', 'CREATE TABLE shared_tbl (id INT);\n'),
      makeFile(
        'queries/consumer.sql',
        [
          'SELECT * FROM active_users',
          'JOIN scratch_buf ON 1=1',
          'JOIN scratch_buf2 ON 1=1',
          'JOIN shared_tbl ON 1=1',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('ddl/view.sql')!)).toEqual(['ddl/base.sql']);
    expect(Array.from(graph.imports.get('queries/consumer.sql')!)).toEqual(['ddl/view.sql']);
    expect(graph.edgeKinds?.get(makeEdgeKey('ddl/view.sql', 'ddl/base.sql'))).toBe('sql-lineage');
  });

  it('references: resolves FROM, JOIN, INSERT INTO, UPDATE, DELETE FROM with schema-qualified, quoted, and case-insensitive identifiers', () => {
    const files: ValidatedFile[] = [
      makeFile('ddl/orders.sql', 'CREATE TABLE analytics.Orders (id INT);\n'),
      makeFile('ddl/audit.sql', 'CREATE TABLE `AuditLog` (id INT);\n'),
      makeFile('ddl/flags.sql', 'CREATE TABLE [feature_flags] (id INT);\n'),
      makeFile('ddl/staging.sql', 'CREATE TABLE staging_items (id INT);\n'),
      makeFile('ddl/sales_items.sql', 'CREATE TABLE sales.items (id INT);\n'),
      makeFile('ddl/billing_items.sql', 'CREATE TABLE billing.items (id INT);\n'),
      makeFile(
        'jobs/run.sql',
        [
          'SELECT * FROM db.analytics."ORDERS"',
          'INNER JOIN "auditlog" ON 1=1',
          'LEFT JOIN `FEATURE_FLAGS` ON 1=1;',
          'INSERT INTO staging_items (id) VALUES (1);',
          'UPDATE sales.items SET id = 2;',
          'DELETE FROM billing.items WHERE id = 3;',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('jobs/run.sql')!).sort()).toEqual([
      'ddl/audit.sql',
      'ddl/billing_items.sql',
      'ddl/flags.sql',
      'ddl/orders.sql',
      'ddl/sales_items.sql',
      'ddl/staging.sql',
    ]);
  });

  it('exclusions: CTE shadowing, chained/recursive CTEs, table functions, comments, and strings produce no false edges', () => {
    const files: ValidatedFile[] = [
      makeFile('ddl/orders.sql', 'CREATE TABLE orders (id INT);\n'),
      makeFile('ddl/real_ref.sql', 'SELECT 1;\n'),
      makeFile(
        'queries/cte.sql',
        [
          'WITH RECURSIVE orders AS (',
          '  SELECT 1 AS id',
          '), chained AS (',
          '  SELECT id FROM orders',
          ')',
          'SELECT * FROM chained',
          'JOIN generate_series(1, 5) AS g ON 1=1',
          'JOIN (SELECT 1 AS x) sub ON 1=1;',
          '-- FROM orders',
          "/* JOIN orders ON 1=1; {{ ref('real_ref') }} */",
          "SELECT 'FROM orders; {{ ref(\"real_ref\") }}';",
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('queries/cte.sql')!)).toEqual([]);
  });

  it('Python -> SQL: emits sql-lineage edge only for explicit .sql path strings, never plain table names', () => {
    const files: ValidatedFile[] = [
      makeFile('sql/orders.sql', 'CREATE TABLE orders (id INT);\n'),
      makeFile('sql/reports/monthly.sql', 'SELECT * FROM orders;\n'),
      makeFile(
        'pipeline/runner.py',
        [
          'SQL_PATH = "sql/reports/monthly.sql"',
          'TABLE_NAME = "orders"',
          'QUERY = "SELECT * FROM orders"',
          '# "sql/orders.sql"',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('pipeline/runner.py')!)).toEqual(['sql/reports/monthly.sql']);
    expect(graph.edgeKinds?.get(makeEdgeKey('pipeline/runner.py', 'sql/reports/monthly.sql'))).toBe('sql-lineage');
  });

  it('integration: .sql seed expands 1–2 hops via dbt-ref and sql-lineage edges', () => {
    const files: ValidatedFile[] = [
      makeFile('ddl/raw_ledger.sql', 'CREATE TABLE raw_ledger (id INT);\n'),
      makeFile('models/stg_ledger.sql', 'SELECT * FROM raw_ledger;\n'),
      makeFile('models/mart_quantum_balance.sql', "SELECT * FROM {{ ref('stg_ledger') }};\n"),
      makeFile('models/unrelated_marketing.sql', 'SELECT * FROM campaigns;\n'),
    ];

    const result = selectTaskFiles(files, 'fix mart_quantum_balance calculation');
    const selected = new Set(result.selectedFiles.map(f => f.relativePath));

    expect(selected.has('models/mart_quantum_balance.sql')).toBe(true);
    expect(selected.has('models/stg_ledger.sql')).toBe(true);
    expect(selected.has('ddl/raw_ledger.sql')).toBe(true);
    expect(selected.has('models/unrelated_marketing.sql')).toBe(false);
  });

  it('determinism: reversed input order produces identical edges and edge kinds', () => {
    const files: ValidatedFile[] = [
      makeFile('ddl/base.sql', 'CREATE TABLE accounts (id INT);\n'),
      makeFile('models/stg_accounts.sql', 'SELECT * FROM accounts;\n'),
      makeFile('models/mart_accounts.sql', "SELECT * FROM {{ ref('stg_accounts') }};\n"),
      makeFile('jobs/export.py', 'REPORT = "models/mart_accounts.sql"\n'),
    ];

    const normalize = (g: ReturnType<typeof buildLocalDependencyGraph>) => ({
      imports: Array.from(g.imports.entries())
        .map(([k, v]) => [k, Array.from(v).sort()] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
      importedBy: Array.from(g.importedBy.entries())
        .map(([k, v]) => [k, Array.from(v).sort()] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
      edgeKinds: Array.from(g.edgeKinds?.entries() ?? []).sort(([a], [b]) => a.localeCompare(b)),
    });

    const fwd = buildLocalDependencyGraph(files);
    const rev = buildLocalDependencyGraph([...files].reverse());
    expect(normalize(fwd)).toEqual(normalize(rev));
  });
});
