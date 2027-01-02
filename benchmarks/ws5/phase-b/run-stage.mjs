import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { performance } from 'perf_hooks';

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

const STAGE = Number(parseArg('--stage', '1'));
if (STAGE !== 1 && STAGE !== 2) throw new Error('--stage must be 1 or 2');
const CANDIDATE_PACKING = parseArg('--candidate-packing', null);
const CANDIDATE_RANKING = parseArg('--candidate-ranking', null);

const CW_ROOT = parseArg('--cw-root', process.cwd());
const EVAL_ROOT = parseArg('--eval-root', '/tmp/cw-ws5-eval');
const FROZEN_DIR = path.join(EVAL_ROOT, 'frozen');
const OUT_DIR = path.join(EVAL_ROOT, 'results');
fs.mkdirSync(OUT_DIR, { recursive: true });

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function sha256Str(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

// 1. Verify frozen hashes before running anything
const freezeRecord = JSON.parse(fs.readFileSync(path.join(FROZEN_DIR, 'freeze-hashes.json'), 'utf8'));
for (const [fn, meta] of Object.entries(freezeRecord.files)) {
  const actual = sha256File(path.join(FROZEN_DIR, fn));
  if (actual !== meta.sha256) {
    throw new Error(`FREEZE VIOLATION: ${fn} hash mismatch (${actual} != ${meta.sha256})`);
  }
}
const cwSha = execSync('git rev-parse HEAD', { cwd: CW_ROOT, encoding: 'utf8' }).trim();
if (cwSha !== freezeRecord.codewinnowFrozenMainSha) {
  throw new Error(`FREEZE VIOLATION: CodeWinnow HEAD ${cwSha} != ${freezeRecord.codewinnowFrozenMainSha}`);
}
console.log(`[Stage ${STAGE}] Freeze hashes & CodeWinnow HEAD verified (${cwSha.slice(0, 12)})`);

const reposManifest = JSON.parse(fs.readFileSync(path.join(FROZEN_DIR, 'repos-manifest.json'), 'utf8'));
const stageRepos = reposManifest.repositories.filter(r => r.stage === STAGE);
const depsGtPath = path.join(FROZEN_DIR, `stage${STAGE}-deps-gt.json`);
const tasksGtPath = path.join(FROZEN_DIR, `stage${STAGE}-tasks-gt.json`);
const depsGt = JSON.parse(fs.readFileSync(depsGtPath, 'utf8'));
const tasksGt = JSON.parse(fs.readFileSync(tasksGtPath, 'utf8'));
const tasksGtSha = freezeRecord.files[`stage${STAGE}-tasks-gt.json`].sha256;
const depsGtSha = freezeRecord.files[`stage${STAGE}-deps-gt.json`].sha256;

// Compile helper modules cleanly outside repo
const tmpCompileDir = fs.mkdtempSync(path.join(os.tmpdir(), `cw-ws5-s${STAGE}-`));
const tmpSymlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), `cw-ws5-sym-s${STAGE}-`));

