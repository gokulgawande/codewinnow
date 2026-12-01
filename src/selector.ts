import * as crypto from 'crypto';
import * as path from 'path';
import {
  FileInfo,
  OutputFormat,
  ValidatedFile,
  SelectionReasonCode,
  FileSelectionDecision,
  ManifestSelectionMetadata,
} from './types.js';
import { countTokens } from './tokenizer.js';
import { generateOutput } from './processor.js';

export type { SelectionReasonCode, FileSelectionDecision, ManifestSelectionMetadata };

export interface SelectorOptions {
  maxOutputTokens?: number;
  format?: OutputFormat;
  explain?: boolean;
}

export interface SelectionResult {
  selectedFiles: ValidatedFile[];
  metadata: ManifestSelectionMetadata;
  explanationText?: string;
}

// ============================================================================
// Named Algorithmic Constants
// ============================================================================

export const ALGORITHM_VERSION = '1.0.0';

/** Weight for exact term match in file base name */
export const WEIGHT_PATH_EXACT = 12.0;

/** Weight for sub-token or directory term match in file path */
export const WEIGHT_PATH_SUBTOKEN = 6.0;

/** Weight bonus for term match in declaration statements (class, interface, function, type, export) */
export const WEIGHT_DECLARATION = 4.0;

/** Base weight for term match in file content body */
export const WEIGHT_CONTENT = 1.0;

/** Multiplier for documentation body content when path does not match */
export const WEIGHT_DOC_MULTIPLIER = 0.05;

/** Multiplier for documentation body content when path matches */
export const WEIGHT_DOC_PATH_MATCHED = 0.50;

/** Score discount applied to test file candidates to prioritize production code */
export const WEIGHT_TEST_DISCOUNT = 0.12;

/** Score discount applied to root tooling configuration files (vitest, jest, etc.) */
export const WEIGHT_TOOLING_CONFIG_DISCOUNT = 0.20;

/** Multiplier for multi-term query coverage bonus */
export const COVERAGE_MULTIPLIER = 5.0;

/** Exponent for multi-term coverage scaling to separate multi-term matches from isolated matches */
export const COVERAGE_EXPONENT = 1.5;

/** Minimum lexical score required for a candidate to be considered as a graph seed */
export const SEED_SCORE_THRESHOLD = 3.0;

/** Fraction of max lexical score required for top seeds */
export const SEED_RELATIVE_FRACTION = 0.30;

/** Maximum number of seed files used for graph expansion */
export const MAX_SEEDS = 3;

/** Maximum depth of local dependency graph expansion hops */
export const MAX_GRAPH_HOPS = 2;

/** Score decay factor when expanding to an imported local dependency */
export const DECAY_IMPORT_DEPENDENCY = 0.65;

/** Score decay factor when expanding to an incoming importer */
export const DECAY_IMPORTER_DEPENDENCY = 0.50;

/** Second-hop propagation decay factor */
export const DECAY_SECOND_HOP = 0.50;

/** Dampening factor for incoming importer expansion to test files */
export const DECAY_TEST_IMPORTER = 0.20;

/** Minimum absolute score required for selection */
export const SELECTION_MIN_SCORE = 3.5;

/** Cutoff ratio relative to maximum candidate total score */
export const SELECTION_CUTOFF_RATIO = 0.20;

// ============================================================================
// Stop Words and Code Term Aliases
// ============================================================================

