import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getFiles } from './file-utils.js';
import { selectTaskFiles, ALGORITHM_VERSION, DOC_EXTENSIONS } from './selector.js';
import { SkippedFile, ValidatedFile } from './types.js';

function makeFile(relativePath: string, content: string): ValidatedFile {
  return {
    relativePath,
    content,
    bytes: Buffer.byteLength(content, 'utf-8'),
    redacted: false,
    redactionsByRule: {},
  };
}

describe('WS5 Phase A — DEF-5, DEF-4, DEF-3, DEF-2, Guards & Graph-Off Ablation', () => {
  it('DEF-5: scans symlinked root identically to real path, honors .gitignore, excludes output/manifest through symlink, and blocks internal file & directory escapes', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ws5-symlink-'));
    const realRepo = path.join(tmpBase, 'real-repo');
    const outsideDir = path.join(tmpBase, 'outside');
    const outsideSubdir = path.join(outsideDir, 'sub');
    const rootLink = path.join(tmpBase, 'repo-link');
    try {
      fs.mkdirSync(path.join(realRepo, 'src'), { recursive: true });
      fs.mkdirSync(outsideSubdir, { recursive: true });
      fs.writeFileSync(path.join(realRepo, '.gitignore'), 'ignored.ts\n');
      fs.writeFileSync(path.join(realRepo, 'src/app.ts'), 'export const app = 1;\n');
      fs.writeFileSync(path.join(realRepo, 'ignored.ts'), 'export const skip = 1;\n');
      fs.writeFileSync(path.join(realRepo, 'out.md'), '# out\n');
      fs.writeFileSync(path.join(realRepo, 'manifest.json'), '{}\n');
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');
      fs.writeFileSync(path.join(outsideSubdir, 'nested-secret.ts'), 'export const s = 1;\n');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(realRepo, 'escape.txt'));
      fs.symlinkSync(outsideSubdir, path.join(realRepo, 'escape-dir'), 'dir');
      fs.symlinkSync(realRepo, rootLink, 'dir');

      const realSkipped: SkippedFile[] = [];
      const linkSkipped: SkippedFile[] = [];
      const outViaLink = path.join(rootLink, 'out.md');
      const manifestViaLink = path.join(rootLink, 'manifest.json');

      const realFiles = await getFiles(
        realRepo,
        [],
        true,
        10 * 1024 * 1024,
        realSkipped,
        path.join(realRepo, 'out.md'),
        path.join(realRepo, 'manifest.json')
      );
      const linkFiles = await getFiles(
        rootLink,
        [],
        true,
        10 * 1024 * 1024,
        linkSkipped,
        outViaLink,
        manifestViaLink
      );

      // Identical discovered set; .gitignore honored through symlinked root
      expect(realFiles.map(f => f.relativePath)).toEqual(['src/app.ts']);
      expect(linkFiles.map(f => f.relativePath)).toEqual(['src/app.ts']);
      expect(linkFiles.some(f => f.relativePath.includes('ignored.ts'))).toBe(false);
      expect(linkFiles.some(f => f.relativePath.includes('nested-secret.ts'))).toBe(false);
      // Output & manifest excluded when passed through symlinked root
      expect(linkSkipped.some(s => s.path === 'out.md' && s.reason === 'output-file-excluded')).toBe(true);
      expect(linkSkipped.some(s => s.path === 'manifest.json' && s.reason === 'manifest-file-excluded')).toBe(true);
      // Internal file symlink escaping outside root is blocked
      expect(linkSkipped.some(s => s.path === 'escape.txt' && s.reason === 'symlink-outside-root')).toBe(true);
      // Internal directory symlink escaping outside root is never followed (follow: false)
      expect(linkFiles.some(f => f.relativePath.startsWith('escape-dir/'))).toBe(false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('DEF-4: classifies .rst/.adoc as documentation (ReadonlySet) and prevents docs from displacing code seeds', () => {
    expect(DOC_EXTENSIONS.has('.rst')).toBe(true);
    expect(DOC_EXTENSIONS.has('.adoc')).toBe(true);
    expect(DOC_EXTENSIONS.has('.asciidoc')).toBe(true);

    const files: ValidatedFile[] = [
      makeFile(
        'docs/core.rst',
        'Timer Histogram Meter\n'.repeat(12) + 'timer latency percentile throughput rate moving average\n'
      ),
      makeFile(
        'src/main/java/com/acme/Timer.java',
        'package com.acme;\npublic class Timer { Histogram h; Meter m; void recordLatency() {} }\n'
      ),
      makeFile(
        'src/main/java/com/acme/Histogram.java',
        'package com.acme;\npublic class Histogram { void update(long v) {} }\n'
      ),
      makeFile(
        'src/main/java/com/acme/Meter.java',
        'package com.acme;\npublic class Meter { void mark() {} }\n'
      ),
      makeFile(
        'src/main/java/com/acme/Unrelated.java',
        'package com.acme;\npublic class Unrelated {}\n'
      ),
    ];

    const res = selectTaskFiles(files, 'Walk through timer latency percentile and throughput');
    // Unconditional assertion: Timer.java MUST be promoted as primary-implementation seed
    const timerDec = res.metadata.decisions.find(d => d.path === 'src/main/java/com/acme/Timer.java');
    expect(timerDec?.relationshipKind).toBe('primary-implementation');
    // Graph neighbors pulled in strictly via Timer.java seed
    expect(res.selectedFiles.map(f => f.relativePath)).toContain('src/main/java/com/acme/Histogram.java');
    expect(res.selectedFiles.map(f => f.relativePath)).toContain('src/main/java/com/acme/Meter.java');
    expect(res.selectedFiles.map(f => f.relativePath)).not.toContain('src/main/java/com/acme/Unrelated.java');

    // Verify docs/core.rst is strictly tagged as documentation (selected or omitted)
    const rstEntry =
      res.metadata.decisions.find(d => d.path === 'docs/core.rst') ??
      res.metadata.omissions?.find(o => o.path === 'docs/core.rst');
    expect(rstEntry?.relationshipKind).toBe('documentation');
  });

  it('DEF-3: rankingStrategy arms compare sqrt-density vs qroot-density cleanly and default to algorithmVersion 1.4.1', () => {
    expect(ALGORITHM_VERSION).toBe('1.4.1');
    const files: ValidatedFile[] = [
      makeFile(
        'src/retry_impl.ts',
        'export class RetryImpl { retry() { return this.backoffDelay(); }\n' +
          '  backoffDelay() { return 10; }\n'.repeat(60) +
          '}\n'
      ),
      makeFile(
        'src/retry_event.ts',
        'export function retryEvent() { return "retry backoffDelay RetryImpl"; }\n'
      ),
      makeFile('src/unrelated_a.ts', 'export const a = 1;\n'),
      makeFile('src/unrelated_b.ts', 'export const b = 2;\n'),
    ];
    const qroot = selectTaskFiles(files, 'Explain RetryImpl retry backoffDelay', {
      rankingStrategy: 'qroot-density',
    });
    const sqrt = selectTaskFiles(files, 'Explain RetryImpl retry backoffDelay', {
      rankingStrategy: 'sqrt-density',
    });
    const implQ = qroot.metadata.decisions.find(d => d.path === 'src/retry_impl.ts')!;
    const evQ = qroot.metadata.decisions.find(d => d.path === 'src/retry_event.ts')!;
    const implS = sqrt.metadata.decisions.find(d => d.path === 'src/retry_impl.ts')!;
    const evS = sqrt.metadata.decisions.find(d => d.path === 'src/retry_event.ts')!;
    expect(qroot.metadata.algorithmVersion).toBe('1.4.1');
    // Unconditional: qroot gives strictly higher relative density ratio to large core file than sqrt
    expect(implQ.utilityDensity! / evQ.utilityDensity!).toBeGreaterThan(
      implS.utilityDensity! / evS.utilityDensity!
    );
  });

  it('LIM-2: disableGraphExpansion produces pure lexical selection with zero graphBoost and no graph reasons', () => {
    const files: ValidatedFile[] = [
      makeFile(
        'src/entry.ts',
        "import { hiddenHelper } from './helper.js';\nexport function runEntry() { return hiddenHelper(); }\n"
      ),
      makeFile('src/helper.ts', 'export function hiddenHelper() { return 42; }\n'),
      makeFile('src/unrelated.ts', 'export const noise = 0;\n'),
    ];

    const withGraph = selectTaskFiles(files, 'update runEntry');
    const withoutGraph = selectTaskFiles(files, 'update runEntry', { disableGraphExpansion: true });

    expect(withGraph.selectedFiles.map(f => f.relativePath)).toContain('src/helper.ts');
    expect(withoutGraph.selectedFiles.map(f => f.relativePath)).not.toContain('src/helper.ts');
    for (const d of withoutGraph.metadata.decisions) {
      expect(d.graphBoost).toBe(0);
      expect(d.reasons).not.toContain('local-import-dependency');
      expect(d.reasons).not.toContain('local-importer-dependency');
      expect(d.dependencyEdges).toBeUndefined();
    }
  });

  it('DEF-2: Option B fallback skips oversized rank-1 item, labels explain text accurately, and validates packingStrategy/rankingStrategy', () => {
    const hugeHeader = `export class BigConfig {\n${'  // BigConfig retry config detail\n'.repeat(300)}}\n`;
    const files: ValidatedFile[] = [
      makeFile('src/BigConfig.ts', hugeHeader),
      makeFile('src/retry_config_helper.ts', 'export function retryConfigHelper() { return "retry config"; }\n'),
      makeFile('src/unrelated_1.ts', 'export const u1 = 1;\n'),
      makeFile('src/unrelated_2.ts', 'export const u2 = 2;\n'),
    ];

    const res = selectTaskFiles(files, 'fix BigConfig retry config', {
      maxOutputTokens: 200,
      explain: true,
    });
    expect(res.selectedFiles.map(f => f.relativePath)).toEqual(['src/retry_config_helper.ts']);
    expect(res.metadata.prefixHaltedAt).toBe('src/BigConfig.ts');
    expect(res.metadata.tokenBudget?.budgetSatisfied).toBe(true);
    expect(res.metadata.tokenBudget!.selectedTokens).toBeLessThanOrEqual(200);
    expect(res.explanationText).toContain('empty-prefix fallback active');

    // Runtime guards reject unknown option literals (JS consumer typo protection)
    expect(() =>
      selectTaskFiles(files, 'fix BigConfig', { packingStrategy: 'invalid-mode' as any })
    ).toThrow(/Invalid packingStrategy/);
    expect(() =>
      selectTaskFiles(files, 'fix BigConfig', { rankingStrategy: 'invalid-rank' as any })
    ).toThrow(/Invalid rankingStrategy/);
  });
});
