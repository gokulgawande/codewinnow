import { describe, it, expect } from 'vitest';
import {
  splitIdentifier,
  stemTerm,
  parseTaskQuery,
  hashTaskDescription,
  buildLocalDependencyGraph,
  parsePythonImports,
  selectTaskFiles,
  detectTestIntent,
  isTestFile,
  ALGORITHM_VERSION,
  WEIGHT_PATH_EXACT,
  WEIGHT_PATH_SUBTOKEN,
} from './selector.js';
import { ValidatedFile } from './types.js';

describe('Task-Aware Selector Unit Tests', () => {
  describe('Identifier Normalization and Stemming', () => {
    it('should split camelCase, PascalCase, snake_case, and kebab-case identifiers', () => {
      expect(splitIdentifier('getFiles')).toContain('get');
      expect(splitIdentifier('getFiles')).toContain('files');
      expect(splitIdentifier('AggregateSizeExceededError')).toContain('aggregate');
      expect(splitIdentifier('AggregateSizeExceededError')).toContain('size');
      expect(splitIdentifier('AggregateSizeExceededError')).toContain('exceeded');
      expect(splitIdentifier('AggregateSizeExceededError')).toContain('error');
      expect(splitIdentifier('auth_service_impl')).toContain('auth');
      expect(splitIdentifier('auth_service_impl')).toContain('service');
      expect(splitIdentifier('auth_service_impl')).toContain('impl');
      expect(splitIdentifier('rate-limiter-middleware')).toContain('rate');
      expect(splitIdentifier('rate-limiter-middleware')).toContain('limiter');
      expect(splitIdentifier('rate-limiter-middleware')).toContain('middleware');
    });

    it('should split dot-separated and path-like specifiers', () => {
      const tokens = splitIdentifier('src/controllers/auth.controller.ts');
      expect(tokens).toContain('src');
      expect(tokens).toContain('controllers');
      expect(tokens).toContain('auth');
      expect(tokens).toContain('controller');
      expect(tokens).toContain('ts');
    });

    it('should stem common software inflections deterministically', () => {
      expect(stemTerm('repositories')).toBe('repository');
      expect(stemTerm('directories')).toBe('directory');
      expect(stemTerm('scanning')).toBe('scan');
      expect(stemTerm('customization')).toBe('customizat');
      expect(stemTerm('customizations')).toBe('customizat');
      expect(stemTerm('endpoints')).toBe('endpoint');
      expect(stemTerm('connections')).toBe('connect');
      expect(stemTerm('auth')).toBe('auth');
    });

    it('should parse task descriptions, strip stop words, and expand aliases', () => {
      const query = parseTaskQuery('Implement configuration for authentication utilities in directories');
      expect(query.rawTerms).toContain('configuration');
      expect(query.rawTerms).toContain('config'); // alias
      expect(query.rawTerms).toContain('authentication');
      expect(query.rawTerms).toContain('auth'); // alias
      expect(query.rawTerms).toContain('utilities');
      expect(query.rawTerms).toContain('utils'); // alias
      expect(query.rawTerms).toContain('directories');
      expect(query.rawTerms).toContain('dir'); // alias

      // Generic stop words should be stripped
      expect(query.rawTerms).not.toContain('for');
      expect(query.rawTerms).not.toContain('in');
      expect(query.rawTerms).not.toContain('implement');
    });

    it('should reject empty or whitespace-only task descriptions', () => {
      expect(() => parseTaskQuery('')).toThrow('Task description cannot be empty or whitespace');
      expect(() => parseTaskQuery('   \t\n  ')).toThrow('Task description cannot be empty or whitespace');
    });

    it('should compute deterministic SHA-256 hash of task descriptions', () => {
      const hash1 = hashTaskDescription('Add rate limiting to login endpoint');
      const hash2 = hashTaskDescription('  Add rate limiting to login endpoint  ');
      expect(hash1).toBe(hash2);
      expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('Local Dependency Graph Construction and Safety', () => {
    it('should resolve relative TypeScript and JavaScript imports and exports', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/index.ts',
          content: "import { helper } from './utils.js';\nexport * from './config.js';",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/utils.ts',
          content: "export function helper() { return 1; }",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/config.ts',
          content: "export const port = 3000;",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(graph.imports.get('src/index.ts')?.has('src/utils.ts')).toBe(true);
      expect(graph.imports.get('src/index.ts')?.has('src/config.ts')).toBe(true);
      expect(graph.importedBy.get('src/utils.ts')?.has('src/index.ts')).toBe(true);
      expect(graph.importedBy.get('src/config.ts')?.has('src/index.ts')).toBe(true);
    });

    it('should resolve index files and dynamic require / import', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/server.ts',
          content: "const auth = require('./services');\nconst mod = import('./handlers/index.js');",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/services/index.ts',
          content: "export const authService = {};",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/handlers/index.ts',
          content: "export const handler = () => {};",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(graph.imports.get('src/server.ts')?.has('src/services/index.ts')).toBe(true);
      expect(graph.imports.get('src/server.ts')?.has('src/handlers/index.ts')).toBe(true);
    });

    it('should ignore external package imports and non-code files', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/app.ts',
          content: "import express from 'express';\nimport * as path from 'node:path';",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'README.md',
          content: "import express from 'express';",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(graph.imports.get('src/app.ts')?.size).toBe(0);
      expect(graph.imports.get('README.md')?.size).toBe(0);
    });

    it('should safely handle cyclic import graphs without infinite recursion', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/a.ts',
          content: "import { b } from './b.js'; export const a = 1; export const moduleAlpha = true;",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/b.ts',
          content: "import { c } from './c.js'; export const b = 2;",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/c.ts',
          content: "import { a } from './a.js'; export const c = 3;",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(graph.imports.get('src/a.ts')?.has('src/b.ts')).toBe(true);
      expect(graph.imports.get('src/b.ts')?.has('src/c.ts')).toBe(true);
      expect(graph.imports.get('src/c.ts')?.has('src/a.ts')).toBe(true);

      // selectTaskFiles should handle cycles safely and terminate
      const result = selectTaskFiles(files, 'moduleAlpha constant');
      expect(result.selectedFiles.length).toBeGreaterThan(0);
    });
  });

  describe('Selection Decisions, Reason Codes, and Manifest Metadata', () => {
    it('should assign correct reason codes for path match, content match, and graph dependency', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/crypto.ts',
          content: 'export function hashPassword(pwd: string) { return pwd; }',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/auth.ts',
          content: "import { hashPassword } from './crypto.js'; export function authenticate() { hashPassword('test'); }",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/unrelated.ts',
          content: 'export const unrelatedConstant = 42;',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const result = selectTaskFiles(files, 'Enforce password hash in crypto authentication', { explain: true });
      const cryptoDecision = result.metadata.decisions.find(d => d.path === 'src/crypto.ts');
      const authDecision = result.metadata.decisions.find(d => d.path === 'src/auth.ts');

      expect(cryptoDecision).toBeDefined();
      expect(cryptoDecision?.reasons).toContain('path-term-match');
      expect(cryptoDecision?.reasons).toContain('content-term-match');

      expect(authDecision).toBeDefined();
      expect(authDecision?.reasons).toContain('path-term-match');
      expect(authDecision?.reasons).toContain('local-importer-dependency');

      // Unrelated file should not be selected
      expect(result.metadata.decisions.some(d => d.path === 'src/unrelated.ts')).toBe(false);
    });

    it('should output deterministic sorting by relativePath regardless of score ranking', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/z-module.ts',
          content: 'export const token = "abc"; export const secret = "xyz"; export const token2 = "123";',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/a-module.ts',
          content: 'export const token = "def"; export const secret = "uvw";',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/m-module.ts',
          content: 'export const token = "ghi"; export const secret = "123"; export const secret2 = "456";',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const result = selectTaskFiles(files, 'token secret');
      const paths = result.selectedFiles.map(f => f.relativePath);

      // Final output order must always be alphabetical by path
      expect(paths).toEqual(['src/a-module.ts', 'src/m-module.ts', 'src/z-module.ts']);
    });

    it('should select a relevant dependency solely through graph relevance when it meets threshold', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/payment-service.ts',
          content: "import { signTransaction } from './crypto-util.js'; export function processPayment() { return signTransaction(); }",
          bytes: 150,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/crypto-util.ts',
          // Contains zero words from query "process payment workflow"
          content: "export function signTransaction(): string { return 'sig'; }",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/unrelated.ts',
          content: 'export const UNRELATED = 42;',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      // Query terms: 'payment', 'process' (neither appears in crypto-util.ts)
      const result = selectTaskFiles(files, 'process payment workflow');
      const paths = result.selectedFiles.map(f => f.relativePath);

      // crypto-util.ts must be selected via local-import-dependency
      expect(paths).toContain('src/payment-service.ts');
      expect(paths).toContain('src/crypto-util.ts');
      expect(paths).not.toContain('src/unrelated.ts');

      const cryptoDecision = result.metadata.decisions.find(d => d.path === 'src/crypto-util.ts');
      expect(cryptoDecision).toBeDefined();
      expect(cryptoDecision?.reasons).toContain('local-import-dependency');
      expect(cryptoDecision?.supportingPaths).toContain('src/payment-service.ts');
      expect(cryptoDecision?.matchedTerms).toBeUndefined(); // zero lexical matches
    });

    it('should exclude unrelated files that have no lexical match and no graph connection', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/service.ts',
          content: 'export function authenticate() { return true; }',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/orphan.ts',
          content: 'export function entirelyUnrelated() { return 123; }',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const result = selectTaskFiles(files, 'authenticate user');
      const paths = result.selectedFiles.map(f => f.relativePath);
      expect(paths).toEqual(['src/service.ts']);
      expect(paths).not.toContain('src/orphan.ts');
    });

    it('should produce identical results, scores, and metadata on repeated runs (Determinism)', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/service.ts',
          content: 'export class AuthService { verify() {} }',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/controller.ts',
          content: "import { AuthService } from './service.js'; export class AuthController {}",
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const run1 = selectTaskFiles(files, 'AuthService verification in controller');
      const run2 = selectTaskFiles(files, 'AuthService verification in controller');

      expect(run1.metadata.algorithmVersion).toBe(ALGORITHM_VERSION);
      expect(run1.metadata.taskQueryHash).toBe(run2.metadata.taskQueryHash);
      expect(run1.metadata.decisions).toEqual(run2.metadata.decisions);
      expect(run1.selectedFiles.map(f => f.relativePath)).toEqual(run2.selectedFiles.map(f => f.relativePath));
    });

    it('should fail closed when task produces zero matching files', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/server.ts',
          content: 'const express = require("express"); app.listen(3000);',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      expect(() => selectTaskFiles(files, 'quantum teleportation entanglement matrix')).toThrow(
        'Task-aware selection found no relevant files for the specified task.'
      );
    });
  });

  describe('Token Budget Guard', () => {
    it('should greedily select subset that satisfies token budget', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/primary.ts',
          content: 'export function primary() { return "primary match for token accounting"; }',
          bytes: 200,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/secondary.ts',
          content: 'export function secondary() { return "secondary match for token accounting with lots and lots of extra padding content"; }',
          bytes: 500,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      // Give a budget large enough for one file but not both
      const result = selectTaskFiles(files, 'primary token accounting', {
        maxOutputTokens: 60,
      });

      expect(result.metadata.tokenBudget).toBeDefined();
      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(result.selectedFiles.length).toBe(1);
      expect(result.selectedFiles[0].relativePath).toBe('src/primary.ts');
    });

    it('should prefer a smaller useful file over a large file under tight budget (utility density ranking)', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/large-feature.ts',
          // High lexical count but very large token footprint (~250 tokens)
          content: 'token accounting '.repeat(50),
          bytes: 1000,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/small-feature.ts',
          // Compact token footprint (~10 tokens) with high utility density
          content: 'export const tokenAccounting = true;',
          bytes: 50,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      // Budget allows small file (~35 formatted tokens) but cannot fit large file (~250 formatted tokens)
      const result = selectTaskFiles(files, 'token accounting', {
        maxOutputTokens: 65,
      });

      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(result.selectedFiles.map(f => f.relativePath)).toEqual(['src/small-feature.ts']);
    });

    it('should break utility density ties deterministically using stable criteria', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/z-tied.ts',
          content: 'export const tokenAccounting = 1;',
          bytes: 50,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/a-tied.ts',
          content: 'export const tokenAccounting = 1;',
          bytes: 50,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      // Both files have identical scores and token counts (~22 tokens each); budget 30 fits only one
      const result = selectTaskFiles(files, 'token accounting', {
        maxOutputTokens: 30,
      });

      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(result.selectedFiles.length).toBe(1);
      expect(result.selectedFiles[0].relativePath).toBe('src/a-tied.ts');
    });

    it('should satisfy a feasible constrained budget', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/mod1.ts',
          content: 'export const tokenConfig = 1;',
          bytes: 50,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/mod2.ts',
          content: 'export const tokenParser = 2;',
          bytes: 50,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/mod3.ts',
          content: 'export const tokenValidator = 3;',
          bytes: 50,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      // Constrained budget (55 tokens) fits 2 files (~45 tokens) but not all 3 (~68 tokens)
      const result = selectTaskFiles(files, 'token config parser validator', {
        maxOutputTokens: 55,
      });

      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(result.selectedFiles.length).toBe(2);
    });

    it('should fail closed when budget is too small to fit any file', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/large.ts',
          content: 'token accounting '.repeat(100),
          bytes: 2000,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const result = selectTaskFiles(files, 'token accounting', {
        maxOutputTokens: 5,
      });

      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(false);
      expect(result.selectedFiles.length).toBe(0);
      expect(result.metadata.tokenBudget?.selectedTokens).toBe(0);
    });

    it('should guarantee final formatted serialized output does not exceed the hard token limit', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/a.ts',
          content: 'export const alphaToken = "alpha content for accounting";',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'src/b.ts',
          content: 'export const betaToken = "beta content for accounting";',
          bytes: 100,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const budget = 55;
      const result = selectTaskFiles(files, 'token accounting', {
        maxOutputTokens: budget,
        format: 'markdown',
      });

      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(result.selectedFiles.length).toBeGreaterThan(0);

      // Verify the final output tokens match and are <= budget
      expect(result.metadata.tokenBudget!.selectedTokens).toBeLessThanOrEqual(budget);
    });
  });

  describe('Test-Intent Detection & Regression-Coverage Selection (Issue 2)', () => {
    const syntheticRepo: ValidatedFile[] = [
      {
        relativePath: 'src/application/coverage_aware_ranking.py',
        content: 'def rank_cross_channel_coverage(receipts):\n    # stable tie-break by draft_id when published_at is identical\n    return sorted(receipts, key=lambda r: (r.published_at, r.draft_id))\n',
        bytes: 170,
        redacted: false,
        redactionsByRule: {},
      },
      {
        relativePath: 'src/engines/ingestion/deduplication.py',
        content: 'def deduplicate_successful_receipts(receipts, draft_id):\n    # deduplicate cross-channel receipts with identical timestamps\n    return list({r.draft_id: r for r in receipts}.values())\n',
        bytes: 185,
        redacted: false,
        redactionsByRule: {},
      },
      {
        relativePath: 'tests/test_coverage_ranker_regression.py',
        content: 'def test_cross_channel_coverage_deduplication_identical_timestamps():\n    # regression test for deterministic tie-break on identical published_at\n    receipts = []\n    assert len(receipts) == 0\n',
        bytes: 192,
        redacted: false,
        redactionsByRule: {},
      },
      {
        relativePath: 'tests/test_unrelated_auth.py',
        content: 'def test_login_service_file():\n    service = "auth"\n    assert service == "auth"\n',
        bytes: 82,
        redacted: false,
        redactionsByRule: {},
      },
      {
        relativePath: 'src/shared/billing_service.py',
        content: 'def calculate_invoice_service(file_id):\n    return {"service": "billing", "file": file_id}\n',
        bytes: 95,
        redacted: false,
        redactionsByRule: {},
      },
    ];

    it('detects explicit test intent without falsely triggering on domain "coverage"', () => {
      expect(detectTestIntent('Add regression tests for the coverage ranker.')).toBe(true);
      expect(detectTestIntent('Fix this bug and add a unit test.')).toBe(true);
      expect(detectTestIntent('Improve test coverage for request handling.')).toBe(true);
      expect(detectTestIntent('Add focused regression coverage for the ranker.')).toBe(true);

      expect(detectTestIntent('Explain how the coverage ranker calculates opportunity scores.')).toBe(false);
      expect(detectTestIntent('Refactor the coverage service implementation.')).toBe(false);
    });

    it('identifies test files across TS/JS and Python naming conventions without misclassifying non-code files', () => {
      expect(isTestFile('src/index.test.ts')).toBe(true);
      expect(isTestFile('src/app.spec.tsx')).toBe(true);
      expect(isTestFile('tests/sample/test_relevant_regression.py')).toBe(true);
      expect(isTestFile('src/billing_test.py')).toBe(true);
      expect(isTestFile('test/unit/helper.py')).toBe(true);
      expect(isTestFile('fixtures/test_data.json')).toBe(false);
      expect(isTestFile('src/application/coverage_aware_ranking.py')).toBe(false);
    });

    it('does not false-positive detectTestIntent on "focused coverage" or "OpenAPI spec"', () => {
      expect(detectTestIntent('Implement focused coverage ranking for opportunities')).toBe(false);
      expect(detectTestIntent('Fix OpenAPI spec validation in schema loader')).toBe(false);
      expect(detectTestIntent('Add focused regression coverage for the ranker')).toBe(true);
    });

    it('Test A: Explicit regression-test task selects relevant implementation and regression test', () => {
      const result = selectTaskFiles(
        syntheticRepo,
        'Make cross-channel coverage deduplication deterministic when receipts have identical published_at timestamps, and add focused regression coverage for the ranker.'
      );

      const selectedPaths = result.selectedFiles.map(f => f.relativePath);
      expect(selectedPaths).toContain('src/application/coverage_aware_ranking.py');
      expect(selectedPaths).toContain('src/engines/ingestion/deduplication.py');
      expect(selectedPaths).toContain('tests/test_coverage_ranker_regression.py');
      expect(selectedPaths).not.toContain('tests/test_unrelated_auth.py');
      expect(selectedPaths).not.toContain('src/shared/billing_service.py');

      const testDecision = result.metadata.decisions.find(
        d => d.path === 'tests/test_coverage_ranker_regression.py'
      );
      expect(testDecision?.reasons).toContain('test-intent-match');
    });

    it('Test B: Implementation-only task prioritizes production files and does not indiscriminately select unrelated tests', () => {
      const result = selectTaskFiles(
        syntheticRepo,
        'Explain how cross-channel coverage deduplication handles identical published_at timestamps in the ranker.'
      );

      const selectedPaths = result.selectedFiles.map(f => f.relativePath);
      expect(selectedPaths).toContain('src/application/coverage_aware_ranking.py');
      expect(selectedPaths).toContain('src/engines/ingestion/deduplication.py');
      expect(selectedPaths).not.toContain('tests/test_unrelated_auth.py');
      expect(selectedPaths).not.toContain('src/shared/billing_service.py');
    });

    it('Test C: Generic terminology (test, coverage, service, file) does not let unrelated files dominate', () => {
      const genericRepo: ValidatedFile[] = [
        {
          relativePath: 'src/coverage_ranker.ts',
          content: 'export function rankDeterministicDeduplication() { return []; }',
          bytes: 61,
          redacted: false,
          redactionsByRule: {},
        },
        {
          relativePath: 'tests/test_generic_service.ts',
          content: 'export function testCoverageServiceFile() { return "test coverage service file"; }',
          bytes: 82,
          redacted: false,
          redactionsByRule: {},
        },
      ];

      const result = selectTaskFiles(
        genericRepo,
        'Fix deterministic deduplication in ranker and add a test for the service file.'
      );
      const selectedPaths = result.selectedFiles.map(f => f.relativePath);
      expect(selectedPaths).toContain('src/coverage_ranker.ts');
      expect(selectedPaths).not.toContain('tests/test_generic_service.ts');
    });

    it('Test D: Preserves determinism, stable tie-breaking, budget enforcement, and precision/recall on labelled fixture', () => {
      const task = 'Add regression coverage for cross-channel deduplication ranker tie-break on identical published_at timestamps.';
      const run1 = selectTaskFiles(syntheticRepo, task, { explain: true });
      const run2 = selectTaskFiles(syntheticRepo, task, { explain: true });

      expect(run1.selectedFiles.map(f => f.relativePath)).toEqual(run2.selectedFiles.map(f => f.relativePath));
      expect(run1.metadata.decisions).toEqual(run2.metadata.decisions);

      // Labelled precision & recall against synthetic ground truth
      const relevantTruth = new Set([
        'src/application/coverage_aware_ranking.py',
        'src/engines/ingestion/deduplication.py',
        'tests/test_coverage_ranker_regression.py',
      ]);
      const predicted = new Set(run1.selectedFiles.map(f => f.relativePath));
      const truePositives = [...predicted].filter(p => relevantTruth.has(p)).length;
      const precision = truePositives / predicted.size;
      const recall = truePositives / relevantTruth.size;
      expect(precision).toBe(1.0);
      expect(recall).toBe(1.0);

      // Token-budget enforcement still works cleanly
      const budgeted = selectTaskFiles(syntheticRepo, task, { maxOutputTokens: 120 });
      expect(budgeted.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(budgeted.metadata.tokenBudget!.selectedTokens).toBeLessThanOrEqual(120);
    });
  });

  describe('Python Import-Graph Support (Issue 4)', () => {
    function makePyFile(relativePath: string, content: string): ValidatedFile {
      return {
        relativePath,
        content,
        bytes: Buffer.byteLength(content, 'utf-8'),
        redacted: false,
        redactionsByRule: {},
      };
    }

    it('A & C: Resolves absolute imports, aliases, parenthesized imports, and __init__.py packages', () => {
      const files: ValidatedFile[] = [
        makePyFile('pkg/__init__.py', 'from pkg.submod import helper\n'),
        makePyFile('pkg/submod.py', 'def helper():\n    return 1\n'),
        makePyFile('pkg/service.py', [
          'import pkg.submod',
          'import pkg.submod as sm',
          'from pkg import helper_alias',
          'from pkg.models import (',
          '    Item,',
          '    Order as OrderModel,',
          ')',
        ].join('\n')),
        makePyFile('pkg/models.py', 'class Item:\n    pass\nclass Order:\n    pass\n'),
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.imports.get('pkg/service.py')!).sort()).toEqual([
        'pkg/__init__.py',
        'pkg/models.py',
        'pkg/submod.py',
      ]);
      expect(Array.from(graph.imports.get('pkg/__init__.py')!)).toEqual(['pkg/submod.py']);
    });

    it('B: Resolves relative imports including parent-directory (..) imports', () => {
      const files: ValidatedFile[] = [
        makePyFile('src/application/__init__.py', ''),
        makePyFile('src/application/service.py', 'class CoverageService:\n    pass\n'),
        makePyFile('src/domain/__init__.py', ''),
        makePyFile('src/domain/sibling.py', 'def sibling_fn():\n    return True\n'),
        makePyFile('src/domain/consumer.py', [
          'from .sibling import sibling_fn',
          'from ..application.service import CoverageService',
          'from . import sibling',
        ].join('\n')),
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.imports.get('src/domain/consumer.py')!).sort()).toEqual([
        'src/application/__init__.py',
        'src/application/service.py',
        'src/domain/__init__.py',
        'src/domain/sibling.py',
      ]);
    });

    it('D: Discovers incoming importer relationships (importedBy)', () => {
      const files: ValidatedFile[] = [
        makePyFile('src/core/ranker.py', 'def rank_items():\n    return []\n'),
        makePyFile('src/api/handler.py', 'from src.core.ranker import rank_items\n'),
        makePyFile('tests/test_ranker.py', 'from src.core.ranker import rank_items\n'),
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.importedBy.get('src/core/ranker.py')!).sort()).toEqual([
        'src/api/handler.py',
        'tests/test_ranker.py',
      ]);
    });

    it('E: Discovers relevant Python regression test via graph expansion when task requests regression coverage', () => {
      const files: ValidatedFile[] = [
        makePyFile('src/application/ranker.py', 'def deterministic_tie_break_ranker(items):\n    return sorted(items)\n'),
        makePyFile('tests/test_ranker_regression.py', [
          'from src.application.ranker import deterministic_tie_break_ranker',
          'def test_tie_break_behavior():',
          '    assert deterministic_tie_break_ranker([2, 1]) == [1, 2]',
        ].join('\n')),
        makePyFile('tests/test_unrelated.py', 'def test_other():\n    assert True\n'),
      ];

      const result = selectTaskFiles(
        files,
        'Fix deterministic_tie_break_ranker and add regression tests for it.'
      );
      const selectedPaths = result.selectedFiles.map(f => f.relativePath);
      expect(selectedPaths).toContain('src/application/ranker.py');
      expect(selectedPaths).toContain('tests/test_ranker_regression.py');
      expect(selectedPaths).not.toContain('tests/test_unrelated.py');

      const testDecision = result.metadata.decisions.find(d => d.path === 'tests/test_ranker_regression.py');
      expect(testDecision?.reasons).toContain('local-importer-dependency');
      expect(testDecision?.supportingPaths).toContain('src/application/ranker.py');
    });

    it('F & G: Ignores stdlib/third-party imports, comments, and string literals', () => {
      const files: ValidatedFile[] = [
        makePyFile('src/app.py', [
          'from __future__ import annotations',
          'import os, sys, sqlite3, datetime',
          'import pytest',
          'from pydantic import BaseModel',
          '# import src.secret_module',
          '# from src.other_module import Secret',
          'DOC = """',
          'import src.secret_module',
          'from src.other_module import Secret',
          '"""',
          'SQL = "from src.other_module import Secret"',
        ].join('\n')),
        makePyFile('src/secret_module.py', 'SECRET = 1\n'),
        makePyFile('src/other_module.py', 'class Secret:\n    pass\n'),
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(graph.imports.get('src/app.py')!.size).toBe(0);
      expect(graph.importedBy.get('src/secret_module.py')!.size).toBe(0);
      expect(graph.importedBy.get('src/other_module.py')!.size).toBe(0);
    });

    it('H: Ignores dynamic imports and ambiguous multi-root modules without speculative edges', () => {
      const files: ValidatedFile[] = [
        makePyFile('src/loader.py', [
          'import importlib',
          'mod1 = __import__("src.real_mod")',
          'mod2 = importlib.import_module("src.real_mod")',
          'import shared_ambiguous',
        ].join('\n')),
        makePyFile('src/real_mod.py', 'VALUE = 1\n'),
        makePyFile('shared_ambiguous.py', 'A = 1\n'),
        makePyFile('src/shared_ambiguous.py', 'B = 2\n'),
      ];

      const graph = buildLocalDependencyGraph(files);
      expect(graph.imports.get('src/loader.py')!.size).toBe(0);
    });

    it('I: Two-hop expansion respects MAX_GRAPH_HOPS = 2 and score decay', () => {
      const files: ValidatedFile[] = [
        makePyFile('src/seed_quantum_ranker.py', 'from src.hop1 import fn1\ndef seed_quantum_ranker():\n    return fn1()\n'),
        makePyFile('src/hop1.py', 'from src.hop2 import fn2\ndef fn1():\n    return fn2()\n'),
        makePyFile('src/hop2.py', 'from src.hop3 import fn3\ndef fn2():\n    return fn3()\n'),
        makePyFile('src/hop3.py', 'def fn3():\n    return 42\n'),
      ];

      const result = selectTaskFiles(files, 'update seed_quantum_ranker logic');
      const selectedPaths = result.selectedFiles.map(f => f.relativePath);
      expect(selectedPaths).toContain('src/seed_quantum_ranker.py');
      expect(selectedPaths).toContain('src/hop1.py');
      expect(selectedPaths).toContain('src/hop2.py');
      expect(selectedPaths).not.toContain('src/hop3.py');

      const seedScore = result.metadata.decisions.find(d => d.path === 'src/seed_quantum_ranker.py')!.score;
      const hop1Score = result.metadata.decisions.find(d => d.path === 'src/hop1.py')!.score;
      const hop2Score = result.metadata.decisions.find(d => d.path === 'src/hop2.py')!.score;
      expect(seedScore).toBeGreaterThan(hop1Score);
      expect(hop1Score).toBeGreaterThan(hop2Score);
    });

    it('J & K: Graph expansion is deterministic across repeated runs and preserves TS/JS graph behavior', () => {
      const mixedFiles: ValidatedFile[] = [
        makePyFile('src/py_entry.py', 'from src.py_dep import dep_fn\ndef py_entry():\n    return dep_fn()\n'),
        makePyFile('src/py_dep.py', 'def dep_fn():\n    return 1\n'),
        makePyFile('src/ts_entry.ts', 'import { tsDep } from "./ts_dep";\nexport function tsEntry() { return tsDep(); }\n'),
        makePyFile('src/ts_dep.ts', 'export function tsDep() { return 2; }\n'),
      ];

      const run1 = selectTaskFiles(mixedFiles, 'update py_entry and ts_entry');
      const run2 = selectTaskFiles(mixedFiles, 'update py_entry and ts_entry');
      expect(run1.selectedFiles.map(f => f.relativePath)).toEqual(run2.selectedFiles.map(f => f.relativePath));
      expect(run1.metadata.decisions).toEqual(run2.metadata.decisions);

      const graph = buildLocalDependencyGraph(mixedFiles);
      expect(Array.from(graph.imports.get('src/py_entry.py')!)).toEqual(['src/py_dep.py']);
      expect(Array.from(graph.imports.get('src/ts_entry.ts')!)).toEqual(['src/ts_dep.ts']);
    });

    it('handles LF and CRLF escaped newlines, string prefixes (r/b/u/f/rf/fr), and escaped quotes without false edges', () => {
      const snippets = [
        'x = "hello \\\nimport fake_module"\nimport real_lf',
        'x = "hello \\\r\nimport fake_module"\r\nimport real_crlf',
        'a = r"import fake"\nb = R"import fake"\nc = b"import fake"\nd = B"import fake"',
        'e = u"import fake"\nf = U"import fake"\ng = f"import {fake}"\nh = F"import {fake}"',
        'i = rf"\\\\"\nj = fr"""\nfrom fake_pkg import Fake\n"""\nk = "a \\" import fake \\\\"\nimport real_after',
      ];
      const parsed = snippets.flatMap(s => parsePythonImports(s).map(r => r.module));
      expect(parsed).toEqual(['real_lf', 'real_crlf', 'real_after']);
    });

    it('resolves mixed relative imports (from . import submod, SYMBOL) to both submod.py and __init__.py', () => {
      const files: ValidatedFile[] = [
        makePyFile('pkg/__init__.py', 'SYMBOL_FROM_INIT = 42\n'),
        makePyFile('pkg/submod.py', 'def sub_fn():\n    return 1\n'),
        makePyFile('pkg/consumer.py', 'from . import submod, SYMBOL_FROM_INIT\n'),
      ];
      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.imports.get('pkg/consumer.py')!).sort()).toEqual([
        'pkg/__init__.py',
        'pkg/submod.py',
      ]);
    });

    it('normalizes Windows backslash relativePaths and does not speculate on non-src monorepo roots', () => {
      const winFiles: ValidatedFile[] = [
        makePyFile('src\\pkg\\mod.py', 'def fn():\n    return 1\n'),
        makePyFile('src\\pkg\\caller.py', 'from pkg.mod import fn\n'),
        makePyFile('backend/custom_pkg/isolated.py', 'VAL = 1\n'),
        makePyFile('app.py', 'import custom_pkg.isolated\n'),
      ];
      const graph = buildLocalDependencyGraph(winFiles);
      expect(Array.from(graph.imports.get('src\\pkg\\caller.py')!)).toEqual(['src\\pkg\\mod.py']);
      expect(Array.from(graph.imports.get('app.py')!)).toEqual([]);
    });

    it('handles Python 3.12+ (PEP 701) nested f-strings, multiline expressions, comments, format specs, walrus, adjacent strings, and malformed constructs conservatively', () => {
      // 1-2. Nested same-quote & triple-quoted f-strings
      const case1 = 's = f"{foo("a; import fake_mod")}"\nimport real_1';
      expect(parsePythonImports(case1).map(r => r.module)).toEqual(['real_1']);

      const case2 = 's = f"""hello {foo("""\nimport fake_triple_mod\n""")}"""\nimport real_2';
      expect(parsePythonImports(case2).map(r => r.module)).toEqual(['real_2']);

      // 3. Paren inside nested f-string
      const case3 = 's = f"{foo("(")}"\nimport real_after_paren_desync';
      expect(parsePythonImports(case3).map(r => r.module)).toEqual(['real_after_paren_desync']);

      // 4. Comment with triple quotes in multiline f-string expr
      const case4 = 's = f"""{\n # note: """\n 1\n}"""\nimport real_mod';
      expect(parsePythonImports(case4).map(r => r.module)).toEqual(['real_mod']);

      // 5. Nested f-string
      const case5 = 's = f"{f\'import fake_nested\'}"\nimport real_after_nested';
      expect(parsePythonImports(case5).map(r => r.module)).toEqual(['real_after_nested']);

      // 6. Single-quoted PEP 701 multiline f-string with comments and parens
      const case6 = 's = f"{\n # comment with quote "\n foo(\n \'import fake_ml\'\n )\n}("\nimport real_pep701_single_ml';
      expect(parsePythonImports(case6).map(r => r.module)).toEqual(['real_pep701_single_ml']);

      const case6b = 's = f"{\n 1\n}"; import real_after_semicolon';
      expect(parsePythonImports(case6b).map(r => r.module)).toEqual(['real_after_semicolon']);

      // 7. Format specifier :=# (must NOT be treated as walrus)
      const case7 = 's = f"""{-42:=#10x}\n"""\nimport real_fmt_spec';
      expect(parsePythonImports(case7).map(r => r.module)).toEqual(['real_fmt_spec']);

      // 8. Parenthesized walrus expression
      const case8 = 's = f"{(y := foo(\\"import fake_walrus\\"))}"\nimport real_walrus';
      expect(parsePythonImports(case8).map(r => r.module)).toEqual(['real_walrus']);

      // 9. Adjacent keyword/string (no whitespace)
      const case9 = 'def fn():\n    return"import fake_adjacent"\nimport real_adjacent';
      expect(parsePythonImports(case9).map(r => r.module)).toEqual(['real_adjacent']);

      // 10. Nesting beyond MAX_FSTRING_DEPTH (35 levels)
      const case10 = 's = ' + 'f"{'.repeat(35) + '"import fake_deep"' + '}"'.repeat(35) + '\nimport real_deep';
      expect(parsePythonImports(case10).map(r => r.module)).toEqual(['real_deep']);

      // 11. Malformed / unclosed single-quoted & triple-quoted f-strings
      const case11a = 's = f"{foo(\nimport real_after_unclosed';
      expect(() => parsePythonImports(case11a)).not.toThrow();
      expect(parsePythonImports(case11a).map(r => r.module)).toEqual(['real_after_unclosed']);

      const case11b = 's = f"{\n foo(1)\n"\nimport real_after_unclosed_ml';
      expect(() => parsePythonImports(case11b)).not.toThrow();
      expect(parsePythonImports(case11b).map(r => r.module)).toEqual(['real_after_unclosed_ml']);

      const case11c = 's = f"""unclosed {1}\nimport fake_in_unclosed_triple';
      expect(() => parsePythonImports(case11c)).not.toThrow();
      expect(parsePythonImports(case11c).map(r => r.module)).toEqual([]);
    });

    it('dampens high-out-degree CLI/router hubs directly in ranking and preserves budget monotonicity for focused regression tests', () => {
      const fillerModules = Array.from({ length: 24 }, (_, idx) =>
        makePyFile(`src/mod_${idx}.py`, `def fn_${idx}():\n    return ${idx}\n`)
      );
      const hubImports = fillerModules.map((_, idx) => `from src.mod_${idx} import fn_${idx}`).join('\n');
      const files: ValidatedFile[] = [
        ...fillerModules,
        makePyFile('src/flywheel.py', [
          'def flywheel_scoring(items):',
          '    return sorted(items)',
        ].join('\n')),
        makePyFile('src/cli_hub.py', [
          'from src.flywheel import flywheel_scoring',
          hubImports,
          'def main_cli():',
          '    # flywheel_scoring cli_hub_note',
          '    return flywheel_scoring([1, 2])',
        ].join('\n')),
        makePyFile('tests/test_flywheel_regression.py', [
          'from src.flywheel import flywheel_scoring',
          'def test_flywheel_scoring():',
          '    # ' + 'x '.repeat(210),
          '    assert flywheel_scoring([3, 1]) == [1, 3]',
        ].join('\n')),
        makePyFile('tests/test_incidental_hub.py', [
          'from src.mod_0 import fn_0',
          'def test_mod_0():',
          '    assert fn_0() == 0',
        ].join('\n')),
      ];

      // Unbudgeted: verify directly that caller out-degree dampening ranks focused regression test ABOVE high-out-degree CLI hub
      const unbudgeted = selectTaskFiles(
        files,
        'Fix flywheel_scoring and add focused regression tests'
      );
      const cliDecision = unbudgeted.metadata.decisions.find(d => d.path === 'src/cli_hub.py')!;
      const regDecision = unbudgeted.metadata.decisions.find(d => d.path === 'tests/test_flywheel_regression.py')!;
      expect(cliDecision).toBeDefined();
      expect(regDecision).toBeDefined();
      expect(regDecision.score).toBeGreaterThan(cliDecision.score);

      // Constrained budget (310 tokens): BOTH cli_hub.py (~230 tok) and test_flywheel_regression.py (~250 tok)
      // fit individually alongside flywheel.py (~20 tok), so only caller hub dampening ensures test_flywheel_regression.py wins!
      const tight = selectTaskFiles(
        files,
        'Fix flywheel_scoring and add focused regression tests',
        { maxOutputTokens: 310 }
      );
      const larger = selectTaskFiles(
        files,
        'Fix flywheel_scoring and add focused regression tests',
        { maxOutputTokens: 900 }
      );

      const tightPaths = tight.selectedFiles.map(f => f.relativePath);
      const largerPaths = larger.selectedFiles.map(f => f.relativePath);

      expect(tightPaths).toContain('src/flywheel.py');
      expect(tightPaths).toContain('tests/test_flywheel_regression.py');
      expect(tightPaths).not.toContain('src/cli_hub.py');
      expect(tightPaths).not.toContain('tests/test_incidental_hub.py');
      expect(largerPaths).toContain('src/flywheel.py');
      expect(largerPaths).toContain('tests/test_flywheel_regression.py');
    });

    it('keeps production files as top seeds, dampens hubs, and retains focused regression test over incidental hub tests under tight budget', () => {
      const hubFiles: ValidatedFile[] = [
        makePyFile('src/ports.py', 'class Port:\n    pass\n'),
        makePyFile('src/ranker.py', 'from src.ports import Port\ndef deterministic_ranker_tie_break(items):\n    return sorted(items)\n'),
        makePyFile('tests/test_ranker_flywheel.py', [
          'from src.ranker import deterministic_ranker_tie_break',
          'from src.ports import Port',
          'def test_deterministic_ranker_tie_break():',
          '    # detailed regression test fixture ' + 'x '.repeat(80),
          '    assert deterministic_ranker_tie_break([2, 1]) == [1, 2]',
        ].join('\n')),
        makePyFile('tests/test_incidental_hub.py', 'from src.ports import Port\ndef test_port_only():\n    assert Port is not None\n'),
      ];

      const result = selectTaskFiles(
        hubFiles,
        'Fix deterministic_ranker_tie_break and add regression coverage for ranker',
        { maxOutputTokens: 215 }
      );
      const selected = result.selectedFiles.map(f => f.relativePath);
      expect(selected).toContain('src/ranker.py');
      expect(selected).toContain('tests/test_ranker_flywheel.py');
      expect(selected).not.toContain('tests/test_incidental_hub.py');
    });

    it('validates programmatic maxOutputTokens as a positive integer (rejecting 0, negative, NaN, Infinity, and floats)', () => {
      const files: ValidatedFile[] = [makePyFile('src/a.py', 'x = 1\n')];
      for (const invalid of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 100.5]) {
        expect(() => selectTaskFiles(files, 'update x', { maxOutputTokens: invalid })).toThrow(
          /Invalid maxOutputTokens: must be a positive integer\./
        );
      }
    });
  });

  describe('Strict Prefix-Monotonic Packing, Direct-Test Affinity & Full Omission Observability (Workstream 2)', () => {
    it('halts at the first non-fitting ranked item and tags smaller lower-ranked items as blocked-by-monotonic-prefix', () => {
      // alpha is highest utility density (~120 tok), beta is smaller lower-density (~25 tok)
      // At budget 100: alpha exceeds budget, so prefix halts at alpha and beta MUST be blocked (NOT slack-filled).
      // At budget 220: alpha fits, beta fits -> S(100) ⊆ S(220) guaranteed strictly.
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/alpha_reconciler.ts',
          content: 'export function reconcileLedgerAlpha() {\n' + '  // reconcile ledger alpha detail\n'.repeat(18) + '  return true;\n}\n',
          bytes: 660,
          redacted: false,
        },
        {
          relativePath: 'src/beta_ledger_helper.ts',
          content: 'export function reconcileLedgerBeta() { return "reconcile"; }\n',
          bytes: 62,
          redacted: false,
        },
      ];

      // Option B fallback: when rank #1 exceeds maxOutputTokens and 0 files fit,
      // skip past the oversized leading item instead of returning an empty packet.
      const tight = selectTaskFiles(files, 'fix reconcileLedgerAlpha reconcile ledger', {
        maxOutputTokens: 90,
        explain: true,
      });
      expect(tight.selectedFiles.map(f => f.relativePath)).toEqual(['src/beta_ledger_helper.ts']);
      expect(tight.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(tight.metadata.prefixHaltedAt).toBe('src/alpha_reconciler.ts');
      expect(tight.metadata.omittedCount).toBe(1);
      expect(tight.metadata.omissions![0].omissionReason).toBe('exceeded-remaining-budget');
      expect(tight.explanationText).toContain('Prefix Halted At  : src/alpha_reconciler.ts');
      expect(tight.explanationText).toContain('Omitted Candidates Summary:');

      // When >=1 item fits, strict prefix-monotonicity still halts and tags smaller
      // lower-ranked items as blocked-by-monotonic-prefix.
      const threeFiles: ValidatedFile[] = [
        {
          relativePath: 'src/a_tiny_first.ts',
          content: 'export function reconcileLedgerAlpha() { return "reconcileLedgerAlpha reconcile ledger"; }\n',
          bytes: 90,
          redacted: false,
        },
        {
          relativePath: 'src/b_large_second.ts',
          content: 'export function reconcileLedgerBeta() {\n' + '  // reconcile ledger alpha beta detail\n'.repeat(18) + '  return "reconcileLedgerAlpha";\n}\n',
          bytes: 720,
          redacted: false,
        },
        {
          relativePath: 'src/c_small_third.ts',
          content: 'export function reconcileLedgerGamma() { return "reconcile ledger"; }\n',
          bytes: 72,
          redacted: false,
        },
        {
          relativePath: 'src/z_unrelated_1.ts',
          content: 'export const u1 = 1;\n',
          bytes: 21,
          redacted: false,
        },
        {
          relativePath: 'src/z_unrelated_2.ts',
          content: 'export const u2 = 2;\n',
          bytes: 21,
          redacted: false,
        },
      ];
      const halted = selectTaskFiles(threeFiles, 'fix reconcileLedgerAlpha reconcile ledger', {
        maxOutputTokens: 160,
      });
      expect(halted.selectedFiles.map(f => f.relativePath)).toEqual(['src/a_tiny_first.ts']);
      expect(halted.metadata.prefixHaltedAt).toBe('src/b_large_second.ts');
      const gammaOmission = halted.metadata.omissions!.find(o => o.path === 'src/c_small_third.ts');
      expect(gammaOmission?.omissionReason).toBe('blocked-by-monotonic-prefix');
      expect(gammaOmission?.blockedByPath).toBe('src/b_large_second.ts');
      expect(gammaOmission?.fitted).toBe(true);

      // API-only 'best-fit' skips the oversized middle file and admits c_small_third.ts
      const bestFit = selectTaskFiles(threeFiles, 'fix reconcileLedgerAlpha reconcile ledger', {
        maxOutputTokens: 160,
        packingStrategy: 'best-fit',
      });
      expect(bestFit.metadata.prefixHaltedAt).toBeNull();
      expect(bestFit.selectedFiles.map(f => f.relativePath).sort()).toEqual([
        'src/a_tiny_first.ts',
        'src/c_small_third.ts',
      ]);

      // Monotonicity holds strictly across non-fallback budgets: halted ⊆ generous3
      const generous3 = selectTaskFiles(threeFiles, 'fix reconcileLedgerAlpha reconcile ledger', {
        maxOutputTokens: 600,
      });
      const haltedPaths = new Set(halted.selectedFiles.map(f => f.relativePath));
      const generous3Paths = new Set(generous3.selectedFiles.map(f => f.relativePath));
      for (const p of haltedPaths) {
        expect(generous3Paths.has(p)).toBe(true);
      }
      expect(generous3Paths.has('src/b_large_second.ts')).toBe(true);

      // Transition characterization: at budget 90 (below rank #1) Option B selects only beta;
      // once budget reaches 400 (rank #1 fits), rank #1 (alpha) enters and beta remains included.
      const generous = selectTaskFiles(files, 'fix reconcileLedgerAlpha reconcile ledger', {
        maxOutputTokens: 400,
      });
      const generousPaths = new Set(generous.selectedFiles.map(f => f.relativePath));
      expect(generousPaths.has('src/alpha_reconciler.ts')).toBe(true);
      expect(generousPaths.has('src/beta_ledger_helper.ts')).toBe(true);
    });

    it('records precise Stage A omission reasons and dependencyEdges telemetry', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/invoice_calc.ts',
          content: "import { roundCents } from './math_util.js';\nexport function computeInvoiceTotal(n: number) { return roundCents(n); }\n",
          bytes: 120,
          redacted: false,
        },
        {
          relativePath: 'src/math_util.ts',
          content: 'export function roundCents(n: number) { return Math.round(n); }\n',
          bytes: 62,
          redacted: false,
        },
        {
          relativePath: 'tests/invoice_calc.test.ts',
          content: "import { computeInvoiceTotal } from '../src/invoice_calc.js';\nexport const run = () => computeInvoiceTotal(1);\n",
          bytes: 112,
          redacted: false,
        },
        {
          relativePath: 'tests/zero_match.test.ts',
          content: "import { computeInvoiceTotal } from '../src/invoice_calc.js';\nexport const t = () => computeInvoiceTotal(2);\n",
          bytes: 109,
          redacted: false,
        },
        {
          relativePath: 'docs/notes.md',
          content: 'tiny mention of invoice\n',
          bytes: 24,
          redacted: false,
        },
        {
          relativePath: 'src/completely_unrelated.ts',
          content: 'export const rainbow = "colors";\n',
          bytes: 33,
          redacted: false,
        },
      ];

      const result = selectTaskFiles(files, 'Fix computeInvoiceTotal and add regression tests');
      expect(result.metadata.candidateCount).toBe(6);
      expect(result.metadata.selectedCount + result.metadata.omittedCount!).toBe(6);

      const mathDecision = result.metadata.decisions.find(d => d.path === 'src/math_util.ts');
      expect(mathDecision?.relationshipKind).toBe('direct-dependency');
      expect(mathDecision?.dependencyEdges?.some(e => e.peerPath === 'src/invoice_calc.ts' && e.direction === 'imported-by' && e.edgeKind === 'ts-relative' && e.hop === 1)).toBe(true);

      const directTestDecision = result.metadata.decisions.find(d => d.path === 'tests/invoice_calc.test.ts');
      expect(directTestDecision?.relationshipKind).toBe('direct-regression-test');
      expect(directTestDecision?.dependencyEdges?.some(e => e.peerPath === 'src/invoice_calc.ts' && e.direction === 'imports' && e.hop === 1)).toBe(true);

      const om = (p: string) => result.metadata.omissions!.find(o => o.path === p);
      expect(om('src/completely_unrelated.ts')?.omissionReason).toBe('no-query-or-graph-match');
      expect(om('docs/notes.md')?.omissionReason).toBe('non-code-insufficient-lexical');
    });

    it('enforces exact XML CDATA splitting overhead under tight --max-output-tokens budgets', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/cdata_payload.ts',
          content: 'export const marker = "]]]]><![CDATA[>";\nexport const ledgerToken = "value";\n',
          bytes: 80,
          redacted: false,
        },
        {
          relativePath: 'src/ledger_aux.ts',
          content: 'export const ledgerTokenAux = "aux value";\n',
          bytes: 43,
          redacted: false,
        },
      ];
      const result = selectTaskFiles(files, 'update ledgerToken', {
        format: 'xml',
        maxOutputTokens: 70,
      });
      expect(result.metadata.tokenBudget?.budgetSatisfied).toBe(true);
      expect(result.metadata.tokenBudget!.selectedTokens).toBeLessThanOrEqual(70);
    });

    it('does not falsely promote unrelated tests via concatenated substring collisions in sharesModuleStem', () => {
      const files: ValidatedFile[] = [
        {
          relativePath: 'src/rate.ts',
          content: 'export function rate() { return "rate calculation throttle"; }\n',
          bytes: 63,
          redacted: false,
        },
        {
          relativePath: 'tests/migrate_data.test.ts',
          // Imports src/rate.ts and matches only 1 term ("rate") so hasSubstantiveTestMatch is false;
          // only a false sharesModuleStem match ("migratedata".includes("rate")) could promote it.
          content: "import { rate } from '../src/rate.js';\nexport const check = () => rate();\n",
          bytes: 76,
          redacted: false,
        },
      ];
      const result = selectTaskFiles(files, 'Fix rate throttle calculation and add regression tests');
      const migrateTest = result.metadata.decisions.find(d => d.path === 'tests/migrate_data.test.ts')
        ?? result.metadata.omissions?.find(o => o.path === 'tests/migrate_data.test.ts');
      expect(migrateTest).toBeDefined();
      expect(migrateTest!.relationshipKind).toBe('incidental-test');
    });

    it('P-H4: excludes __init__.py targets from out-degree normalization without stripping their boost', () => {
      const makePy = (relativePath: string, content: string): ValidatedFile => ({
        relativePath,
        content,
        bytes: Buffer.byteLength(content, 'utf-8'),
        redacted: false,
      });

      const task = 'Fix calculate_quota overflow logic';

      // Baseline: same corpus size & doc contents so TF-IDF lexical score is identical,
      // but seed imports a single module directly (out-degree = 1) with no __init__.py targets.
      const baselineFiles = [
        makePy('pkg/pad_a.py', ''),
        makePy('pkg/sub/pad_b.py', ''),
        makePy('pkg/sub/helper.py', 'def compute_value():\n    return 1\n'),
        makePy('pkg/core/runner.py', 'from ..sub.helper import compute_value\ndef calculate_quota():\n    return compute_value()\n'),
      ];
      const baselineRes = selectTaskFiles(baselineFiles, task);
      const baselineRunner = baselineRes.metadata.decisions.find(d => d.path === 'pkg/core/runner.py');
      const baselineHelper =
        baselineRes.metadata.decisions.find(d => d.path === 'pkg/sub/helper.py') ??
        baselineRes.metadata.omissions?.find(o => o.path === 'pkg/sub/helper.py');

      // Nested package: seed imports the same single module plus two parent __init__.py edges
      const nestedFiles = [
        makePy('pkg/__init__.py', ''),
        makePy('pkg/sub/__init__.py', ''),
        makePy('pkg/sub/helper.py', 'def compute_value():\n    return 1\n'),
        makePy('pkg/core/runner.py', 'from ..sub.helper import compute_value\ndef calculate_quota():\n    return compute_value()\n'),
      ];
      const nestedRes = selectTaskFiles(nestedFiles, task);
      const nestedRunner = nestedRes.metadata.decisions.find(d => d.path === 'pkg/core/runner.py');
      const nestedHelper =
        nestedRes.metadata.decisions.find(d => d.path === 'pkg/sub/helper.py') ??
        nestedRes.metadata.omissions?.find(o => o.path === 'pkg/sub/helper.py');
      const nestedPkgInit =
        nestedRes.metadata.decisions.find(d => d.path === 'pkg/__init__.py') ??
        nestedRes.metadata.omissions?.find(o => o.path === 'pkg/__init__.py');

      expect(baselineRunner).toBeDefined();
      expect(nestedRunner).toBeDefined();
      expect(nestedRunner!.lexicalScore).toBe(baselineRunner!.lexicalScore);
      expect(baselineHelper).toBeDefined();
      expect(nestedHelper).toBeDefined();
      // Module boost must match single-module baseline (un-diluted by parent __init__.py edges)
      expect(nestedHelper!.graphBoost).toBe(baselineHelper!.graphBoost);
      // __init__.py targets still receive graph boost
      expect(nestedPkgInit).toBeDefined();
      expect(nestedPkgInit!.graphBoost).toBeGreaterThan(0);

      // All-__init__.py imports keep out-degree floor of 1 (no division by zero / NaN)
      const initOnlyFiles = [
        makePy('solo/__init__.py', 'MARKER = 1\n'),
        makePy('solo/entry.py', 'from . import MARKER\ndef calculate_quota():\n    return MARKER\n'),
      ];
      const initOnlyRes = selectTaskFiles(initOnlyFiles, task);
      const soloInit =
        initOnlyRes.metadata.decisions.find(d => d.path === 'solo/__init__.py') ??
        initOnlyRes.metadata.omissions?.find(o => o.path === 'solo/__init__.py');
      expect(soloInit).toBeDefined();
      expect(Number.isFinite(soloInit!.graphBoost)).toBe(true);
      expect(soloInit!.graphBoost).toBeGreaterThan(0);
    });
  });
});

