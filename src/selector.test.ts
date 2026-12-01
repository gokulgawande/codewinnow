import { describe, it, expect } from 'vitest';
import {
  splitIdentifier,
  stemTerm,
  parseTaskQuery,
  hashTaskDescription,
  buildLocalDependencyGraph,
  selectTaskFiles,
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
});