export const STOP_WORDS = new Set([
  'a', 'about', 'above', 'across', 'after', 'again', 'against', 'all', 'almost',
  'alone', 'along', 'already', 'also', 'although', 'always', 'am', 'among', 'an',
  'and', 'another', 'any', 'anybody', 'anyone', 'anything', 'anywhere', 'are',
  'around', 'as', 'at', 'back', 'be', 'became', 'because', 'become', 'becomes',
  'becoming', 'been', 'before', 'beforehand', 'behind', 'being', 'below', 'beside',
  'besides', 'between', 'beyond', 'both', 'but', 'by', 'can', 'cannot', 'could',
  'did', 'do', 'does', 'doing', 'done', 'down', 'due', 'during', 'each', 'either',
  'else', 'elsewhere', 'empty', 'enough', 'even', 'ever', 'every', 'everyone',
  'everything', 'everywhere', 'except', 'few', 'first', 'for', 'former',
  'formerly', 'from', 'further', 'had', 'has', 'have', 'having', 'he', 'hence',
  'her', 'here', 'hereafter', 'hereby', 'herein', 'hereupon', 'hers', 'herself',
  'him', 'himself', 'his', 'how', 'however', 'i', 'ie', 'if', 'in', 'into', 'is',
  'it', 'its', 'itself', 'just', 'keep', 'last', 'latter', 'latterly', 'least',
  'less', 'made', 'many', 'may', 'me', 'meanwhile', 'might', 'more', 'moreover',
  'most', 'mostly', 'move', 'much', 'must', 'my', 'myself', 'name', 'namely',
  'neither', 'never', 'nevertheless', 'next', 'no', 'nobody', 'none', 'noone',
  'nor', 'not', 'nothing', 'now', 'nowhere', 'of', 'off', 'often', 'on', 'once',
  'one', 'only', 'onto', 'or', 'other', 'others', 'otherwise', 'our', 'ours',
  'ourselves', 'out', 'over', 'own', 'part', 'per', 'perhaps', 'please', 'put',
  'rather', 're', 'same', 'see', 'seem', 'seemed', 'seeming', 'seems', 'several',
  'she', 'should', 'since', 'so', 'some', 'somehow', 'someone', 'something',
  'sometime', 'sometimes', 'somewhere', 'still', 'such', 'than', 'that', 'the',
  'their', 'theirs', 'them', 'themselves', 'then', 'thence', 'there',
  'thereafter', 'thereby', 'therefore', 'therein', 'thereupon', 'these', 'they',
  'this', 'those', 'though', 'through', 'throughout', 'thru', 'thus', 'to',
  'together', 'too', 'top', 'toward', 'towards', 'under', 'until', 'up', 'upon',
  'us', 'very', 'via', 'was', 'we', 'well', 'were', 'what', 'whatever', 'when',
  'whence', 'whenever', 'where', 'whereafter', 'whereas', 'whereby', 'wherein',
  'whereupon', 'wherever', 'whether', 'which', 'while', 'whither', 'who',
  'whoever', 'whole', 'whom', 'whose', 'why', 'will', 'with', 'within', 'without',
  'would', 'yet', 'you', 'your', 'yours', 'yourself', 'yourselves',
  // Common generic task and repository tokens
  'add', 'implement', 'support', 'allow', 'using', 'eg', 'file', 'files',
  'repo', 'repository', 'repositories', 'project', 'code', 'codebase',
  'implementation', 'module', 'line', 'lines', 'prevent', 'defined',
  'large', 'small', 'get', 'set', 'make', 'sure', 'ensure'
]);

/** Standard software terminology synonyms/abbreviations for matching task descriptions to code */
export const CODE_TERM_ALIASES: Record<string, string[]> = {
  configuration: ['config'],
  authentication: ['auth'],
  utilities: ['utils', 'util'],
  utility: ['utils', 'util'],
  specification: ['spec'],
  specifications: ['spec'],
  documentation: ['docs', 'doc'],
  directory: ['dir'],
  directories: ['dir'],
};

// ============================================================================
// Normalization and Tokenization Utilities
// ============================================================================

/**
 * Splits an identifier (camelCase, PascalCase, snake_case, kebab-case, dots)
 * into constituent sub-tokens.
 */
export function splitIdentifier(identifier: string): string[] {
  if (!identifier) return [];
  const parts = identifier.split(/[\s./\\_-]+/);
  const result: string[] = [];

  for (const part of parts) {
    if (!part) continue;
    const subWords = part
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z\d]+)/g, '$1 $2')
      .split(/\s+/)
      .map(w => w.toLowerCase())
      .filter(w => w.length > 0);

    for (const sw of subWords) {
      result.push(sw);
    }

    const wholeLower = part.toLowerCase();
    if (subWords.length > 1 && wholeLower.length >= 3 && !result.includes(wholeLower)) {
      result.push(wholeLower);
    }
  }

  return result;
}

/**
 * Deterministic suffix stemmer for common software engineering inflections.
 */
