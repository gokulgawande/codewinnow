import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { pathToFileURL } from 'url';

const CW_ROOT = process.cwd();
const EVAL_ROOT = process.argv.includes('--eval-root')
  ? process.argv[process.argv.indexOf('--eval-root') + 1]
  : '/tmp/cw-sql-eval';

const {
  getFiles,
  buildLocalDependencyGraph,
  selectTaskFiles,
  ALGORITHM_VERSION,
  MANIFEST_SCHEMA_VERSION,
} = await import(pathToFileURL(path.join(CW_ROOT, 'dist/index.mjs')).href);

const makeEdgeKey = (fromPath, toPath) => `${fromPath}\0${toPath}`;

// Standalone helper mirroring src/graph/sql-resolver.ts Pass 1 for audit-side abstention counts
function extractJinjaForAbstentionAudit(content) {
  const refs = [];
  const sources = [];
  let dynamicJinjaAbstentions = 0;
  let i = 0;
  const len = content.length;
  let controlDepth = 0;
  const refRe = /^\s*ref\s*\(\s*(['"])([^'"]+)\1\s*\)\s*$/;
  const srcRe = /^\s*source\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3\s*\)\s*$/;
  const startRe = /^\s*(for|if|elif|else|macro)\b/;
  const endRe = /^\s*(endfor|endif|endmacro)\b/;
  while (i < len) {
    const ch = content[i];
    const next = i + 1 < len ? content[i + 1] : '';
    if (ch === '-' && next === '-') { i += 2; while (i < len && content[i] !== '\n' && content[i] !== '\r') i++; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < len && !(content[i] === '*' && content[i + 1] === '/')) i++; i += 2; continue; }
    if (ch === "'") { i++; while (i < len) { if (content[i] === "'") { if (content[i + 1] === "'") { i += 2; continue; } i++; break; } i++; } continue; }
    if (ch === '{' && next === '#') { i += 2; while (i < len && !(content[i] === '#' && content[i + 1] === '}')) i++; i += 2; continue; }
    if (ch === '{' && next === '%') {
      const s = i + 2; i += 2;
      while (i < len && !(content[i] === '%' && content[i + 1] === '}')) i++;
      const t = content.slice(s, i).replace(/^-|-$/g, '').trim();
      i += 2;
      if (endRe.test(t)) { if (controlDepth > 0) controlDepth--; }
      else if (startRe.test(t)) { if (/^(elif|else)\b/.test(t)) { if (controlDepth === 0) controlDepth = 1; } else controlDepth++; }
      continue;
    }
    if (ch === '{' && next === '{') {
      const s = i + 2; i += 2;
      while (i < len && !(content[i] === '}' && content[i + 1] === '}')) i++;
      const expr = content.slice(s, i).replace(/^-|-$/g, '').trim();
      i += 2;
      if (controlDepth > 0) { if (/\b(ref|source)\s*\(/.test(expr)) dynamicJinjaAbstentions++; }
      else {
        const rm = refRe.exec(expr);
        if (rm) refs.push(rm[2]);
        else {
          const sm = srcRe.exec(expr);
          if (sm) sources.push({ source: sm[2], table: sm[4] });
          else if (/\b(ref|source)\s*\(/.test(expr)) dynamicJinjaAbstentions++;
        }
      }
      continue;
    }
    i++;
  }
  return { refs, sources, dynamicJinjaAbstentions };
}

const PROJECTS = [
  {
    id: 'jaffle',
    name: 'dbt-labs/jaffle_shop_duckdb',
    url: 'https://github.com/dbt-labs/jaffle_shop_duckdb',
    commitSha: '20cc904370818ceab08cf19f8fd196e9e81def88',
    manifestSource: 'dbt parse (dbt-duckdb)',
    manifestPath: path.join(EVAL_ROOT, 'jaffle-manifest.json'),
  },
  {
    id: 'github',
    name: 'fivetran/dbt_github',
    url: 'https://github.com/fivetran/dbt_github',
    commitSha: '14ea5cc2166b8e61b29756459fdb31f8df240087',
    manifestSource: 'committed docs/manifest.json',
    manifestPath: path.join(EVAL_ROOT, 'repos/github/docs/manifest.json'),
  },
  {
    id: 'stripe',
    name: 'fivetran/dbt_stripe',
    commitSha: '348c8954b5517995e3e0a90e21b7ab2fc59d3bf2',
    url: 'https://github.com/fivetran/dbt_stripe',
    manifestSource: 'committed docs/manifest.json',
    manifestPath: path.join(EVAL_ROOT, 'repos/stripe/docs/manifest.json'),
  },
];

// Pre-registered queries from benchmarks/sql-slice-1/PROTOCOL.md §6
const SELECTION_CELLS = [
  {
    id: 'jaffle-1',
    projectId: 'jaffle',
    query: 'Fix customer lifetime value aggregation logic in orders and customers model',
  },
  {
    id: 'jaffle-2',
    projectId: 'jaffle',
    query: 'Update payment method breakdown calculation in orders model',
  },
  {
    id: 'github-1',
    projectId: 'github',
    query: 'Fix pull request review and merge metrics calculation',
  },
  {
    id: 'github-2',
    projectId: 'github',
    query: 'Update issue close time and label aggregation logic',
  },
  {
    id: 'stripe-1',
    projectId: 'stripe',
    query: 'Fix customer invoice and subscription revenue metrics',
  },
  {
    id: 'stripe-2',
    projectId: 'stripe',
    query: 'Update payment intent and refund balance transaction rollup',
  },
];

function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function classifyAbstentionsInSql(content, modelsByStem, yamlSourceDefs) {
  const counts = {
    twoArgRef: 0,
    dynamicJinja: 0,
    ambiguousModelRef: 0,
    missingModelRef: 0,
    missingOrAmbiguousSourceYaml: 0,
  };

  // Detect two-arg ref('pkg', 'model') outside comments/strings via naive scan after comment stripping
  const noComments = content
    .replace(/\{#[\s\S]*?#\}/g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const twoArgMatches = noComments.match(/\{\{-?\s*ref\s*\(\s*(['"])[^'"]+\1\s*,\s*(['"])[^'"]+\2\s*\)\s*-?\}\}/g);
  if (twoArgMatches) {
    counts.twoArgRef += twoArgMatches.length;
  }

  const jinja = extractJinjaForAbstentionAudit(content);
  // Subtract two-arg refs already counted above if also captured in dynamicJinjaAbstentions
  counts.dynamicJinja += Math.max(0, jinja.dynamicJinjaAbstentions - counts.twoArgRef);

  for (const r of jinja.refs) {
    const cands = modelsByStem.get(r.toLowerCase()) || [];
    if (cands.length === 0) counts.missingModelRef++;
    else if (cands.length > 1) counts.ambiguousModelRef++;
  }

  for (const s of jinja.sources) {
    const key = `${s.source.toLowerCase()}\0${s.table.toLowerCase()}`;
    const cands = yamlSourceDefs.get(key) || new Set();
    if (cands.size !== 1) counts.missingOrAmbiguousSourceYaml++;
  }

  const total =
    counts.twoArgRef +
    counts.dynamicJinja +
    counts.ambiguousModelRef +
    counts.missingModelRef +
    counts.missingOrAmbiguousSourceYaml;

  return { ...counts, total };
}

function parseDbtYamlSourceFiles(files) {
  const map = new Map();
  for (const file of files) {
    const np = normPath(file.relativePath);
    if (!np.endsWith('.yml') && !np.endsWith('.yaml')) continue;
    const lines = file.content.split(/\r?\n/);
    let sourcesIndent = null;
    let currentSource = null;
    let sourceItemIndent = null;
    let tablesIndent = null;
    let tableItemIndent = null;
    for (const rawLine of lines) {
      const tc = rawLine.trim();
      if (!tc || tc.startsWith('#')) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      const stripped = tc.replace(/\s+#.*$/, '').trim();
      if (sourcesIndent !== null && indent <= sourcesIndent && !/^sources\s*:/.test(stripped)) {
        sourcesIndent = null; currentSource = null; sourceItemIndent = null; tablesIndent = null; tableItemIndent = null;
      }
      if (/^sources\s*:\s*$/.test(stripped)) {
        sourcesIndent = indent; currentSource = null; sourceItemIndent = null; tablesIndent = null; tableItemIndent = null;
        continue;
      }
      if (sourcesIndent === null) continue;
      if (tablesIndent !== null && indent <= tablesIndent && !/^tables\s*:/.test(stripped)) {
        tablesIndent = null; tableItemIndent = null;
      }
      if (tablesIndent === null) {
        const sm = /^-\s*name\s*:\s*(['"]?)([A-Za-z0-9_.-]+)\1\s*$/.exec(stripped);
        if (sm && (sourceItemIndent === null || indent === sourceItemIndent)) {
          currentSource = sm[2]; sourceItemIndent = indent; continue;
        }
        if (/^tables\s*:\s*$/.test(stripped) && currentSource !== null) {
          tablesIndent = indent; tableItemIndent = null; continue;
        }
        continue;
      }
      const tm = /^-\s*name\s*:\s*(['"]?)([A-Za-z0-9_.-]+)\1\s*$/.exec(stripped);
      if (tm && currentSource !== null && indent > tablesIndent) {
        if (tableItemIndent === null) tableItemIndent = indent;
        if (indent === tableItemIndent) {
          const key = `${currentSource.toLowerCase()}\0${tm[2].toLowerCase()}`;
          if (!map.has(key)) map.set(key, new Set());
          map.get(key).add(np);
        }
      }
    }
  }
  return map;
}

function classifyFnCause(fromContent, toPath, depNode) {
  if (/\{\{-?\s*ref\s*\(\s*['"][^'"]+['"]\s*,\s*['"][^'"]+['"]\s*\)/.test(fromContent)) {
    return 'two-arg-ref';
  }
  if (/\{%-?\s*(for|if|macro)\b/.test(fromContent)) {
    return 'dynamic-jinja-or-control-block';
  }
  if (depNode.startsWith('source.')) {
    return 'source-yaml-missing-or-ambiguous';
  }
  return 'unmatched-or-ambiguous-ref';
}

const projectResults = [];
const selectionResults = [];
const repoData = new Map();

for (const proj of PROJECTS) {
  const repoDir = path.join(EVAL_ROOT, 'repos', proj.id);
  const manifest = JSON.parse(fs.readFileSync(proj.manifestPath, 'utf8'));
  const manifestSha = sha256File(proj.manifestPath);

  const validatedFiles = await getFiles(repoDir);
  const validatedMap = new Map(validatedFiles.map(f => [normPath(f.relativePath), f]));
  const fileSet = new Set(validatedMap.keys());

  // Index SQL model stems & YAML sources to classify abstentions cleanly
  const modelsByStem = new Map();
  for (const np of fileSet) {
    if (np.toLowerCase().endsWith('.sql')) {
      const stem = path.posix.basename(np, path.posix.extname(np)).toLowerCase();
      if (!modelsByStem.has(stem)) modelsByStem.set(stem, []);
      modelsByStem.get(stem).push(np);
    }
  }
  const yamlSourceDefs = parseDbtYamlSourceFiles(validatedFiles);

  // Build expected in-repo (from, to) set from manifest.json
  const evaluatedModels = new Map(); // normPath -> node
  const allManifestModelsByPath = new Map();
  for (const [nodeId, node] of Object.entries(manifest.nodes || {})) {
    if (node.resource_type !== 'model') continue;
    const fp = normPath(node.original_file_path || '');
    if (!fp.toLowerCase().endsWith('.sql')) continue;
    if (fileSet.has(fp)) {
      evaluatedModels.set(fp, { nodeId, node });
      allManifestModelsByPath.set(fp, { nodeId, node });
    }
  }

  const expectedEdges = new Map(); // "from\0to" -> { from, to, depNodeId, depKind }
  let outOfScopeExternalModelDeps = 0;
  let outOfScopeExternalSourceDeps = 0;
  let outOfScopeOtherDeps = 0;

  for (const [fromPath, { node }] of evaluatedModels.entries()) {
    const deps = (node.depends_on && node.depends_on.nodes) || [];
    for (const depId of deps) {
      if (depId.startsWith('model.')) {
        const depNode = manifest.nodes[depId];
        const toPath = depNode ? normPath(depNode.original_file_path || '') : '';
        if (depNode && toPath && fileSet.has(toPath) && toPath !== fromPath) {
          expectedEdges.set(`${fromPath}\0${toPath}`, { from: fromPath, to: toPath, depNodeId: depId, depKind: 'model' });
        } else {
          outOfScopeExternalModelDeps++;
        }
      } else if (depId.startsWith('source.')) {
        const srcNode = manifest.sources && manifest.sources[depId];
        const toPath = srcNode ? normPath(srcNode.original_file_path || '') : '';
        if (srcNode && toPath && fileSet.has(toPath)) {
          expectedEdges.set(`${fromPath}\0${toPath}`, { from: fromPath, to: toPath, depNodeId: depId, depKind: 'source' });
        } else {
          outOfScopeExternalSourceDeps++;
        }
      } else {
        outOfScopeOtherDeps++;
      }
    }
  }

  // Run CodeWinnow dependency graph
  const graph = buildLocalDependencyGraph(validatedFiles);

  const emittedDbtRefEdges = new Map(); // "from\0to" -> { from, to }
  let emittedSqlLineageFromModels = 0;

  for (const fromPath of evaluatedModels.keys()) {
    const fileObj = validatedMap.get(fromPath);
    const outs = graph.imports.get(fileObj.relativePath) || new Set();
    for (const toOrig of outs) {
      const toPath = normPath(toOrig);
      const kind = graph.edgeKinds?.get(makeEdgeKey(fileObj.relativePath, toOrig));
      if (kind === 'dbt-ref') {
        emittedDbtRefEdges.set(`${fromPath}\0${toPath}`, { from: fromPath, to: toPath });
      } else if (kind === 'sql-lineage') {
        emittedSqlLineageFromModels++;
      }
    }
  }

  const tpList = [];
  const fpList = [];
  const fnList = [];

  for (const [k, edge] of emittedDbtRefEdges.entries()) {
    if (expectedEdges.has(k)) {
      tpList.push(edge);
    } else {
      fpList.push({
        from: edge.from,
        to: edge.to,
        toExistsInManifest: allManifestModelsByPath.has(edge.to) || Object.values(manifest.sources || {}).some(s => normPath(s.original_file_path || '') === edge.to),
      });
    }
  }

  for (const [k, edge] of expectedEdges.entries()) {
    if (!emittedDbtRefEdges.has(k)) {
      const fromContent = validatedMap.get(edge.from).content;
      fnList.push({
        from: edge.from,
        to: edge.to,
        depKind: edge.depKind,
        depNodeId: edge.depNodeId,
        cause: classifyFnCause(fromContent, edge.to, edge.depNodeId),
      });
    }
  }

  // Abstention totals across evaluated model files (never folded into TP/FP/FN)
  const abstentions = {
    twoArgRef: 0,
    dynamicJinja: 0,
    ambiguousModelRef: 0,
    missingModelRef: 0,
    missingOrAmbiguousSourceYaml: 0,
    total: 0,
  };
  for (const fromPath of evaluatedModels.keys()) {
    const a = classifyAbstentionsInSql(validatedMap.get(fromPath).content, modelsByStem, yamlSourceDefs);
    abstentions.twoArgRef += a.twoArgRef;
    abstentions.dynamicJinja += a.dynamicJinja;
    abstentions.ambiguousModelRef += a.ambiguousModelRef;
    abstentions.missingModelRef += a.missingModelRef;
    abstentions.missingOrAmbiguousSourceYaml += a.missingOrAmbiguousSourceYaml;
    abstentions.total += a.total;
  }

  const tp = tpList.length;
  const fp = fpList.length;
  const fn = fnList.length;
  const precision = tp + fp === 0 ? null : Number((tp / (tp + fp)).toFixed(4));
  const recall = tp + fn === 0 ? null : Number((tp / (tp + fn)).toFixed(4));
  const fpRate = tp + fp === 0 ? 0 : Number((fp / (tp + fp)).toFixed(4));

  projectResults.push({
    id: proj.id,
    name: proj.name,
    url: proj.url,
    commitSha: proj.commitSha,
    manifestSource: proj.manifestSource,
    manifestSha256: manifestSha,
    validatedFileCount: validatedFiles.length,
    evaluatedModelCount: evaluatedModels.size,
    expectedInRepoEdges: expectedEdges.size,
    emittedDbtRefEdges: emittedDbtRefEdges.size,
    emittedSqlLineageFromModels,
    tp,
    fp,
    fn,
    precision,
    recall,
    fpRate,
    stopRuleTriggered: fpRate > 0.05,
    abstentions,
    outOfScopeDeps: {
      externalModelDeps: outOfScopeExternalModelDeps,
      externalSourceDeps: outOfScopeExternalSourceDeps,
      otherDeps: outOfScopeOtherDeps,
    },
    falsePositives: fpList.sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`)),
    falseNegatives: fnList.sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`)),
  });

  repoData.set(proj.id, { validatedFiles, evaluatedModels, expectedEdges, manifest });
}

// Compute pooled totals
const pooled = projectResults.reduce(
  (acc, p) => {
    acc.tp += p.tp;
    acc.fp += p.fp;
    acc.fn += p.fn;
    acc.abstentions.total += p.abstentions.total;
    acc.abstentions.twoArgRef += p.abstentions.twoArgRef;
    acc.abstentions.dynamicJinja += p.abstentions.dynamicJinja;
    acc.abstentions.ambiguousModelRef += p.abstentions.ambiguousModelRef;
    acc.abstentions.missingModelRef += p.abstentions.missingModelRef;
    acc.abstentions.missingOrAmbiguousSourceYaml += p.abstentions.missingOrAmbiguousSourceYaml;
    acc.emittedDbtRefEdges += p.emittedDbtRefEdges;
    acc.expectedInRepoEdges += p.expectedInRepoEdges;
    return acc;
  },
  {
    tp: 0,
    fp: 0,
    fn: 0,
    emittedDbtRefEdges: 0,
    expectedInRepoEdges: 0,
    abstentions: {
      twoArgRef: 0,
      dynamicJinja: 0,
      ambiguousModelRef: 0,
      missingModelRef: 0,
      missingOrAmbiguousSourceYaml: 0,
      total: 0,
    },
  }
);
pooled.precision = pooled.tp + pooled.fp === 0 ? null : Number((pooled.tp / (pooled.tp + pooled.fp)).toFixed(4));
pooled.recall = pooled.tp + pooled.fn === 0 ? null : Number((pooled.tp / (pooled.tp + pooled.fn)).toFixed(4));
pooled.fpRate = pooled.tp + pooled.fp === 0 ? 0 : Number((pooled.fp / (pooled.tp + pooled.fp)).toFixed(4));
pooled.stopRuleTriggered = pooled.fpRate > 0.05;

// Run 6 selection cells (graph-on vs graph-off at maxOutputTokens: 4000)
const BUDGET = 4000;
const STOP = new Set(['fix', 'update', 'in', 'and', 'logic', 'model', 'calculation', 'metrics', 'rollup', 'breakdown', 'time']);
for (const cell of SELECTION_CELLS) {
  const { validatedFiles, evaluatedModels, expectedEdges } = repoData.get(cell.projectId);
  const queryTerms = cell.query.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2 && !STOP.has(t));

  // Mechanically select target model(s): manifest models whose filename stem contains the most query terms (tie-broken: max >= 2 or top match)
  const scoredModels = [];
  for (const fp of evaluatedModels.keys()) {
    const stem = path.posix.basename(fp, '.sql').toLowerCase();
    const hits = queryTerms.filter(t => stem.includes(t)).length;
    if (hits > 0) scoredModels.push({ fp, hits });
  }
  scoredModels.sort((a, b) => b.hits - a.hits || a.fp.localeCompare(b.fp));
  const topHits = scoredModels.length > 0 ? scoredModels[0].hits : 0;
  const targetModels = scoredModels.filter(m => m.hits >= Math.max(1, topHits - 1)).slice(0, 3).map(m => m.fp);

  // Ground-truth relevant set = target model(s) + their direct in-repo upstream manifest deps
  const gtRelevantSet = new Set(targetModels);
  for (const tm of targetModels) {
    for (const edge of expectedEdges.values()) {
      if (edge.from === tm) gtRelevantSet.add(edge.to);
    }
  }

  const offRes = selectTaskFiles(validatedFiles, cell.query, { maxOutputTokens: BUDGET, disableGraphExpansion: true });
  const onRes = selectTaskFiles(validatedFiles, cell.query, { maxOutputTokens: BUDGET });

  const offSet = new Set(offRes.selectedFiles.map(f => normPath(f.relativePath)));
  const onSet = new Set(onRes.selectedFiles.map(f => normPath(f.relativePath)));

  const added = [...onSet].filter(p => !offSet.has(p)).sort();
  const dropped = [...offSet].filter(p => !onSet.has(p)).sort();
  const droppedRelevant = dropped.filter(p => gtRelevantSet.has(p));
  const addedRelevant = added.filter(p => gtRelevantSet.has(p));

  const offRelHits = [...gtRelevantSet].filter(p => offSet.has(p)).length;
  const onRelHits = [...gtRelevantSet].filter(p => onSet.has(p)).length;
  const offRelRecall = gtRelevantSet.size === 0 ? null : Number((offRelHits / gtRelevantSet.size).toFixed(4));
  const onRelRecall = gtRelevantSet.size === 0 ? null : Number((onRelHits / gtRelevantSet.size).toFixed(4));
  const delta = offRelRecall === null || onRelRecall === null ? null : Number((onRelRecall - offRelRecall).toFixed(4));

  let verdict = 'NEUTRAL';
  if (droppedRelevant.length > 0) verdict = 'HARMFUL';
  else if (addedRelevant.length > 0) verdict = 'PASS';

  selectionResults.push({
    id: cell.id,
    projectId: cell.projectId,
    query: cell.query,
    budget: BUDGET,
    targetModels,
    gtRelevantFiles: [...gtRelevantSet].sort(),
    offSelected: [...offSet].sort(),
    onSelected: [...onSet].sort(),
    added,
    dropped,
    addedRelevant,
    droppedRelevant,
    offRelHits,
    onRelHits,
    gtCount: gtRelevantSet.size,
    offRelRecall,
    onRelRecall,
    deltaRelRecall: delta,
    verdict,
  });
}

const harmfulCells = selectionResults.filter(c => c.verdict === 'HARMFUL').length;
const output = {
  generatedAt: new Date().toISOString(),
  algorithmVersion: ALGORITHM_VERSION,
  manifestSchemaVersion: MANIFEST_SCHEMA_VERSION,
  nodeVersion: process.version,
  codewinnowCommitSha: 'f4b5b3a3249dd634b337c5603112ea284ccf12b5',
  budget: BUDGET,
  pooled,
  projects: projectResults,
  selectionCells: selectionResults,
  selectionSummary: {
    total: selectionResults.length,
    pass: selectionResults.filter(c => c.verdict === 'PASS').length,
    neutral: selectionResults.filter(c => c.verdict === 'NEUTRAL').length,
    harmful: harmfulCells,
  },
};

fs.mkdirSync(path.join(CW_ROOT, 'benchmarks/sql-slice-1'), { recursive: true });
fs.writeFileSync(
  path.join(CW_ROOT, 'benchmarks/sql-slice-1/results.json'),
  JSON.stringify(output, null, 2) + '\n',
  'utf8'
);

console.log('=== POOLED ===');
console.log(JSON.stringify(pooled, null, 2));
console.log('=== PROJECTS ===');
for (const p of projectResults) {
  console.log(p.id, {
    models: p.evaluatedModelCount,
    expected: p.expectedInRepoEdges,
    emitted: p.emittedDbtRefEdges,
    tp: p.tp,
    fp: p.fp,
    fn: p.fn,
    P: p.precision,
    R: p.recall,
    fpRate: p.fpRate,
    stop: p.stopRuleTriggered,
    abst: p.abstentions.total,
    sqlLineage: p.emittedSqlLineageFromModels,
    oos: p.outOfScopeDeps,
  });
}
console.log('=== SELECTION CELLS ===');
for (const c of selectionResults) {
  console.log(c.id, c.verdict, { off: `${c.offRelHits}/${c.gtCount}`, on: `${c.onRelHits}/${c.gtCount}`, delta: c.deltaRelRecall, added: c.added, dropped: c.dropped, droppedRelevant: c.droppedRelevant });
}
