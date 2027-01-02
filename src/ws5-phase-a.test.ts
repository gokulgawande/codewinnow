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

describe('WS5 Phase A — DEF-5, DEF-4, DEF-3, DEF-2 & Graph-Off Ablation', () => {
  it('DEF-5: scans symlinked repository root identically to real path while still blocking internal escape symlinks', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ws5-symlink-'));
    const realRepo = path.join(tmpBase, 'real-repo');
    const outsideDir = path.join(tmpBase, 'outside');
    const rootLink = path.join(tmpBase, 'repo-link');
    try {
      fs.mkdirSync(path.join(realRepo, 'src'), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(realRepo, 'src/app.ts'), 'export const app = 1;\n');
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(realRepo, 'escape.txt'));
      fs.symlinkSync(realRepo, rootLink, 'dir');

      const realSkipped: SkippedFile[] = [];
      const linkSkipped: SkippedFile[] = [];
      const realFiles = await getFiles(realRepo, [], true, 10 * 1024 * 1024, realSkipped);
      const linkFiles = await getFiles(rootLink, [], true, 10 * 1024 * 1024, linkSkipped);

      expect(realFiles.map(f => f.relativePath)).toEqual(['src/app.ts']);
      expect(linkFiles.map(f => f.relativePath)).toEqual(['src/app.ts']);
      expect(linkSkipped.some(s => s.path === 'escape.txt' && s.reason === 'symlink-outside-root')).toBe(true);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('DEF-4: classifies .rst/.adoc as documentation and prevents docs from displacing code seeds', () => {
    expect(DOC_EXTENSIONS.has('.rst')).toBe(true);
    expect(DOC_EXTENSIONS.has('.adoc')).toBe(true);
    expect(DOC_EXTENSIONS.has('.asciidoc')).toBe(true);

    const files: ValidatedFile[] = [
      makeFile(
        'docs/core.rst',
        'Timer Histogram Meter\n'.repeat(10) + 'timer latency percentile throughput rate moving average\n'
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
    const rstDec = res.metadata.decisions.find(d => d.path === 'docs/core.rst');
    if (rstDec) {
      expect(rstDec.relationshipKind).toBe('documentation');
    }
    const timerDec = res.metadata.decisions.find(d => d.path === 'src/main/java/com/acme/Timer.java');
    expect(timerDec?.relationshipKind).toBe('primary-implementation');
    expect(res.selectedFiles.map(f => f.relativePath)).toContain('src/main/java/com/acme/Histogram.java');
    expect(res.selectedFiles.map(f => f.relativePath)).toContain('src/main/java/com/acme/Meter.java');
    expect(res.selectedFiles.map(f => f.relativePath)).not.toContain('src/main/java/com/acme/Unrelated.java');
  });

  it('DEF-3: uses framedTokens^0.25 utility density and reports algorithmVersion 1.4.0', () => {
    expect(ALGORITHM_VERSION).toBe('1.4.0');
    // Verify a substantive core file is not over-penalized relative to a tiny partial-match file
    const files: ValidatedFile[] = [
      makeFile(
        'src/retry_impl.ts',
        'export class RetryImpl { retry() { return this.backoffDelay(); }\n' +
          '  backoffDelay() { return 10; }\n'.repeat(35) +
          '}\n'
      ),
      makeFile(
        'src/retry_event.ts',
        'export const ev = "retry";\n'
      ),
      makeFile('src/unrelated_a.ts', 'export const a = 1;\n'),
      makeFile('src/unrelated_b.ts', 'export const b = 2;\n'),
    ];
    const res = selectTaskFiles(files, 'Explain RetryImpl retry backoffDelay');
    const implRank = res.metadata.decisions.find(d => d.path === 'src/retry_impl.ts')?.rank;
    const evRank = res.metadata.decisions.find(d => d.path === 'src/retry_event.ts')?.rank;
    expect(implRank).toBeDefined();
    expect(res.metadata.algorithmVersion).toBe('1.4.0');
    if (evRank !== undefined) {
      expect(implRank!).toBeLessThan(evRank);
    }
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

  it('DEF-2: Option B fallback skips oversized rank-1 item rather than returning 0 files', () => {
    const hugeHeader = `export class BigConfig {\n${'  // BigConfig retry config detail\n'.repeat(300)}}\n`;
    const files: ValidatedFile[] = [
      makeFile('src/BigConfig.ts', hugeHeader),
      makeFile('src/retry_config_helper.ts', 'export function retryConfigHelper() { return "retry config"; }\n'),
      makeFile('src/unrelated_1.ts', 'export const u1 = 1;\n'),
      makeFile('src/unrelated_2.ts', 'export const u2 = 2;\n'),
    ];

    const res = selectTaskFiles(files, 'fix BigConfig retry config', { maxOutputTokens: 200 });
    expect(res.selectedFiles.map(f => f.relativePath)).toEqual(['src/retry_config_helper.ts']);
    expect(res.metadata.prefixHaltedAt).toBe('src/BigConfig.ts');
    expect(res.metadata.tokenBudget?.budgetSatisfied).toBe(true);
    expect(res.metadata.tokenBudget!.selectedTokens).toBeLessThanOrEqual(200);
  });
});