export function stemTerm(term: string): string {
  const t = term.toLowerCase();
  if (t.length <= 3) return t;

  if (t.endsWith('ies') && t.length > 4) {
    return t.slice(0, -3) + 'y';
  }
  if (t.endsWith('ing') && t.length > 5) {
    const base = t.slice(0, -3);
    if (base.length > 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (t.endsWith('tions') && t.length > 6) {
    return t.slice(0, -5) + 't';
  }
  if (t.endsWith('tion') && t.length > 5) {
    return t.slice(0, -4) + 't';
  }
  if (t.endsWith('ses') && t.length > 4) {
    return t.slice(0, -2);
  }
  if (t.endsWith('es') && t.length > 4) {
    return t.slice(0, -2);
  }
  if (t.endsWith('ed') && t.length > 4) {
    const base = t.slice(0, -2);
    if (base.length > 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (t.endsWith('s') && t.length > 3 && !t.endsWith('ss')) {
    return t.slice(0, -1);
  }

  return t;
}

/**
 * Extracts and indexes all identifier sub-tokens from file content into frequency map.
 */
export function extractFileTokens(content: string): Map<string, number> {
  const tokenFreq = new Map<string, number>();
  const words = content.match(/[a-zA-Z0-9_\-]+/g) || [];
  for (const w of words) {
    const subWords = splitIdentifier(w);
    for (const sw of subWords) {
      if (sw.length < 2) continue;
      const lower = sw.toLowerCase();
      tokenFreq.set(lower, (tokenFreq.get(lower) || 0) + 1);
      const stem = stemTerm(lower);
      if (stem !== lower && stem.length >= 2) {
        tokenFreq.set(stem, (tokenFreq.get(stem) || 0) + 1);
      }
    }
  }
  return tokenFreq;
}

export interface ParsedQuery {
  rawTerms: string[];
  stemmedMap: Map<string, string>;
  allSearchTerms: Set<string>;
}

/**
 * Parses and normalizes a task description into search terms, filtering stop words and expanding aliases.
 */
export function parseTaskQuery(taskDescription: string): ParsedQuery {
  const trimmed = taskDescription.trim();
  if (!trimmed) {
    throw new Error('Task description cannot be empty or whitespace.');
  }

  const rawTokens = trimmed.match(/[a-zA-Z0-9_\-./]+/g) || [];
  const rawTerms: string[] = [];
  const stemmedMap = new Map<string, string>();
  const allSearchTerms = new Set<string>();

  for (const token of rawTokens) {
    const subWords = splitIdentifier(token);
    for (const w of subWords) {
      if (w.length < 2) continue;
      if (STOP_WORDS.has(w)) continue;

      if (!rawTerms.includes(w)) {
        rawTerms.push(w);
      }
      allSearchTerms.add(w);

      const stem = stemTerm(w);
      if (stem.length >= 2 && !STOP_WORDS.has(stem)) {
        allSearchTerms.add(stem);
        if (!stemmedMap.has(stem)) {
          stemmedMap.set(stem, w);
        }
      }

      if (CODE_TERM_ALIASES[w]) {
        for (const alias of CODE_TERM_ALIASES[w]) {
          if (!rawTerms.includes(alias) && !STOP_WORDS.has(alias)) {
            rawTerms.push(alias);
            allSearchTerms.add(alias);
          }
        }
      }
    }
  }

  return {
    rawTerms,
    stemmedMap,
    allSearchTerms,
  };
}

/**
 * Computes a SHA-256 digest of the task description for auditable, privacy-preserving manifest recording.
 */
export function hashTaskDescription(taskDescription: string): string {
  return crypto.createHash('sha256').update(taskDescription.trim()).digest('hex');
}

// ============================================================================
// Local Dependency Graph
// ============================================================================

export interface LocalDependencyGraph {
  imports: Map<string, Set<string>>;
  importedBy: Map<string, Set<string>>;
}

/**
 * Resolves a relative import specifier from a source file against the known repository files.
 */
function resolveRelativeImport(fromPath: string, specifier: string, fileSet: Set<string>): string | null {
  if (!specifier.startsWith('.')) {
    return null; // Ignore external/bare package imports
  }

  const fromDir = path.posix.dirname(fromPath);
  const normalized = path.posix.normalize(path.posix.join(fromDir, specifier));

  // 1. Direct match
  if (fileSet.has(normalized)) {
    return normalized;
  }

  // 2. TypeScript/JavaScript extension mapping
  const ext = path.posix.extname(normalized);
  const baseWithoutExt = ext ? normalized.slice(0, -ext.length) : normalized;

  const candidateExtensions = ['.ts', '.tsx', '.js', '.jsx', '.json', '.mjs', '.cjs'];
  for (const cExt of candidateExtensions) {
    const candidate = baseWithoutExt + cExt;
    if (fileSet.has(candidate)) {
      return candidate;
    }
  }

  // 3. Index file resolution
  const candidateIndexFiles = [
    `${normalized}/index.ts`,
    `${normalized}/index.tsx`,
    `${normalized}/index.js`,
    `${normalized}/index.jsx`,
  ];
  for (const idxCandidate of candidateIndexFiles) {
    if (fileSet.has(idxCandidate)) {
      return idxCandidate;
    }
  }

  return null;
}

/**
 * Builds a local import graph for the provided validated files without executing repository code.
 */
export function buildLocalDependencyGraph(files: ValidatedFile[]): LocalDependencyGraph {
  const fileSet = new Set(files.map(f => f.relativePath));
  const imports = new Map<string, Set<string>>();
  const importedBy = new Map<string, Set<string>>();

  for (const f of files) {
    imports.set(f.relativePath, new Set());
    importedBy.set(f.relativePath, new Set());
  }

  const importRegex = /(?:import\s+(?:[\w*\s{},]*\s+from\s+)?|export\s+(?:[\w*\s{},]*\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

  for (const file of files) {
    const ext = path.extname(file.relativePath).toLowerCase();
    if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
      continue;
    }

    let match: RegExpExecArray | null;
    importRegex.lastIndex = 0;
    while ((match = importRegex.exec(file.content)) !== null) {
      const specifier = match[1];
      const resolved = resolveRelativeImport(file.relativePath, specifier, fileSet);
      if (resolved && resolved !== file.relativePath) {
        imports.get(file.relativePath)!.add(resolved);
        importedBy.get(resolved)!.add(file.relativePath);
      }
    }
  }

  return { imports, importedBy };
}

// ============================================================================
// Lexical Scoring and Graph Expansion
// ============================================================================

interface ScoredCandidate {
  file: ValidatedFile;
  lexicalScore: number;
  graphBoost: number;
  totalScore: number;
  reasons: Set<SelectionReasonCode>;
  matchedTerms: Set<string>;
  supportingPaths: Set<string>;
}

/**
 * Scores a single validated file lexically against the parsed query terms using sub-token indexing and TF-IDF weighting.
 */
function scoreLexicalFile(
  file: ValidatedFile,
  query: ParsedQuery,
  fileTokens: Map<string, number>,
  df: Map<string, number>,
  totalCandidateFiles: number
): {
  score: number;
  reasons: Set<SelectionReasonCode>;
  matchedTerms: Set<string>;
} {
  let score = 0;
  const reasons = new Set<SelectionReasonCode>();
  const matchedTerms = new Set<string>();

  const isDoc = file.relativePath.endsWith('.md') || file.relativePath.endsWith('.txt');
  const isTest = file.relativePath.includes('.test.') || file.relativePath.includes('.spec.') || file.relativePath.includes('tests/');
  const isRootConfig = file.relativePath.startsWith('vitest.') || file.relativePath.startsWith('jest.');

  const pathTokens = splitIdentifier(file.relativePath);
  const baseName = path.basename(file.relativePath);
  const baseTokens = splitIdentifier(baseName);

  for (const term of query.rawTerms) {
    const stem = stemTerm(term);
    const termDf = df.get(term) || 1;
    const idf = Math.log(1 + totalCandidateFiles / termDf);

    let pathMatched = false;

    // Exact or stemmed match in base name
    if (baseTokens.includes(term) || (stem.length >= 3 && baseTokens.some(bt => stemTerm(bt) === stem))) {
      score += WEIGHT_PATH_EXACT * idf;
      pathMatched = true;
    } else if (pathTokens.includes(term) || (stem.length >= 3 && pathTokens.some(pt => stemTerm(pt) === stem))) {
      score += WEIGHT_PATH_SUBTOKEN * idf;
      pathMatched = true;
    }

    if (pathMatched) {
      reasons.add('path-term-match');
      matchedTerms.add(term);
    }

    // Content sub-token matching
    const count = Math.max(fileTokens.get(term) || 0, fileTokens.get(stem) || 0);
    if (count > 0) {
      reasons.add('content-term-match');
      matchedTerms.add(term);

      // Declaration statement match bonus
      const declRegex = new RegExp(`(?:class|interface|type|function|const|let|var|export)\\s+[\\w]*${term}[\\w]*`, 'i');
      if (declRegex.test(file.content)) {
        score += WEIGHT_DECLARATION * idf;
      }

      // Sublinear scaling for repeated body occurrences
      const bodyWeight = isDoc
        ? (pathMatched ? WEIGHT_DOC_PATH_MATCHED : WEIGHT_DOC_MULTIPLIER)
        : (isTest ? (pathMatched ? 0.50 : 0.10) : WEIGHT_CONTENT);

      score += bodyWeight * idf * Math.min(3.0, 1.0 + Math.log(count));
    }
  }

  // Multi-term query coverage bonus
  if (query.rawTerms.length > 0 && matchedTerms.size > 0) {
    const coverageRatio = matchedTerms.size / query.rawTerms.length;
    score *= (1.0 + COVERAGE_MULTIPLIER * Math.pow(coverageRatio, COVERAGE_EXPONENT));
  }

  // Domain priors for test files and tooling configurations
  if (isTest) {
    score *= WEIGHT_TEST_DISCOUNT;
  }
  if (isRootConfig) {
    score *= WEIGHT_TOOLING_CONFIG_DISCOUNT;
  }

  return { score, reasons, matchedTerms };
}

/**
 * Propagates scores across the local dependency graph from high-confidence lexical seeds.
 */
function expandGraph(
  candidates: Map<string, ScoredCandidate>,
  graph: LocalDependencyGraph,
  maxHops: number = MAX_GRAPH_HOPS
): void {
  const sortedLexical = [...candidates.values()]
    .filter(c => c.lexicalScore > 2.0)
    .sort((a, b) => b.lexicalScore - a.lexicalScore);

  const maxLexicalScore = sortedLexical.length > 0 ? sortedLexical[0].lexicalScore : 0;
  const topSeeds = sortedLexical
    .filter(c => c.lexicalScore >= Math.max(SEED_SCORE_THRESHOLD, maxLexicalScore * SEED_RELATIVE_FRACTION))
    .slice(0, MAX_SEEDS)
    .map(c => c.file.relativePath);

  for (const seedPath of topSeeds) {
    const seed = candidates.get(seedPath);
    if (!seed || seed.lexicalScore <= 0) continue;

    // 1-hop outgoing dependencies (files imported by seed)
    const directImports = graph.imports.get(seedPath) || new Set();
    const outDegree = Math.max(1, directImports.size);
    const normFactor = 1.0 / outDegree;

    for (const depPath of directImports) {
      const dep = candidates.get(depPath);
      if (dep && depPath !== seedPath) {
        const boost1 = seed.lexicalScore * DECAY_IMPORT_DEPENDENCY * normFactor;
        if (boost1 > dep.graphBoost) {
          dep.graphBoost = Math.max(dep.graphBoost, boost1);
        }
        dep.reasons.add('local-import-dependency');
        dep.supportingPaths.add(seedPath);

        // 2-hop outgoing dependencies
        if (maxHops >= 2) {
          const hop2Imports = graph.imports.get(depPath) || new Set();
          const hop2OutDeg = Math.max(1, hop2Imports.size);
          const hop2Norm = 1.0 / hop2OutDeg;
          for (const dep2Path of hop2Imports) {
            const dep2 = candidates.get(dep2Path);
            if (dep2 && dep2Path !== seedPath && dep2Path !== depPath) {
              const boost2 = boost1 * DECAY_SECOND_HOP * hop2Norm;
              if (boost2 > dep2.graphBoost) {
                dep2.graphBoost = Math.max(dep2.graphBoost, boost2);
              }
              dep2.reasons.add('local-import-dependency');
              dep2.supportingPaths.add(depPath);
            }
          }
        }
      }
    }

    // 1-hop incoming callers (files that import seed)
    const directImporters = graph.importedBy.get(seedPath) || new Set();
    const inDegree = Math.max(1, directImporters.size);
    const inNormFactor = 1.0 / Math.sqrt(inDegree);

    for (const impPath of directImporters) {
      const imp = candidates.get(impPath);
      if (imp && impPath !== seedPath) {
        const isTestImp = impPath.includes('.test.') || impPath.includes('.spec.') || impPath.includes('tests/');
        const impWeight = isTestImp ? DECAY_TEST_IMPORTER : 1.0;
        const boost1 = seed.lexicalScore * DECAY_IMPORTER_DEPENDENCY * inNormFactor * impWeight;
        if (boost1 > imp.graphBoost) {
          imp.graphBoost = Math.max(imp.graphBoost, boost1);
        }
        imp.reasons.add('local-importer-dependency');
        imp.supportingPaths.add(seedPath);

        // 2-hop incoming callers
        if (maxHops >= 2) {
          const hop2Importers = graph.importedBy.get(impPath) || new Set();
          const hop2InDeg = Math.max(1, hop2Importers.size);
          const hop2InNorm = 1.0 / Math.sqrt(hop2InDeg);
          for (const imp2Path of hop2Importers) {
            const imp2 = candidates.get(imp2Path);
            if (imp2 && imp2Path !== seedPath && imp2Path !== impPath) {
              const isTestImp2 = imp2Path.includes('.test.') || imp2Path.includes('.spec.') || imp2Path.includes('tests/');
              const impWeight2 = isTestImp2 ? DECAY_TEST_IMPORTER : 1.0;
              const boost2 = boost1 * DECAY_SECOND_HOP * hop2InNorm * impWeight2;
              if (boost2 > imp2.graphBoost) {
                imp2.graphBoost = Math.max(imp2.graphBoost, boost2);
              }
              imp2.reasons.add('local-importer-dependency');
              imp2.supportingPaths.add(impPath);
            }
          }
        }
      }
    }
  }

  for (const candidate of candidates.values()) {
    candidate.totalScore = candidate.lexicalScore + candidate.graphBoost;
  }
}

// ============================================================================
// Main Task-Aware Selection Pipeline
// ============================================================================

/**
 * Selects task-relevant context files deterministically using lexical relevance,
 * local dependency graph expansion, and token budget constraints.
 */
export function selectTaskFiles(
  files: ValidatedFile[],
  taskQuery: string,
  options: SelectorOptions = {}
): SelectionResult {
  const query = parseTaskQuery(taskQuery);
  const taskQueryHash = hashTaskDescription(taskQuery);

  // 1. Build local dependency graph across all validated candidates
  const graph = buildLocalDependencyGraph(files);

  // 2. Precompute file tokens and document frequency (DF) across repository candidates
  const fileTokenMaps = new Map<string, Map<string, number>>();
  for (const f of files) {
    fileTokenMaps.set(f.relativePath, extractFileTokens(f.content));
  }

  const df = new Map<string, number>();
  for (const t of query.rawTerms) {
    const stem = stemTerm(t);
    let count = 0;
    for (const f of files) {
      const fTokens = fileTokenMaps.get(f.relativePath)!;
      if (fTokens.has(t) || fTokens.has(stem)) {
        count++;
      }
    }
    df.set(t, Math.max(1, count));
  }

  // 3. Score all files lexically
  const candidateMap = new Map<string, ScoredCandidate>();
  for (const file of files) {
    const tokens = fileTokenMaps.get(file.relativePath)!;
    const { score, reasons, matchedTerms } = scoreLexicalFile(file, query, tokens, df, files.length);
    candidateMap.set(file.relativePath, {
      file,
      lexicalScore: score,
      graphBoost: 0,
      totalScore: score,
      reasons,
      matchedTerms,
      supportingPaths: new Set(),
    });
  }

  // 4. Expand graph from lexical seeds
  expandGraph(candidateMap, graph, MAX_GRAPH_HOPS);

  // 5. Filter candidates meeting selection threshold and relevance criteria
  const allScored = [...candidateMap.values()].sort((a, b) => b.totalScore - a.totalScore);
  const maxScore = allScored.length > 0 ? allScored[0].totalScore : 0;
  const cutoff = Math.max(SELECTION_MIN_SCORE, maxScore * SELECTION_CUTOFF_RATIO);

  const eligibleCandidates: ScoredCandidate[] = allScored.filter(c => {
    // 5.1 Must meet the cutoff threshold
    if (c.totalScore < cutoff) return false;

    // Determine if candidate has a valid local dependency-graph relationship
    const hasValidGraphRelation =
      (c.reasons.has('local-import-dependency') || c.reasons.has('local-importer-dependency')) &&
      c.supportingPaths.size > 0;

    // 5.2 Require either direct lexical term matches or a valid graph dependency relationship.
    // Unrelated files with zero matched terms and no graph connection are rejected.
    if (c.matchedTerms.size === 0 && !hasValidGraphRelation) {
      return false;
    }

    // 5.3 Non-code files (documentation, text) cannot be admitted solely via graph dependency;
    // they require a path match or strong lexical relevance.
    const ext = path.extname(c.file.relativePath).toLowerCase();
    const isCode = ['.ts', '.tsx', '.js', '.jsx', '.json'].includes(ext);
    if (!isCode) {
      if (c.matchedTerms.size === 0) return false;
      if (!c.reasons.has('path-term-match') && c.lexicalScore < 10.0) {
        return false;
      }
    }

    // 5.4 Test files with zero matched query terms are callers, not functional dependencies;
    // do not admit test files as pure graph dependencies without query relevance.
    const isTest = c.file.relativePath.includes('.test.') ||
      c.file.relativePath.includes('.spec.') ||
      c.file.relativePath.includes('tests/');
    if (isTest && c.matchedTerms.size === 0) {
      return false;
    }

    return true;
  });

  // Fail closed if no candidates meet the selection criteria
  if (eligibleCandidates.length === 0) {
    throw new Error('Task-aware selection found no relevant files for the specified task.');
  }

  // 6. Token budget enforcement using a deterministic greedy utility-density heuristic
  const format: OutputFormat = options.format || 'markdown';
  let chosenCandidates = eligibleCandidates;
  let budgetSatisfied = true;
  let selectedTokens = 0;

  if (options.maxOutputTokens !== undefined && options.maxOutputTokens > 0) {
    const maxBudget = options.maxOutputTokens;

    // Calculate estimated token cost safely for each eligible candidate
    const candidateDensities = eligibleCandidates.map(c => {
      const rawTokens = countTokens(c.file.content);
      const estTokens = (typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens > 0)
        ? rawTokens
        : 1;
      const density = c.totalScore / estTokens;
      return { candidate: c, estTokens, density };
    });

    // Sort by utility density (score / estimatedTokens) descending with explicit stable tie-breaks:
    // 1. Utility density descending
    // 2. Total score descending
    // 3. Estimated tokens ascending
    // 4. Relative path ascending (lexicographical)
    candidateDensities.sort((a, b) => {
      if (Math.abs(b.density - a.density) > 1e-9) {
        return b.density - a.density;
      }
      if (Math.abs(b.candidate.totalScore - a.candidate.totalScore) > 1e-9) {
        return b.candidate.totalScore - a.candidate.totalScore;
      }
      if (a.estTokens !== b.estTokens) {
        return a.estTokens - b.estTokens;
      }
      return a.candidate.file.relativePath.localeCompare(b.candidate.file.relativePath);
    });

    // Greedily admit candidates in utility-density order while trial output fits budget
    const subset: ScoredCandidate[] = [];

    for (const item of candidateDensities) {
      // Trial candidates in final path order to verify formatting token bounds
      const trialCandidates = [...subset, item.candidate].sort((a, b) =>
        a.file.relativePath.localeCompare(b.file.relativePath)
      );
      const trialFiles: FileInfo[] = trialCandidates.map(c => ({
        path: c.file.relativePath,
        content: c.file.content,
        bytes: c.file.bytes,
        tokens: countTokens(c.file.content),
        sha256: '',
      }));

      const trialOutput = generateOutput(trialFiles, format);
      const trialTokens = countTokens(trialOutput);

      if (trialTokens <= maxBudget) {
        subset.push(item.candidate);
      }
    }

    // Recalculate final serialized output after final ordering
    const finalOrdered = [...subset].sort((a, b) =>
      a.file.relativePath.localeCompare(b.file.relativePath)
    );

    if (finalOrdered.length === 0) {
      budgetSatisfied = false;
      chosenCandidates = [];
      selectedTokens = 0;
    } else {
      const finalFiles: FileInfo[] = finalOrdered.map(c => ({
        path: c.file.relativePath,
        content: c.file.content,
        bytes: c.file.bytes,
        tokens: countTokens(c.file.content),
        sha256: '',
      }));
      let finalTokens = countTokens(generateOutput(finalFiles, format));

      // Guard: if boundary formatting caused finalTokens to exceed maxBudget, prune lowest density
      if (finalTokens > maxBudget) {
        const densityOrder = [...finalOrdered].sort((a, b) => {
          const aTok = Math.max(1, countTokens(a.file.content));
          const bTok = Math.max(1, countTokens(b.file.content));
          const aD = a.totalScore / aTok;
          const bD = b.totalScore / bTok;
          if (Math.abs(aD - bD) > 1e-9) return aD - bD;
          return a.totalScore - b.totalScore;
        });

        while (densityOrder.length > 0 && finalTokens > maxBudget) {
          densityOrder.shift(); // remove lowest utility candidate
          const remaining = [...densityOrder].sort((a, b) =>
            a.file.relativePath.localeCompare(b.file.relativePath)
          );
          if (remaining.length > 0) {
            finalTokens = countTokens(generateOutput(remaining.map(c => ({
              path: c.file.relativePath,
              content: c.file.content,
              bytes: c.file.bytes,
              tokens: countTokens(c.file.content),
              sha256: '',
            })), format));
          } else {
            finalTokens = 0;
          }
        }
        chosenCandidates = [...densityOrder].sort((a, b) =>
          a.file.relativePath.localeCompare(b.file.relativePath)
        );
      } else {
        chosenCandidates = finalOrdered;
      }

      if (chosenCandidates.length === 0 || finalTokens > maxBudget) {
        budgetSatisfied = false;
        chosenCandidates = [];
        selectedTokens = 0;
      } else {
        selectedTokens = finalTokens;
        budgetSatisfied = true;
      }
    }
  } else {
    // When no budget is specified, select all eligible candidates sorted alphabetically
    chosenCandidates = [...eligibleCandidates].sort((a, b) =>
      a.file.relativePath.localeCompare(b.file.relativePath)
    );
    const trialFiles: FileInfo[] = chosenCandidates.map(c => ({
      path: c.file.relativePath,
      content: c.file.content,
      bytes: c.file.bytes,
      tokens: countTokens(c.file.content),
      sha256: '',
    }));
    selectedTokens = countTokens(generateOutput(trialFiles, format));
  }

  // 7. Deterministic final ordering by normalized relative path
  const finalCandidates = [...chosenCandidates].sort((a, b) =>
    a.file.relativePath.localeCompare(b.file.relativePath)
  );

  const selectedFiles = finalCandidates.map(c => c.file);

  // 9. Build auditable selection decisions for manifest
  const decisions: FileSelectionDecision[] = finalCandidates.map(c => {
    const sortedReasons = Array.from(c.reasons).sort() as SelectionReasonCode[];
    const decision: FileSelectionDecision = {
      path: c.file.relativePath,
      score: Math.round(c.totalScore * 100) / 100,
      reasons: sortedReasons,
    };
    if (c.matchedTerms.size > 0) {
      decision.matchedTerms = Array.from(c.matchedTerms).sort();
    }
    if (c.supportingPaths.size > 0) {
      decision.supportingPaths = Array.from(c.supportingPaths).sort();
    }
    return decision;
  });

  const metadata: ManifestSelectionMetadata = {
    selectionMode: 'task-aware',
    algorithmVersion: ALGORITHM_VERSION,
    taskQueryHash,
    candidateCount: files.length,
    selectedCount: selectedFiles.length,
    decisions,
    tokenBudget: options.maxOutputTokens !== undefined ? {
      maxOutputTokens: options.maxOutputTokens,
      selectedTokens,
      budgetSatisfied,
    } : undefined,
  };

  // 10. Format explanation text if requested
  let explanationText: string | undefined;
  if (options.explain) {
    const lines: string[] = [];
    lines.push('================================================================');
    lines.push('CodeWinnow Task-Aware Context Selection Explanation');
    lines.push('================================================================');
    lines.push(`Task Query Hash   : ${taskQueryHash}`);
    lines.push(`Candidates Scanned: ${files.length}`);
    lines.push(`Files Selected    : ${selectedFiles.length}`);
    if (options.maxOutputTokens !== undefined) {
      lines.push(`Token Budget      : ${selectedTokens.toLocaleString()} / ${options.maxOutputTokens.toLocaleString()} tokens (${budgetSatisfied ? 'SATISFIED' : 'EXCEEDED'})`);
    } else {
      lines.push(`Context Tokens    : ${selectedTokens.toLocaleString()} tokens`);
    }
    lines.push('');
    lines.push('Selected Files and Deterministic Reasons:');

    decisions.forEach((d, idx) => {
      lines.push(`  ${idx + 1}. ${d.path} (Score: ${d.score.toFixed(2)})`);
      lines.push(`     Reasons : ${d.reasons.join(', ')}`);
      if (d.matchedTerms && d.matchedTerms.length > 0) {
        lines.push(`     Terms   : ${d.matchedTerms.join(', ')}`);
      }
      if (d.supportingPaths && d.supportingPaths.length > 0) {
        lines.push(`     Graph   : via ${d.supportingPaths.join(', ')}`);
      }
    });
    lines.push('================================================================');
    explanationText = lines.join('\n');
  }

  return {
    selectedFiles,
    metadata,
    explanationText,
  };
}
