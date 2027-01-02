import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { getFiles, hashIgnorePattern, IgnoreAuditCollector, readFiles } from './file-utils.js';
import { buildLocalDependencyGraph, makeEdgeKey } from './graph/index.js';
import { selectTaskFiles } from './selector.js';
import { processFull } from './processor.js';
import { buildManifest } from './manifest.js';
import { countTokens } from './tokenizer.js';
import { OutputFormat, SkippedFile } from './types.js';

interface GroundTruthCase {
  caseId: string;
  ecosystem: 'ts-js' | 'python' | 'java' | 'sql';
  split: 'dev' | 'held-out';
  taskQuery: string;
  cliOptions?: {
    format?: OutputFormat;
    ignore?: string[];
    respectGitignore?: boolean;
  };
  plantedFiles?: Record<string, string>;
  expectedEdges: Array<{ from: string; to: string; edgeKind?: string }>;
  forbiddenEdges: Array<{ from: string; to: string; reason: string }>;
  mustInclude: string[];
  shouldInclude: string[];
  mustOmitDistractors: string[];
  mustExcludePrivacy: string[];
  budgetLadder: [number, number, number];
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

describe('Milestone 1 Ground-Truth Benchmark Fixtures', () => {
  const fixturesRoot = path.resolve(__dirname, '../benchmarks/fixtures');
  const schemaPath = path.resolve(__dirname, '../schemas/manifest-v1.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
  const ajv = new Ajv({ strict: true, allErrors: true });
  addFormats(ajv);
  const validateManifest = ajv.compile(schema);

  const fixtureNames = [
    'ts-ledger-reconciler',
    'py-fulfillment-allocator',
    'java-settlement-engine',
    'java-ledger-gradle',
  ];

  for (const fixtureName of fixtureNames) {
    describe(`Fixture: ${fixtureName}`, () => {
      it('satisfies graph accuracy, privacy isolation, observability, strict budget monotonicity, and manifest 1.2.0 contracts across Markdown and XML', async () => {
        const fixtureDir = path.join(fixturesRoot, fixtureName);
        const gt: GroundTruthCase = JSON.parse(
          fs.readFileSync(path.join(fixtureDir, 'ground-truth.json'), 'utf-8')
        );

        const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), `cw-bench-${gt.caseId}-`));
        const lockedPrivateFiles: string[] = [];
        try {
          copyDirRecursive(path.join(fixtureDir, 'repo'), tmpRepo);
          // Materialize sensitive privacy traps exclusively inside os.tmpdir()
          const plantedMarkers: string[] = [];
          for (const [relPath, content] of Object.entries(gt.plantedFiles ?? {})) {
            const absTarget = path.join(tmpRepo, relPath);
            fs.mkdirSync(path.dirname(absTarget), { recursive: true });
            fs.writeFileSync(absTarget, content, 'utf-8');
            const firstToken = content.trim().split(/\s+/)[0];
            if (firstToken && firstToken.includes('SYNTHETIC_')) {
              plantedMarkers.push(firstToken.split('=')[0]);
            }
            // chmod 000 proves zero stat/read attempts into user-ignored privacy subtree
            if (relPath.includes('personas/test-user/')) {
              fs.chmodSync(absTarget, 0o000);
              lockedPrivateFiles.push(absTarget);
            }
          }

          const skippedFiles: SkippedFile[] = [];
          const ignorePatterns = gt.cliOptions?.ignore ?? [];
          const ignoreAuditCollector: IgnoreAuditCollector = {
            ruleInputs: ignorePatterns.map(pattern => ({ source: 'cli' as const, pattern })),
          };
          const validated = await getFiles(
            tmpRepo,
            ignorePatterns,
            gt.cliOptions?.respectGitignore ?? true,
            10 * 1024 * 1024,
            skippedFiles,
            undefined,
            undefined,
            50 * 1024 * 1024,
            undefined,
            ignoreAuditCollector
          );

          // 1. Privacy contract: none of mustExcludePrivacy appear in validated candidates
          const candidatePaths = new Set(validated.map(f => f.relativePath));
          for (const priv of gt.mustExcludePrivacy) {
            expect(candidatePaths.has(priv)).toBe(false);
          }
          // Non-root user-ignored privacy files must not leak into skippedFiles (no permission-denied either)
          for (const priv of gt.mustExcludePrivacy) {
            if (priv.includes('personas/test-user/')) {
              expect(skippedFiles.some(s => s.path === priv)).toBe(false);
            }
          }
          // Root .env remains blocked by mandatorySensitive
          expect(skippedFiles.some(s => s.path === '.env' && s.reason === 'sensitive-file')).toBe(true);

          // 2. Graph accuracy contract
          const graph = buildLocalDependencyGraph(validated);
          for (const edge of gt.expectedEdges) {
            expect(graph.imports.get(edge.from)?.has(edge.to)).toBe(true);
            if (edge.edgeKind) {
              expect(graph.edgeKinds?.get(makeEdgeKey(edge.from, edge.to))).toBe(edge.edgeKind);
            }
          }
          for (const forbidden of gt.forbiddenEdges) {
            expect(graph.imports.get(forbidden.from)?.has(forbidden.to) ?? false).toBe(false);
          }

          // Verify both markdown and xml output formats
          for (const format of ['markdown', 'xml'] as OutputFormat[]) {
            const unbudgeted = selectTaskFiles(validated, gt.taskQuery, { format });
            const unbudgetedPaths = new Set(unbudgeted.selectedFiles.map(f => f.relativePath));

            // 3. Selection quality on unbudgeted run
            for (const must of gt.mustInclude) {
              expect(unbudgetedPaths.has(must)).toBe(true);
            }
            for (const should of gt.shouldInclude) {
              expect(unbudgetedPaths.has(should)).toBe(true);
            }
            for (const distractor of gt.mustOmitDistractors) {
              expect(unbudgetedPaths.has(distractor)).toBe(false);
            }

            // 4. Complete observability accounting identity & strict Ajv validation on unbudgeted manifest
            expect(unbudgeted.metadata.candidateCount).toBe(validated.length);
            expect(unbudgeted.metadata.omittedCount).toBe(unbudgeted.metadata.omissions!.length);
            expect(unbudgeted.metadata.selectedCount + unbudgeted.metadata.omittedCount!).toBe(validated.length);
            const unbudgetedFull = processFull(await readFiles(tmpRepo, unbudgeted.selectedFiles), format, 'gpt-6.2-sol', undefined, undefined, unbudgeted.metadata);
            const unbudgetedManifest = buildManifest({
              result: unbudgetedFull,
              targetDir: '.',
              skippedFiles,
              maxFileSizeMb: 10,
              maxTotalSizeMb: 50,
              rawOutput: unbudgetedFull.output,
              candidateFilesCount: validated.length,
              ignoreAudit: ignoreAuditCollector.report,
            });
            expect(validateManifest(unbudgetedManifest)).toBe(true);
            expect(unbudgetedManifest.exclusionBreakdown.mandatorySensitive.items).toEqual([
              { path: '.env', reason: 'sensitive-file' },
            ]);
            expect(unbudgetedManifest.exclusionBreakdown.userIgnoreRules.rules[0].patternSha256).toBe(
              hashIgnorePattern('personas/test-user/**')
            );
            expect(unbudgetedManifest.exclusionBreakdown.userIgnoreRules.rules[0].prunedAtTraversal).toBe(true);
            expect(unbudgetedManifest.exclusionBreakdown.userIgnoreRules.rules[0].postTraversalMatchedCount).toBe(0);

            // 5. Dense 12-point budget sweep + declared budgetLadder monotonicity & exact packet invariants
            const unbudgetedTokens = unbudgetedFull.totalTokens;
            const sweepBudgets = Array.from(new Set([
              ...gt.budgetLadder,
              ...Array.from({ length: 12 }, (_, idx) => Math.max(50, Math.round(((idx + 1) / 12) * unbudgetedTokens))),
            ])).sort((a, b) => a - b);

            let prevSelected = new Set<string>();
            let prevUsedEmptyFallback = false;
            for (const budget of sweepBudgets) {
              const run = selectTaskFiles(validated, gt.taskQuery, { format, maxOutputTokens: budget });
              const currentSelected = new Set(run.selectedFiles.map(f => f.relativePath));
              const usedEmptyFallback =
                run.metadata.prefixHaltedAt !== null &&
                run.selectedFiles.length > 0 &&
                !run.metadata.decisions.some(d => d.rank === 1);

              // Strict monotonicity S(B_prev) ⊆ S(B_curr) holds whenever Option B's
              // empty-prefix fallback was not triggered at B_prev.
              if (!prevUsedEmptyFallback) {
                for (const p of prevSelected) {
                  expect(currentSelected.has(p)).toBe(true);
                }
              }
              prevSelected = currentSelected;
              prevUsedEmptyFallback = usedEmptyFallback;

              // Complete observability at every budget point
              expect(run.metadata.candidateCount).toBe(validated.length);
              expect(run.metadata.omittedCount).toBe(run.metadata.omissions!.length);
              expect(run.metadata.selectedCount + run.metadata.omittedCount!).toBe(validated.length);

              if (run.selectedFiles.length === 0) {
                // Fail-closed contract when budget cannot fit ANY eligible candidate
                expect(run.metadata.tokenBudget?.budgetSatisfied).toBe(false);
                expect(run.metadata.tokenBudget?.selectedTokens).toBe(0);
                expect(run.metadata.omittedCount).toBe(validated.length);
              } else {
                const fileInfos = await readFiles(tmpRepo, run.selectedFiles);
                const full = processFull(fileInfos, format, 'gpt-6.2-sol', budget, undefined, run.metadata);
                expect(full.budgetSatisfied).toBe(true);
                expect(full.outputBytes).toBe(Buffer.byteLength(full.output, 'utf-8'));
                expect(full.totalTokens).toBe(countTokens(full.output));
                expect(full.totalTokens).toBeLessThanOrEqual(budget);

                const manifest = buildManifest({
                  result: full,
                  targetDir: '.',
                  skippedFiles,
                  maxFileSizeMb: 10,
                  maxTotalSizeMb: 50,
                  rawOutput: full.output,
                  candidateFilesCount: validated.length,
                  ignoreAudit: ignoreAuditCollector.report,
                });
                expect(manifest.schemaVersion).toBe('1.2.0');
                expect(manifest.metrics.candidateFilesScanned).toBe(validated.length);
                expect(validateManifest(manifest)).toBe(true);

                // Zero literal leakage of user ignore rule path or planted secret markers
                const serializedManifest = JSON.stringify(manifest);
                expect(serializedManifest).not.toContain('personas/test-user');
                for (const marker of plantedMarkers) {
                  expect(full.output).not.toContain(marker);
                  expect(serializedManifest).not.toContain(marker);
                }
              }
            }

            // Monotonicity into unbudgeted run: S(B_max) ⊆ S(∞)
            for (const p of prevSelected) {
              expect(unbudgetedPaths.has(p)).toBe(true);
            }

            // Tight budget genuinely exercises packing omissions
            const tightRun = selectTaskFiles(validated, gt.taskQuery, { format, maxOutputTokens: gt.budgetLadder[0] });
            expect(tightRun.metadata.omissions!.some(o => o.stage === 'packing')).toBe(true);

            // Generous budget ladder check matches mustInclude & shouldInclude & excludes mustOmitDistractors
            const generousBudget = gt.budgetLadder[2];
            const generousRun = selectTaskFiles(validated, gt.taskQuery, { format, maxOutputTokens: generousBudget });
            const generousPaths = new Set(generousRun.selectedFiles.map(f => f.relativePath));
            for (const must of gt.mustInclude) {
              expect(generousPaths.has(must)).toBe(true);
            }
            for (const should of gt.shouldInclude) {
              expect(generousPaths.has(should)).toBe(true);
            }
            for (const distractor of gt.mustOmitDistractors) {
              expect(generousPaths.has(distractor)).toBe(false);
            }
          }
        } finally {
          for (const locked of lockedPrivateFiles) {
            try { fs.chmodSync(locked, 0o644); } catch {}
          }
          fs.rmSync(tmpRepo, { recursive: true, force: true });
        }
      });
    });
  }
});
