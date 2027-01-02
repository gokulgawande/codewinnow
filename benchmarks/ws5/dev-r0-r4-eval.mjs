/**
 * Exact-tokenization WS5 Phase A dev-split evaluation script.
 *
 * Runs all 5 ranking arms (R0-R4) x 2 packing strategies ({monotonic-prefix-fallback, best-fit})
 * x {4000, 8000, unbudgeted} directly through dist/index.mjs with EXACT packet tokenization
 * (zero +25 approximation), plus budgeted and unbudgeted graph-on vs. graph-off ablation.
 *
 * Usage:
 *   pnpm build
 *   NODE_PATH=./node_modules node benchmarks/ws5/dev-r0-r4-eval.mjs \
 *     --metrics /tmp/cw-ws3-validation/repos/metrics \
 *     --resilience4j /tmp/cw-ws3-validation/repos/resilience4j \
 *     --gt <path-to-06-task-ground-truth-frozen.json> \
 *     --out benchmarks/ws5/dev-r0-r4-results.json
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { performance } from 'perf_hooks';

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return fallback;
}

const CW_ROOT = process.cwd();
const METRICS_DIR = parseArg('--metrics', '/tmp/cw-ws3-validation/repos/metrics');
const R4J_DIR = parseArg('--resilience4j', '/tmp/cw-ws3-validation/repos/resilience4j');
const GT_PATH = parseArg(
  '--gt',
  '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/d2268413-848a-4977-ae6d-156fef90ea1c/ws3_evidence/06-task-ground-truth-frozen.json'
);
const OUT_PATH = parseArg('--out', path.join(CW_ROOT, 'benchmarks/ws5/dev-r0-r4-results.json'));

const tmpCompileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ws5-exact-'));
try {
  execSync(
    `./node_modules/.bin/tsc --module NodeNext --moduleResolution NodeNext --target ES2022 --esModuleInterop --skipLibCheck --outDir ${tmpCompileDir} src/file-utils.ts src/ignore-engine.ts src/security.ts src/types.ts`,
    { cwd: CW_ROOT, stdio: 'pipe' }
  );

  const { getFiles } = await import(path.join(tmpCompileDir, 'file-utils.js'));
  const { selectTaskFiles, ALGORITHM_VERSION } = await import(path.join(CW_ROOT, 'dist/index.mjs'));

  const gt = JSON.parse(fs.readFileSync(GT_PATH, 'utf8'));
  const repos = {
    metrics: await getFiles(METRICS_DIR),
    resilience4j: await getFiles(R4J_DIR),
  };

  const rankingArms = [
    'sqrt-density',
    'log-density',
    'qroot-density',
    'role-tier-log',
    'score-only',
  ];
  const packingArms = ['monotonic-prefix-fallback', 'best-fit'];
  const budgets = [4000, 8000, null]; // null = unbudgeted

  const scoreRun = (res, task) => {
    const rel = new Set(task.relevantFiles.map(f => f.path));
    const core = new Set(task.relevantFiles.filter(f => f.importance === 'core').map(f => f.path));
    const dist = new Set((task.plausibleUnnecessaryFiles || []).map(f => f.path));
    const sel = res.selectedFiles.map(f => f.relativePath);
    const relHits = sel.filter(p => rel.has(p)).length;
    const coreHits = sel.filter(p => core.has(p)).length;
    const distHits = sel.filter(p => dist.has(p)).length;
    return {
      selectedCount: sel.length,
      selectedTokens: res.metadata.tokenBudget?.selectedTokens ?? null,
      prefixHaltedAt: res.metadata.prefixHaltedAt,
      budgetSatisfied: res.metadata.tokenBudget?.budgetSatisfied ?? true,
      relHits,
      relTotal: rel.size,
      relRecall: +(relHits / rel.size).toFixed(4),
      coreHits,
      coreTotal: core.size,
      coreRecall: +(coreHits / core.size).toFixed(4),
      distHits,
      distTotal: dist.size,
      distRate: +(distHits / Math.max(1, dist.size)).toFixed(4),
      empty: sel.length === 0,
    };
  };

  const results = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    algorithmVersion: ALGORITHM_VERSION,
    exactPacketTokenization: true,
    repoFileCounts: {
      metrics: repos.metrics.length,
      resilience4j: repos.resilience4j.length,
    },
    grid: {},
    summaries: {},
    wtlVsSqrt: {},
    graphAblation: {},
  };

  // Unbudgeted run is invariant to packingStrategy and rankingStrategy: run once per task
  results.unbudgeted = {};
  for (const task of gt.tasks) {
    const t0 = performance.now();
    const res = selectTaskFiles(repos[task.repo], task.taskQuery, {
      packingStrategy: 'monotonic-prefix-fallback',
      rankingStrategy: 'qroot-density',
    });
    results.unbudgeted[task.taskId] = {
      ...scoreRun(res, task),
      elapsedMs: +(performance.now() - t0).toFixed(1),
    };
  }
  console.log('Completed unbudgeted baseline (6 calls).');

  for (const packing of packingArms) {
    results.grid[packing] = {};
    results.summaries[packing] = {};
    for (const ranking of rankingArms) {
      results.grid[packing][ranking] = {};
      results.summaries[packing][ranking] = {};
      for (const budget of [4000, 8000]) {
        const bKey = String(budget);
        results.grid[packing][ranking][bKey] = {};
        let sumRel = 0;
        let sumCore = 0;
        let sumDist = 0;
        let emptyCount = 0;
        let maxMs = 0;
        let sumMs = 0;

        for (const task of gt.tasks) {
          const t0 = performance.now();
          const res = selectTaskFiles(repos[task.repo], task.taskQuery, {
            packingStrategy: packing,
            rankingStrategy: ranking,
            maxOutputTokens: budget,
          });
          const ms = +(performance.now() - t0).toFixed(1);
          maxMs = Math.max(maxMs, ms);
          sumMs += ms;
          const scored = { ...scoreRun(res, task), elapsedMs: ms };
          results.grid[packing][ranking][bKey][task.taskId] = scored;
          sumRel += scored.relRecall;
          sumCore += scored.coreRecall;
          sumDist += scored.distRate;
          if (scored.empty) emptyCount++;
        }

        const n = gt.tasks.length;
        results.summaries[packing][ranking][bKey] = {
          meanRelRecall: +(sumRel / n).toFixed(4),
          meanCoreRecall: +(sumCore / n).toFixed(4),
          meanDistRate: +(sumDist / n).toFixed(4),
          emptyCount,
          meanMs: +(sumMs / n).toFixed(1),
          maxMs,
        };
      }
      console.log(`Completed ${packing} / ${ranking}`);
    }
  }

  // Per-task Win/Tie/Loss vs baseline sqrt-density on coreRecall & relRecall
  for (const packing of packingArms) {
    results.wtlVsSqrt[packing] = {};
    for (const ranking of rankingArms) {
      if (ranking === 'sqrt-density') continue;
      results.wtlVsSqrt[packing][ranking] = {};
      for (const bKey of ['4000', '8000']) {
        const core = { win: 0, tie: 0, loss: 0 };
        const rel = { win: 0, tie: 0, loss: 0 };
        for (const task of gt.tasks) {
          const base = results.grid[packing]['sqrt-density'][bKey][task.taskId];
          const cand = results.grid[packing][ranking][bKey][task.taskId];
          if (cand.coreHits > base.coreHits) core.win++;
          else if (cand.coreHits < base.coreHits) core.loss++;
          else core.tie++;
          if (cand.relHits > base.relHits) rel.win++;
          else if (cand.relHits < base.relHits) rel.loss++;
          else rel.tie++;
        }
        results.wtlVsSqrt[packing][ranking][bKey] = { core, rel };
      }
    }
  }

  // Budgeted (4K, 8K) and unbudgeted graph-on vs graph-off ablation (reusing already-computed 'on' runs!)
  for (const ranking of ['qroot-density', 'log-density']) {
    results.graphAblation[ranking] = {};
    for (const budget of budgets) {
      const bKey = budget === null ? 'unbudgeted' : String(budget);
      results.graphAblation[ranking][bKey] = {};
      let sumDeltaCore = 0;
      let sumDeltaRel = 0;
      const coreWTL = { win: 0, tie: 0, loss: 0 };
      const relWTL = { win: 0, tie: 0, loss: 0 };
      for (const task of gt.tasks) {
        const on =
          budget === null
            ? results.unbudgeted[task.taskId]
            : results.grid['monotonic-prefix-fallback'][ranking][bKey][task.taskId];
        const optsOff = {
          rankingStrategy: ranking,
          packingStrategy: 'monotonic-prefix-fallback',
          disableGraphExpansion: true,
        };
        if (budget !== null) optsOff.maxOutputTokens = budget;
        const off = scoreRun(selectTaskFiles(repos[task.repo], task.taskQuery, optsOff), task);
        sumDeltaCore += on.coreRecall - off.coreRecall;
        sumDeltaRel += on.relRecall - off.relRecall;
        if (on.coreHits > off.coreHits) coreWTL.win++;
        else if (on.coreHits < off.coreHits) coreWTL.loss++;
        else coreWTL.tie++;
        if (on.relHits > off.relHits) relWTL.win++;
        else if (on.relHits < off.relHits) relWTL.loss++;
        else relWTL.tie++;
        results.graphAblation[ranking][bKey][task.taskId] = { on, off };
      }
      const n = gt.tasks.length;
      results.graphAblation[ranking][bKey]._summary = {
        meanDeltaCoreRecall: +(sumDeltaCore / n).toFixed(4),
        meanDeltaRelRecall: +(sumDeltaRel / n).toFixed(4),
        coreWTL,
        relWTL,
      };
    }
    console.log(`Completed graph ablation / ${ranking}`);
  }

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(results, null, 2) + '\n');

  console.log(`Wrote exact results to ${OUT_PATH}`);
  for (const packing of packingArms) {
    console.log(`\n=== EXACT (${packing}) ===`);
    console.log('Ranking        | 4K relR  4K coreR  4K ms | 8K relR  8K coreR  8K ms | dist4/8 | empty4/8');
    for (const ranking of rankingArms) {
      const s4 = results.summaries[packing][ranking]['4000'];
      const s8 = results.summaries[packing][ranking]['8000'];
      console.log(
        `${ranking.padEnd(14)} | ${s4.meanRelRecall.toFixed(4).padStart(7)}  ${s4.meanCoreRecall.toFixed(4).padStart(8)}  ${String(s4.maxMs).padStart(5)} | ${s8.meanRelRecall.toFixed(4).padStart(7)}  ${s8.meanCoreRecall.toFixed(4).padStart(8)}  ${String(s8.maxMs).padStart(5)} | ${s4.meanDistRate.toFixed(3)}/${s8.meanDistRate.toFixed(3)} | ${s4.emptyCount}/${s8.emptyCount}`
      );
    }
  }
  console.log('\n=== Graph-On vs Graph-Off Summary (monotonic-prefix-fallback) ===');
  for (const ranking of ['qroot-density', 'log-density']) {
    for (const bKey of ['4000', '8000', 'unbudgeted']) {
      console.log(`${ranking} @ ${bKey}:`, JSON.stringify(results.graphAblation[ranking][bKey]._summary));
    }
  }
} finally {
  fs.rmSync(tmpCompileDir, { recursive: true, force: true });
}