try {
  execSync(
    `./node_modules/.bin/tsc --module NodeNext --moduleResolution NodeNext --target ES2022 --esModuleInterop --skipLibCheck --outDir ${tmpCompileDir} src/file-utils.ts src/ignore-engine.ts src/security.ts src/types.ts src/selector.ts src/tokenizer.ts src/processor.ts src/graph/index.ts src/graph/types.ts src/graph/ts-js-resolver.ts src/graph/python-resolver.ts src/graph/java-resolver.ts`,
    { cwd: CW_ROOT, stdio: 'pipe' }
  );

  const { getFiles } = await import(path.join(tmpCompileDir, 'file-utils.js'));
  const {
    selectTaskFiles,
    buildLocalDependencyGraph,
    resolveJavaGraphWithDiagnostics,
    discoverJavaSourceRoots,
    parseJavaCompilationUnit,
    isJavaTestFile,
    ALGORITHM_VERSION,
  } = await import(path.join(tmpCompileDir, 'selector.js'));

  // Load files for each stage repo
  const repoFiles = {};
  const repoMeta = {};
  const repoInventory = {};

  for (const r of stageRepos) {
    const slug = path.basename(r.localPath);
    const t0 = performance.now();
    const files = await getFiles(r.localPath);
    const loadMs = +(performance.now() - t0).toFixed(1);
    const totalBytes = files.reduce((acc, f) => acc + (f.size ?? Buffer.byteLength(f.content, 'utf8')), 0);
    repoFiles[slug] = files;
    repoMeta[slug] = r;

    const tg0 = performance.now();
    const graph = buildLocalDependencyGraph(files);
    const graphMs = +(performance.now() - tg0).toFixed(1);

    // Count edges by kind
    const edgeCountsByKind = {};
    let totalEdges = 0;
    for (const [from, targets] of graph.imports.entries()) {
      for (const to of targets) {
        totalEdges++;
        const kind = graph.edgeKinds?.get(`${from}\0${to}`) ?? 'unknown';
        edgeCountsByKind[kind] = (edgeCountsByKind[kind] || 0) + 1;
      }
    }

    let javaInfo = null;
    if (r.language === 'java') {
      const normalizedToOriginal = new Map();
      for (const f of files) {
        const norm = f.relativePath.replace(/\\/g, '/');
        const ex = normalizedToOriginal.get(norm);
        if (ex === undefined || f.relativePath < ex) normalizedToOriginal.set(norm, f.relativePath);
      }
      const pathSet = new Set(normalizedToOriginal.keys());
      const jGraph = {
        imports: new Map(files.map(f => [f.relativePath, new Set()])),
        importedBy: new Map(files.map(f => [f.relativePath, new Set()])),
        edgeKinds: new Map(),
      };
      const jres = resolveJavaGraphWithDiagnostics(files, normalizedToOriginal, pathSet, jGraph, true);
      const units = files
        .filter(f => f.relativePath.toLowerCase().endsWith('.java'))
        .map(f => parseJavaCompilationUnit(f.relativePath.replace(/\\/g, '/'), f.content));
      const rootsMap = discoverJavaSourceRoots(units, pathSet);
      const diagByReason = {};
      for (const d of jres.diagnostics) {
        const key = d.reason ?? d.kind ?? 'unknown';
        diagByReason[key] = (diagByReason[key] || 0) + 1;
      }
      const javaFiles = files.filter(f => f.relativePath.toLowerCase().endsWith('.java'));
      const javaTestFiles = javaFiles.filter(f => isJavaTestFile(f.relativePath));
      const rootCounts = {};
      const uniqueRoots = new Map();
      for (const root of rootsMap.values()) {
        rootCounts[root.kind] = (rootCounts[root.kind] || 0) + 1;
        uniqueRoots.set(`${root.moduleRoot}:${root.rootPath ?? root.rootPrefix ?? root.sourceRoot}`, root.kind);
      }
      const sourceRootsByKind = {};
      for (const k of uniqueRoots.values()) sourceRootsByKind[k] = (sourceRootsByKind[k] || 0) + 1;
      javaInfo = {
        javaFiles: javaFiles.length,
        javaTestFiles: javaTestFiles.length,
        sourceRootsTotal: uniqueRoots.size,
        sourceRootsByKind,
        javaFilesByRootKind: rootCounts,
        diagnosticsTotal: jres.diagnostics.length,
        diagnosticsByReason: diagByReason,
        ambiguousDiagnostics: jres.diagnostics.filter(d => (d.reason ?? d.kind ?? '').includes('ambiguous')),
      };
    }

    repoInventory[slug] = {
      name: r.name,
      commitSha: r.commitSha,
      language: r.language,
      validatedFiles: files.length,
      totalBytes,
      loadMs,
      graphMs,
      totalEdges,
      edgeCountsByKind,
      javaInfo,
    };
    console.log(
      `[Stage ${STAGE}] Loaded ${slug}: ${files.length} files (${(totalBytes / 1024 / 1024).toFixed(2)} MB) in ${loadMs} ms, graph=${totalEdges} edges in ${graphMs} ms`
    );

    // Attach graph for dep audit
    repoMeta[slug]._graph = graph;
  }

  // 2. Dependency Graph Accuracy Audit (strictly separate from context selection)
  const depAudit = {
    depsGtSha256: depsGtSha,
    byLanguage: {},
    byEdgeKind: {},
    byFile: [],
    note: 'Audited-sample metrics only; do not extrapolate to whole repositories.',
  };

  const auditedSourceSet = new Set(depsGt.files.map(f => `${f.repo}:${f.sourceFile}`));

  const bump = (map, key, field) => {
    if (!map[key]) map[key] = { tp: 0, fp: 0, fn: 0 };
    map[key][field]++;
  };

  for (const entry of depsGt.files) {
    const graph = repoMeta[entry.repo]._graph;
    const from = entry.sourceFile;
    const predictedMap = new Map();
    const targets = graph.imports.get(from) ?? new Set();
    for (const to of targets) {
      const kind = graph.edgeKinds?.get(`${from}\0${to}`) ?? 'unknown';
      predictedMap.set(to, kind);
    }

    // Group expected edges by target (noting if GT listed same target under two edgeKinds, e.g. java-import + java-same-package)
    const expectedByTarget = new Map();
    for (const e of entry.expectedEdges) {
      if (!expectedByTarget.has(e.to)) expectedByTarget.set(e.to, []);
      expectedByTarget.get(e.to).push(e.edgeKind);
    }

    const fileResult = {
      repo: entry.repo,
      language: entry.language,
      sourceFile: from,
      expectedRawCount: entry.expectedEdges.length,
      expectedUniqueTargets: expectedByTarget.size,
      predictedCount: predictedMap.size,
      tp: 0,
      fp: 0,
      fn: 0,
      edgeKindMatches: [],
      dualKindAnnotations: [],
      falsePositives: [],
      falseNegatives: [],
      kindMismatches: [],
    };

    for (const [to, kinds] of expectedByTarget.entries()) {
      if (kinds.length > 1) {
        fileResult.dualKindAnnotations.push({ to, kinds });
      }
      const predKind = predictedMap.get(to);
      if (predKind === undefined) {
        fileResult.fn++;
        fileResult.falseNegatives.push({ to, expectedKinds: kinds });
        bump(depAudit.byLanguage, entry.language, 'fn');
        bump(depAudit.byEdgeKind, kinds[0], 'fn');
      } else if (kinds.includes(predKind)) {
        // Also respect precedence: if both java-import and java-same-package were annotated, java-import is the authoritative graph edge
        fileResult.tp++;
        bump(depAudit.byLanguage, entry.language, 'tp');
        bump(depAudit.byEdgeKind, predKind, 'tp');
        fileResult.edgeKindMatches.push({ to, kind: predKind });
      } else {
        // Target matched, kind differed -> count as FP+FN under strict exact-edge evaluation
        fileResult.fp++;
        fileResult.fn++;
        fileResult.kindMismatches.push({ to, expectedKinds: kinds, predictedKind: predKind });
        bump(depAudit.byLanguage, entry.language, 'fp');
        bump(depAudit.byLanguage, entry.language, 'fn');
        bump(depAudit.byEdgeKind, predKind, 'fp');
        bump(depAudit.byEdgeKind, kinds[0], 'fn');
      }
    }

    for (const [to, predKind] of predictedMap.entries()) {
      if (!expectedByTarget.has(to)) {
        fileResult.fp++;
        fileResult.falsePositives.push({ to, predictedKind: predKind });
        bump(depAudit.byLanguage, entry.language, 'fp');
        bump(depAudit.byEdgeKind, predKind, 'fp');
      }
    }

    depAudit.byFile.push(fileResult);
  }

  const finalizeStats = obj => {
    for (const k of Object.keys(obj)) {
      const s = obj[k];
      s.precision = s.tp + s.fp > 0 ? +(s.tp / (s.tp + s.fp)).toFixed(4) : null;
      s.recall = s.tp + s.fn > 0 ? +(s.tp / (s.tp + s.fn)).toFixed(4) : null;
      s.f1 =
        s.precision !== null && s.recall !== null && s.precision + s.recall > 0
          ? +((2 * s.precision * s.recall) / (s.precision + s.recall)).toFixed(4)
          : null;
    }
  };
  finalizeStats(depAudit.byLanguage);
  finalizeStats(depAudit.byEdgeKind);

  // Sample 24 out-of-sample emitted edges (8 per repo) deterministically via sha256 sort
  const oosSample = [];
  for (const r of stageRepos) {
    const slug = path.basename(r.localPath);
    const graph = repoMeta[slug]._graph;
    const candidates = [];
    for (const [from, targets] of graph.imports.entries()) {
      if (auditedSourceSet.has(`${slug}:${from}`)) continue;
      for (const to of targets) {
        const edgeKind = graph.edgeKinds?.get(`${from}\0${to}`) ?? 'unknown';
        candidates.push({
          repo: slug,
          language: r.language,
          from,
          to,
          edgeKind,
          sortKey: sha256Str(`ws5-s${STAGE}-oos:${slug}:${from}->${to}:${edgeKind}`),
        });
      }
    }
    candidates.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    for (const item of candidates.slice(0, 8)) {
      delete item.sortKey;
      oosSample.push(item);
    }
  }
  fs.writeFileSync(
    path.join(OUT_DIR, `stage${STAGE}-oos-sample.json`),
    JSON.stringify({ stage: STAGE, sampleSize: oosSample.length, method: 'deterministic sha256 sort, 8 edges/repo outside audited source files', edges: oosSample }, null, 2) + '\n'
  );

  // 3. Context-Selection Evaluation (all 5 tiers, all pre-registered arms)
  const budgets = [2000, 4000, 8000, 16000, null];
  const armSpecs = [
    { name: 'default', packing: 'monotonic-prefix-fallback', ranking: 'qroot-density', disableGraphExpansion: false },
    { name: 'default_graph_off', packing: 'monotonic-prefix-fallback', ranking: 'qroot-density', disableGraphExpansion: true },
    { name: 'best_fit_qroot', packing: 'best-fit', ranking: 'qroot-density', disableGraphExpansion: false },
    { name: 'log_fallback', packing: 'monotonic-prefix-fallback', ranking: 'log-density', disableGraphExpansion: false },
    { name: 'log_best_fit', packing: 'best-fit', ranking: 'log-density', disableGraphExpansion: false },
    { name: 'log_fallback_graph_off', packing: 'monotonic-prefix-fallback', ranking: 'log-density', disableGraphExpansion: true },
    { name: 'sqrt_fallback', packing: 'monotonic-prefix-fallback', ranking: 'sqrt-density', disableGraphExpansion: false },
  ];
  if (STAGE === 2 && CANDIDATE_PACKING && CANDIDATE_RANKING) {
    // Ensure graph-off comparator exists for candidate arm per §5.4
    if (CANDIDATE_PACKING === 'best-fit' && CANDIDATE_RANKING === 'qroot-density') {
      armSpecs.push({ name: 'best_fit_qroot_graph_off', packing: 'best-fit', ranking: 'qroot-density', disableGraphExpansion: true });
    } else if (CANDIDATE_PACKING === 'best-fit' && CANDIDATE_RANKING === 'log-density') {
      armSpecs.push({ name: 'log_best_fit_graph_off', packing: 'best-fit', ranking: 'log-density', disableGraphExpansion: true });
    }
  }

  const scoreTask = (res, task) => {
    const rel = new Set(task.relevantFiles.map(f => f.path));
    const core = new Set(task.relevantFiles.filter(f => f.importance === 'core').map(f => f.path));
    const dist = new Set((task.plausibleUnnecessaryFiles || []).map(f => f.path));
    const sel = res.selectedFiles.map(f => f.relativePath);
    const relHits = sel.filter(p => rel.has(p)).length;
    const coreHits = sel.filter(p => core.has(p)).length;
    const distHits = sel.filter(p => dist.has(p)).length;
    return {
      selectedCount: sel.length,
      selectedPaths: sel,
      selectedTokens: res.metadata.tokenBudget?.selectedTokens ?? null,
      budgetSatisfied: res.metadata.tokenBudget?.budgetSatisfied ?? true,
      prefixHaltedAt: res.metadata.prefixHaltedAt,
      emptyPrefixFallbackTriggered: res.metadata.emptyPrefixFallbackTriggered ?? false,
      relHits,
      relTotal: rel.size,
      relRecall: +(relHits / rel.size).toFixed(6),
      coreHits,
      coreTotal: core.size,
      coreRecall: +(coreHits / core.size).toFixed(6),
      distHits,
      distTotal: dist.size,
      distRate: +(distHits / Math.max(1, dist.size)).toFixed(6),
      empty: sel.length === 0,
    };
  };

  const provenanceLines = [];
  const runs = {}; // runs[arm][budgetKey][taskId]
  const slowCalls = [];
  let totalCalls = 0;
  let maxElapsedMs = 0;

  for (const arm of armSpecs) {
    runs[arm.name] = {};
    for (const budget of budgets) {
      const bKey = budget === null ? 'unbudgeted' : String(budget);
      runs[arm.name][bKey] = {};
      for (const task of tasksGt.tasks) {
        // Deduplicate unbudgeted runs that are strictly invariant to packing & ranking
        if (budget === null && arm.disableGraphExpansion === false && arm.name !== 'default') {
          runs[arm.name][bKey][task.taskId] = runs['default'][bKey][task.taskId];
          continue;
        }
        if (budget === null && arm.disableGraphExpansion === true && arm.name !== 'default_graph_off') {
          runs[arm.name][bKey][task.taskId] = runs['default_graph_off'][bKey][task.taskId];
          continue;
        }
        const opts = {
          packingStrategy: arm.packing,
          rankingStrategy: arm.ranking,
          disableGraphExpansion: arm.disableGraphExpansion,
        };
        if (budget !== null) opts.maxOutputTokens = budget;

        const t0 = performance.now();
        const res = selectTaskFiles(repoFiles[task.repo], task.taskQuery, opts);
        const elapsedMs = +(performance.now() - t0).toFixed(1);
        totalCalls++;
        if (elapsedMs > maxElapsedMs) maxElapsedMs = elapsedMs;
        if (elapsedMs > 15000) {
          slowCalls.push({ arm: arm.name, budget: bKey, taskId: task.taskId, elapsedMs });
        }

        const scored = scoreTask(res, task);
        scored.elapsedMs = elapsedMs;
        runs[arm.name][bKey][task.taskId] = scored;

        const r = repoMeta[task.repo];
        const manifestSha = sha256Str(JSON.stringify({ selectedPaths: scored.selectedPaths, metadata: res.metadata }));
        provenanceLines.push(
          JSON.stringify({
            runId: `stage${STAGE}-${task.taskId}-${bKey}-${arm.name}`,
            stage: STAGE,
            language: task.language,
            repoUrl: r.url,
            repoCommitSha: r.commitSha,
            codewinnowCommitSha: cwSha,
            algorithmVersion: ALGORITHM_VERSION,
            schemaVersion: '1.2.0',
            nodeVersion: process.version,
            taskId: task.taskId,
            gtSha256: tasksGtSha,
            maxOutputTokens: budget,
            packingStrategy: arm.packing,
            rankingStrategy: arm.ranking,
            disableGraphExpansion: arm.disableGraphExpansion,
            emptyPrefixFallbackTriggered: scored.emptyPrefixFallbackTriggered,
            prefixHaltedAt: scored.prefixHaltedAt,
            selectedTokens: scored.selectedTokens,
            budgetSatisfied: scored.budgetSatisfied,
            elapsedMs,
            manifestSha256: manifestSha,
          })
        );
      }
    }
    console.log(`[Stage ${STAGE}] Completed arm ${arm.name} (${totalCalls} calls so far, maxMs=${maxElapsedMs})`);
  }

  fs.writeFileSync(path.join(OUT_DIR, `stage${STAGE}-provenance.jsonl`), provenanceLines.join('\n') + '\n');

  // 4. Determinism checks: forward vs reversed input order + symlinked root
  const determinism = [];
  for (const r of stageRepos) {
    const slug = path.basename(r.localPath);
    const task = tasksGt.tasks.find(t => t.repo === slug);
    const fwd = runs['default']['8000'][task.taskId].selectedPaths;
    const revRes = selectTaskFiles([...repoFiles[slug]].reverse(), task.taskQuery, {
      packingStrategy: 'monotonic-prefix-fallback',
      rankingStrategy: 'qroot-density',
      maxOutputTokens: 8000,
    });
    const rev = revRes.selectedFiles.map(f => f.relativePath);
    const revMatch = JSON.stringify(fwd) === JSON.stringify(rev);

    const symPath = path.join(tmpSymlinkDir, `${slug}-sym`);
    fs.symlinkSync(r.localPath, symPath);
    const symFiles = await getFiles(symPath);
    const symRes = selectTaskFiles(symFiles, task.taskQuery, {
      packingStrategy: 'monotonic-prefix-fallback',
      rankingStrategy: 'qroot-density',
      maxOutputTokens: 8000,
    });
    const sym = symRes.selectedFiles.map(f => f.relativePath);
    const symMatch = JSON.stringify(fwd) === JSON.stringify(sym);

    determinism.push({
      repo: slug,
      taskId: task.taskId,
      budget: 8000,
      forwardVsReversedExactMatch: revMatch,
      forwardVsSymlinkRootExactMatch: symMatch,
      selectedCount: fwd.length,
    });
  }

  // 5. Evaluate Pre-Registered Decision Rules (§5.1, §5.2, §5.3, §5.4)
  const TOL = 1e-9;
  const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const compositePair = (armA, armB, tasks) => {
    let win = 0, tie = 0, loss = 0;
    const dC = [];
    const dD = [];
    for (const t of tasks) {
      const cA = 0.5 * (runs[armA]['4000'][t.taskId].coreRecall + runs[armA]['8000'][t.taskId].coreRecall);
      const cB = 0.5 * (runs[armB]['4000'][t.taskId].coreRecall + runs[armB]['8000'][t.taskId].coreRecall);
      const dA = 0.5 * (runs[armA]['4000'][t.taskId].distRate + runs[armA]['8000'][t.taskId].distRate);
      const dB = 0.5 * (runs[armB]['4000'][t.taskId].distRate + runs[armB]['8000'][t.taskId].distRate);
      const dc = cA - cB;
      dC.push(dc);
      dD.push(dA - dB);
      if (dc > TOL) win++;
      else if (dc < -TOL) loss++;
      else tie++;
    }
    return {
      nTasks: tasks.length,
      meanDeltaCompositeCore: +mean(dC).toFixed(4),
      meanDeltaCompositeDist: +mean(dD).toFixed(4),
      wtl: { win, tie, loss },
    };
  };

  // §5.1 Graph-lift cells (default arm, 3 langs x {4000, 8000})
  const langs = ['ts-js', 'python', 'java'];
  const graphLiftCells = {};
  const liftCounts = { PASS: 0, NEUTRAL: 0, HARMFUL: 0 };
  for (const lang of langs) {
    graphLiftCells[lang] = {};
    const lt = tasksGt.tasks.filter(t => t.language === lang);
    for (const bKey of ['4000', '8000']) {
      const baseOffCore = mean(lt.map(t => runs['default_graph_off'][bKey][t.taskId].coreRecall));
      const useRel = baseOffCore >= 0.9;
      const metric = useRel ? 'relRecall' : 'coreRecall';
      const hitKey = useRel ? 'relHits' : 'coreHits';
      let win = 0, tie = 0, loss = 0;
      const deltas = [];
      for (const t of lt) {
        const on = runs['default'][bKey][t.taskId];
        const off = runs['default_graph_off'][bKey][t.taskId];
        deltas.push(on[metric] - off[metric]);
        if (on[hitKey] > off[hitKey]) win++;
        else if (on[hitKey] < off[hitKey]) loss++;
        else tie++;
      }
      const md = +mean(deltas).toFixed(4);
      let verdict = 'NEUTRAL';
      if (md >= 0.05 - TOL && win > loss) verdict = 'PASS';
      else if (md <= -0.05 + TOL && loss > win) verdict = 'HARMFUL';
      liftCounts[verdict]++;
      graphLiftCells[lang][bKey] = {
        metricUsed: metric,
        baseGraphOffCoreRecall: +baseOffCore.toFixed(4),
        meanDelta: md,
        wtl: { win, tie, loss },
        verdict,
      };
    }
  }

  // Summary table across all arms x budgets
  const summaries = {};
  for (const arm of armSpecs) {
    summaries[arm.name] = {};
    for (const bKey of ['2000', '4000', '8000', '16000', 'unbudgeted']) {
      const vals = tasksGt.tasks.map(t => runs[arm.name][bKey][t.taskId]);
      summaries[arm.name][bKey] = {
        meanCoreRecall: +mean(vals.map(v => v.coreRecall)).toFixed(4),
        meanRelRecall: +mean(vals.map(v => v.relRecall)).toFixed(4),
        meanDistRate: +mean(vals.map(v => v.distRate)).toFixed(4),
        emptyCount: vals.filter(v => v.empty).length,
        fallbackCount: vals.filter(v => v.emptyPrefixFallbackTriggered).length,
        meanSelectedTokens: vals.some(v => v.selectedTokens !== null)
          ? Math.round(mean(vals.filter(v => v.selectedTokens !== null).map(v => v.selectedTokens)))
          : null,
        maxElapsedMs: Math.max(...vals.map(v => v.elapsedMs)),
      };
    }
  }

  const decisions = {
    graphLiftPrimary6Cells: { counts: liftCounts, cells: graphLiftCells },
    packingBestFitVsFallback: {
      primaryQroot: compositePair('best_fit_qroot', 'default', tasksGt.tasks),
      sensitivityLog: compositePair('log_best_fit', 'log_fallback', tasksGt.tasks),
    },
    rankingLogVsQroot: {
      underFallback: compositePair('log_fallback', 'default', tasksGt.tasks),
      underBestFit: compositePair('log_best_fit', 'best_fit_qroot', tasksGt.tasks),
    },
    qrootVsSqrtUnderFallback: compositePair('default', 'sqrt_fallback', tasksGt.tasks),
  };

  if (STAGE === 1) {
    const pq = decisions.packingBestFitVsFallback.primaryQroot;
    const sl = decisions.packingBestFitVsFallback.sensitivityLog;
    const flipBestFit =
      pq.meanDeltaCompositeCore >= 0.05 - TOL &&
      pq.wtl.win > pq.wtl.loss &&
      pq.meanDeltaCompositeDist <= 0.02 + TOL &&
      sl.meanDeltaCompositeCore >= -TOL;
    decisions.packingBestFitVsFallback.proposeFlip = flipBestFit;
    const winningPacking = flipBestFit ? 'best-fit' : 'monotonic-prefix-fallback';
    const rComp = flipBestFit ? decisions.rankingLogVsQroot.underBestFit : decisions.rankingLogVsQroot.underFallback;
    const flipLog =
      rComp.meanDeltaCompositeCore >= 0.05 - TOL &&
      rComp.wtl.win > rComp.wtl.loss &&
      rComp.meanDeltaCompositeDist <= 0.02 + TOL;
    decisions.rankingLogVsQroot.pairedUnderWinningPacking = winningPacking;
    decisions.rankingLogVsQroot.proposeFlip = flipLog;
    decisions.stage1CandidateArm = {
      packingStrategy: winningPacking,
      rankingStrategy: flipLog ? 'log-density' : 'qroot-density',
      anyFlipProposed: flipBestFit || flipLog,
    };
  }

  const output = {
    generatedAt: new Date().toISOString(),
    stage: STAGE,
    nodeVersion: process.version,
    codewinnowCommitSha: cwSha,
    algorithmVersion: ALGORITHM_VERSION,
    schemaVersion: '1.2.0',
    depsGtSha256: depsGtSha,
    tasksGtSha256: tasksGtSha,
    totalSelectorCalls: totalCalls,
    maxElapsedMs,
    slowCallsOver15s: slowCalls,
    repoInventory,
    depAudit,
    determinism,
    summaries,
    decisions,
    runs,
  };

  const outPath = path.join(OUT_DIR, `stage${STAGE}-results.json`);
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
  console.log(`\n[Stage ${STAGE}] Wrote ${outPath} (${totalCalls} calls, maxMs=${maxElapsedMs})`);
  console.log('=== DEPENDENCY AUDIT (AUDITED-SAMPLE ONLY) ===');
  console.log(JSON.stringify(depAudit.byLanguage, null, 2));
  console.log('By Edge Kind:', JSON.stringify(depAudit.byEdgeKind, null, 2));
  console.log('=== DETERMINISM ===');
  console.log(JSON.stringify(determinism, null, 2));
  console.log('=== DECISIONS ===');
  console.log(JSON.stringify(decisions, null, 2));
  console.log('=== SUMMARIES (4K / 8K / unbudgeted) ===');
  for (const arm of armSpecs) {
    const s4 = summaries[arm.name]['4000'];
    const s8 = summaries[arm.name]['8000'];
    const su = summaries[arm.name]['unbudgeted'];
    console.log(
      `${arm.name.padEnd(23)} | 4K c=${s4.meanCoreRecall.toFixed(4)} r=${s4.meanRelRecall.toFixed(4)} d=${s4.meanDistRate.toFixed(3)} e=${s4.emptyCount} | 8K c=${s8.meanCoreRecall.toFixed(4)} r=${s8.meanRelRecall.toFixed(4)} d=${s8.meanDistRate.toFixed(3)} e=${s8.emptyCount} | unb c=${su.meanCoreRecall.toFixed(4)} r=${su.meanRelRecall.toFixed(4)}`
    );
  }
} finally {
  fs.rmSync(tmpCompileDir, { recursive: true, force: true });
  fs.rmSync(tmpSymlinkDir, { recursive: true, force: true });
}
