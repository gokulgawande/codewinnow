import * as crypto from 'crypto';
import * as path from 'path';
import {
  FileInfo,
  OutputFormat,
  ValidatedFile,
  SelectionReasonCode,
  FileSelectionDecision,
  ManifestSelectionMetadata,
  DependencyEdgeSummary,
  GraphEdgeKind,
  OmittedFileDecision,
  OmissionReasonCode,
  RelationshipKind,
} from './types.js';
import { countTokens } from './tokenizer.js';
import { formatSingleFile, generateOutput } from './processor.js';
import {
  LocalDependencyGraph,
  PythonImportRef,
  JavaSourceSpan,
  JavaPackageDecl,
  JavaImportRef,
  JavaTypeKind,
  JavaTypeDecl,
  JavaScanResult,
  JavaCompilationUnit,
  JavaSourceRootKind,
  JavaSourceRoot,
  JavaResolutionDiagnostic,
  JavaGraphResolutionResult,
  buildLocalDependencyGraph,
  discoverJavaSourceRoots,
  isJavaTestFile,
  makeEdgeKey,
  parseJavaCompilationUnit,
  parsePythonImports,
  resolveJavaGraphWithDiagnostics,
  stripJavaCommentsAndLiterals,
  stripPythonCommentsAndStrings,
} from './graph/index.js';

export type {
  SelectionReasonCode,
  FileSelectionDecision,
  ManifestSelectionMetadata,
  DependencyEdgeSummary,
  GraphEdgeKind,
  OmittedFileDecision,
  OmissionReasonCode,
  RelationshipKind,
  LocalDependencyGraph,
  PythonImportRef,
  JavaSourceSpan,
  JavaPackageDecl,
  JavaImportRef,
  JavaTypeKind,
  JavaTypeDecl,
  JavaScanResult,
  JavaCompilationUnit,
  JavaSourceRootKind,
  JavaSourceRoot,
  JavaResolutionDiagnostic,
  JavaGraphResolutionResult,
};
export {
  buildLocalDependencyGraph,
  discoverJavaSourceRoots,
  isJavaTestFile,
  parseJavaCompilationUnit,
  parsePythonImports,
  resolveJavaGraphWithDiagnostics,
  stripJavaCommentsAndLiterals,
  stripPythonCommentsAndStrings,
};

/**
 * Locale-independent code-unit path comparator for reproducible cross-platform ordering.
 */
export function comparePaths(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export type PackingStrategy = 'monotonic-prefix-fallback' | 'best-fit';

export type RankingStrategy =
  | 'qroot-density'
  | 'sqrt-density'
  | 'log-density'
  | 'role-tier-log'
  | 'score-only';

const VALID_PACKING_STRATEGIES = new Set<string>(['monotonic-prefix-fallback', 'best-fit']);
const VALID_RANKING_STRATEGIES = new Set<string>([
  'qroot-density',
  'sqrt-density',
  'log-density',
  'role-tier-log',
  'score-only',
]);

export interface SelectorOptions {
  maxOutputTokens?: number;
  format?: OutputFormat;
  explain?: boolean;
  /** API-only ablation hook: skips dependency graph expansion and direct-test graph coupling. */
  disableGraphExpansion?: boolean;
  /** Packing policy: Option B default ('monotonic-prefix-fallback') or API-only dev candidate ('best-fit'). */
  packingStrategy?: PackingStrategy;
  /** API-only ranking arm for reproducible evaluation (default: 'qroot-density'). */
  rankingStrategy?: RankingStrategy;
}

export interface SelectionResult {
  selectedFiles: ValidatedFile[];
  metadata: ManifestSelectionMetadata;
  explanationText?: string;
}

// ============================================================================
// Named Algorithmic Constants
// ============================================================================

export const ALGORITHM_VERSION = '1.5.0';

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

/** Score discount applied to relevant test files when task explicitly requests tests/regression coverage */
export const WEIGHT_TEST_DISCOUNT_WITH_INTENT = 0.65;

/** Bounded affinity multiplier for 1-hop seed-coupled regression tests when task explicitly requests tests */
export const WEIGHT_DIRECT_TEST_SEED_COUPLED = 0.85;

/** Content body weight for test files when task explicitly requests tests/regression coverage */
export const WEIGHT_TEST_CONTENT_WITH_INTENT = 0.75;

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

/** Dampening factor for incoming importer expansion to test files when task explicitly requests tests */
export const DECAY_TEST_IMPORTER_WITH_INTENT = 0.65;

/** Recognized source/config code extensions eligible for graph admission and code-level scoring */
export const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.py', '.java', '.sql',
]);

/** Recognized documentation extensions discounted during scoring and excluded from primary code seeds */
export const DOC_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.txt', '.rst', '.adoc', '.asciidoc',
]);

/** Meta-terms describing test intent that should not inflate unrelated test files on their own */
export const TEST_INTENT_META_TERMS = new Set([
  'test', 'tests', 'testing', 'regression', 'unit', 'integration', 'e2e', 'focused', 'suite', 'case', 'cases',
]);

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
  dependencyEdges: Map<string, DependencyEdgeSummary>;
  isDoc: boolean;
  isTest: boolean;
  isRootConfig: boolean;
  hasSubstantiveTestMatch: boolean;
  isDirectRegressionTest: boolean;
  relationshipKind: RelationshipKind;
}

/**
 * Checks whether a test file basename shares the core module stem with a production file.
 */
function sharesModuleStem(testPath: string, prodPath: string): boolean {
  const cleanStem = (filePath: string): string[] => {
    const base = path.posix.basename(filePath.replace(/\\/g, '/'));
    const noExt = base.replace(/\.(?:[a-z0-9]+)$/i, '');
    let stripped = noExt
      .replace(/\.(?:test|spec)$/i, '')
      .replace(/^test_/i, '')
      .replace(/_test$/i, '');
    if (base.toLowerCase().endsWith('.java') && isJavaTestFile(filePath)) {
      stripped = stripped
        .replace(/(?:IntegrationTests?|Tests?|TestCase|ITCase|IT)$/, '')
        .replace(/^Test(?=[A-Z])/, '');
    }
    return splitIdentifier(stripped).filter(
      tok => tok.length >= 3 && !TEST_INTENT_META_TERMS.has(tok) && !STOP_WORDS.has(tok)
    );
  };

  const prodTokens = cleanStem(prodPath);
  if (prodTokens.length === 0) return false;
  const testTokens = new Set(cleanStem(testPath));
  return prodTokens.every(tok => testTokens.has(tok));
}

function getEdgeKind(graph: LocalDependencyGraph, fromPath: string, toPath: string): GraphEdgeKind {
  const recorded = graph.edgeKinds?.get(makeEdgeKey(fromPath, toPath));
  if (recorded) return recorded;
  const ext = path.posix.extname(fromPath.replace(/\\/g, '/')).toLowerCase();
  if (ext === '.py') return 'py-import';
  if (ext === '.java') return 'java-import';
  if (ext === '.sql') return 'sql-lineage';
  return 'ts-relative';
}

function recordDependencyEdge(
  candidate: ScoredCandidate,
  peerPath: string,
  direction: 'imports' | 'imported-by',
  edgeKind: GraphEdgeKind,
  hop: 1 | 2
): void {
  const key = `${direction}\0${peerPath}`;
  const existing = candidate.dependencyEdges.get(key);
  if (!existing || hop < existing.hop) {
    candidate.dependencyEdges.set(key, { peerPath, direction, edgeKind, hop });
  }
}

/**
 * Determines whether a relative path represents a test or spec file.
 */
export function isTestFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase();
  const matchesGenericTestConvention =
    normalized.includes('.test.') ||
    normalized.includes('.spec.') ||
    /(?:^|\/)tests?\//.test(normalized) ||
    /(?:^|\/)__tests__\//.test(normalized);
  if (normalized.endsWith('.java')) {
    if (isJavaTestFile(relativePath)) {
      return true;
    }
    // Inside conventional src/<sourceSet>/java/ roots, trust isJavaTestFile for directory
    // classification so production packages/modules named `test` or `tests` under
    // src/main/java/ are not misclassified as tests.
    if (/(?:^|\/)src\/[^/]+\/java\//.test(normalized)) {
      return (
        normalized.includes('.test.') ||
        normalized.includes('.spec.') ||
        /(?:^|\/)__tests__\//.test(normalized)
      );
    }
    return matchesGenericTestConvention;
  }
  return (
    matchesGenericTestConvention ||
    /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|conftest\.py)$/.test(normalized)
  );
}

/**
 * Detects whether a task description explicitly requests adding, updating, or fixing
 * tests or regression coverage (as opposed to domain uses of words like "coverage" or "spec").
 */
export function detectTestIntent(taskDescription: string): boolean {
  const normalized = taskDescription.toLowerCase();
  const patterns = [
    /\b(?:unit|integration|e2e|end-to-end|regression)\s+(?:test|tests|testing|coverage|spec|specs)\b/,
    /\bfocused\s+(?:regression\s+coverage|test\s+coverage|tests?|specs?)\b/,
    /\b(?:add|write|create|update|fix|expand|improve|include)\b[^.!?\n]{0,40}\b(?:tests?|testing|regression\s+coverage|test\s+coverage)\b/,
    /\b(?:regression\s+coverage|test\s+coverage|test\s+suite|test\s+cases?)\b/,
  ];
  return patterns.some(re => re.test(normalized));
}

/**
 * Scores a single validated file lexically against the parsed query terms using sub-token indexing and TF-IDF weighting.
 */
function scoreLexicalFile(
  file: ValidatedFile,
  scoringTerms: string[],
  fileTokens: Map<string, number>,
  df: Map<string, number>,
  totalCandidateFiles: number,
  testIntent: boolean = false
): {
  score: number;
  reasons: Set<SelectionReasonCode>;
  matchedTerms: Set<string>;
  isDoc: boolean;
  isTest: boolean;
  isRootConfig: boolean;
  hasSubstantiveTestMatch: boolean;
} {
  let baseNonBodyScore = 0;
  let bodyStandardScore = 0;
  let bodyIntentScore = 0;
  const reasons = new Set<SelectionReasonCode>();
  const matchedTerms = new Set<string>();

  const isDoc = DOC_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase());
  const isTest = isTestFile(file.relativePath);
  const isRootConfig = file.relativePath.startsWith('vitest.') || file.relativePath.startsWith('jest.');

  const pathTokens = splitIdentifier(file.relativePath);
  const baseName = path.basename(file.relativePath);
  const baseTokens = splitIdentifier(baseName);

  let anyPathMatched = false;
  let matchedDeclaration = false;

  for (const term of scoringTerms) {
    const stem = stemTerm(term);
    const termDf = df.get(term) || 1;
    const idf = Math.log(1 + totalCandidateFiles / termDf);

    let pathMatched = false;

    // Exact or stemmed match in base name
    if (baseTokens.includes(term) || (stem.length >= 3 && baseTokens.some(bt => stemTerm(bt) === stem))) {
      baseNonBodyScore += WEIGHT_PATH_EXACT * idf;
      pathMatched = true;
    } else if (pathTokens.includes(term) || (stem.length >= 3 && pathTokens.some(pt => stemTerm(pt) === stem))) {
      baseNonBodyScore += WEIGHT_PATH_SUBTOKEN * idf;
      pathMatched = true;
    }

    if (pathMatched) {
      anyPathMatched = true;
      reasons.add('path-term-match');
      matchedTerms.add(term);
    }

    // Content sub-token matching
    const count = Math.max(fileTokens.get(term) || 0, fileTokens.get(stem) || 0);
    if (count > 0) {
      reasons.add('content-term-match');
      matchedTerms.add(term);

      // Declaration statement match bonus (scope Java-only enum|record keywords to .java files)
      const isJavaFile = file.relativePath.toLowerCase().endsWith('.java');
      const declKeywords = isJavaFile
        ? 'class|interface|enum|record|type|function|def|const|let|var|export'
        : 'class|interface|type|function|def|const|let|var|export';
      const declRegex = new RegExp(`(?:${declKeywords})\\s+[\\w]*${term}[\\w]*`, 'i');
      if (declRegex.test(file.content)) {
        baseNonBodyScore += WEIGHT_DECLARATION * idf;
        matchedDeclaration = true;
      }

      // Sublinear scaling for repeated body occurrences
      const tfScale = idf * Math.min(3.0, 1.0 + Math.log(count));
      if (isDoc) {
        bodyStandardScore += (pathMatched ? WEIGHT_DOC_PATH_MATCHED : WEIGHT_DOC_MULTIPLIER) * tfScale;
      } else if (isTest) {
        bodyStandardScore += (pathMatched ? 0.50 : 0.10) * tfScale;
        bodyIntentScore += WEIGHT_TEST_CONTENT_WITH_INTENT * tfScale;
      } else {
        bodyStandardScore += WEIGHT_CONTENT * tfScale;
      }
    }
  }

  const minMatchedForIntent = Math.min(2, scoringTerms.length);
  const hasSubstantiveTestMatch =
    isTest &&
    testIntent &&
    matchedTerms.size >= minMatchedForIntent &&
    (matchedTerms.size >= 2 || anyPathMatched || matchedDeclaration);

  let score = baseNonBodyScore + (hasSubstantiveTestMatch ? bodyIntentScore : bodyStandardScore);

  // Multi-term query coverage bonus
  if (scoringTerms.length > 0 && matchedTerms.size > 0) {
    const coverageRatio = matchedTerms.size / scoringTerms.length;
    score *= (1.0 + COVERAGE_MULTIPLIER * Math.pow(coverageRatio, COVERAGE_EXPONENT));
  }

  // Domain priors for test files and tooling configurations
  if (isTest) {
    if (hasSubstantiveTestMatch) {
      score *= WEIGHT_TEST_DISCOUNT_WITH_INTENT;
      reasons.add('test-intent-match');
    } else {
      score *= WEIGHT_TEST_DISCOUNT;
    }
  }
  if (isRootConfig) {
    score *= WEIGHT_TOOLING_CONFIG_DISCOUNT;
  }

  return {
    score,
    reasons,
    matchedTerms,
    isDoc,
    isTest,
    isRootConfig,
    hasSubstantiveTestMatch,
  };
}

/**
 * Propagates scores across the local dependency graph from high-confidence lexical seeds.
 * Returns the set of selected primary production seed paths.
 */
function expandGraph(
  candidates: Map<string, ScoredCandidate>,
  graph: LocalDependencyGraph,
  maxHops: number = MAX_GRAPH_HOPS,
  testIntent: boolean = false
): Set<string> {
  const sortedLexical = [...candidates.values()]
    .filter(c => c.lexicalScore > 2.0)
    .sort((a, b) => {
      if (Math.abs(b.lexicalScore - a.lexicalScore) > 1e-9) {
        return b.lexicalScore - a.lexicalScore;
      }
      return comparePaths(a.file.relativePath, b.file.relativePath);
    });

  // Prefer production code files as graph seeds so tests, docs (e.g. .md/.rst),
  // and root tooling configs cannot displace core implementation modules from MAX_SEEDS.
  const codeProdSeeds = sortedLexical.filter(c => {
    if (c.isTest || c.isDoc || c.isRootConfig) return false;
    const ext = path.extname(c.file.relativePath).toLowerCase();
    return CODE_EXTENSIONS.has(ext);
  });
  const prodSeeds =
    codeProdSeeds.length > 0
      ? codeProdSeeds
      : sortedLexical.filter(c => !isTestFile(c.file.relativePath));
  const seedPool = prodSeeds.length > 0 ? prodSeeds : sortedLexical;

function isPythonInitFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  return normalized === '__init__.py' || normalized.endsWith('/__init__.py');
}

function getNormalizedOutDegree(imports: Set<string> | undefined): number {
  if (!imports || imports.size === 0) return 1;
  let count = 0;
  for (const target of imports) {
    if (!isPythonInitFile(target)) {
      count++;
    }
  }
  return Math.max(1, count);
}

  const maxLexicalScore = seedPool.length > 0 ? seedPool[0].lexicalScore : 0;
  const topSeeds = seedPool
    .filter(c => c.lexicalScore >= Math.max(SEED_SCORE_THRESHOLD, maxLexicalScore * SEED_RELATIVE_FRACTION))
    .slice(0, MAX_SEEDS)
    .map(c => c.file.relativePath);
  const topSeedSet = new Set(topSeeds);

  for (const seedPath of topSeeds) {
    const seed = candidates.get(seedPath);
    if (!seed || seed.lexicalScore <= 0) continue;

    // 1-hop outgoing dependencies (files imported by seed), dampened by target in-degree
    // so shared dependency hubs (e.g. ports/types) do not overpower focused helpers.
    const directImports = graph.imports.get(seedPath) || new Set();
    const outDegree = getNormalizedOutDegree(directImports);
    const normFactor = 1.0 / outDegree;

    for (const depPath of directImports) {
      const dep = candidates.get(depPath);
      if (dep && depPath !== seedPath) {
        const depInDegree = Math.max(1, graph.importedBy.get(depPath)?.size || 1);
        const targetHubDampening = 1.0 / Math.sqrt(depInDegree);
        const boost1 = seed.lexicalScore * DECAY_IMPORT_DEPENDENCY * normFactor * targetHubDampening;
        if (boost1 > dep.graphBoost) {
          dep.graphBoost = Math.max(dep.graphBoost, boost1);
        }
        dep.reasons.add('local-import-dependency');
        dep.supportingPaths.add(seedPath);
        recordDependencyEdge(dep, seedPath, 'imported-by', getEdgeKind(graph, seedPath, depPath), 1);

        // 2-hop outgoing dependencies
        if (maxHops >= 2) {
          const hop2Imports = graph.imports.get(depPath) || new Set();
          const hop2OutDeg = getNormalizedOutDegree(hop2Imports);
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
              recordDependencyEdge(dep2, depPath, 'imported-by', getEdgeKind(graph, depPath, dep2Path), 2);
            }
          }
        }
      }
    }

    // 1-hop incoming callers (files that import seed), dampened by caller out-degree
    // so broad CLI/router hubs importing many modules do not accumulate disproportionate
    // incoming-caller credit over focused regression tests.
    const directImporters = graph.importedBy.get(seedPath) || new Set();
    const inDegree = Math.max(1, directImporters.size);
    const inNormFactor = 1.0 / Math.sqrt(inDegree);

    for (const impPath of directImporters) {
      const imp = candidates.get(impPath);
      if (imp && impPath !== seedPath) {
        const isTestImp = isTestFile(impPath);
        const impWeight = isTestImp ? (testIntent ? DECAY_TEST_IMPORTER_WITH_INTENT : DECAY_TEST_IMPORTER) : 1.0;
        const impOutDegree = getNormalizedOutDegree(graph.imports.get(impPath));
        const callerHubDampening = 1.0 / Math.sqrt(impOutDegree);
        const boost1 = seed.lexicalScore * DECAY_IMPORTER_DEPENDENCY * inNormFactor * impWeight * callerHubDampening;
        if (boost1 > imp.graphBoost) {
          imp.graphBoost = Math.max(imp.graphBoost, boost1);
        }
        imp.reasons.add('local-importer-dependency');
        imp.supportingPaths.add(seedPath);
        recordDependencyEdge(imp, seedPath, 'imports', getEdgeKind(graph, impPath, seedPath), 1);

        // 2-hop incoming callers
        if (maxHops >= 2) {
          const hop2Importers = graph.importedBy.get(impPath) || new Set();
          const hop2InDeg = Math.max(1, hop2Importers.size);
          const hop2InNorm = 1.0 / Math.sqrt(hop2InDeg);
          for (const imp2Path of hop2Importers) {
            const imp2 = candidates.get(imp2Path);
            if (imp2 && imp2Path !== seedPath && imp2Path !== impPath) {
              const isTestImp2 = isTestFile(imp2Path);
              const impWeight2 = isTestImp2 ? (testIntent ? DECAY_TEST_IMPORTER_WITH_INTENT : DECAY_TEST_IMPORTER) : 1.0;
              const imp2OutDegree = getNormalizedOutDegree(graph.imports.get(imp2Path));
              const callerHubDampening2 = 1.0 / Math.sqrt(imp2OutDegree);
              const boost2 = boost1 * DECAY_SECOND_HOP * hop2InNorm * impWeight2 * callerHubDampening2;
              if (boost2 > imp2.graphBoost) {
                imp2.graphBoost = Math.max(imp2.graphBoost, boost2);
              }
              imp2.reasons.add('local-importer-dependency');
              imp2.supportingPaths.add(impPath);
              recordDependencyEdge(imp2, impPath, 'imports', getEdgeKind(graph, imp2Path, impPath), 2);
            }
          }
        }
      }
    }
  }

  for (const candidate of candidates.values()) {
    candidate.totalScore = candidate.lexicalScore + candidate.graphBoost;
  }

  return topSeedSet;
}

function classifyRelationshipKind(candidate: ScoredCandidate, topSeeds: Set<string>): RelationshipKind {
  if (candidate.isDoc) {
    return 'documentation';
  }
  if (candidate.isDirectRegressionTest) {
    return 'direct-regression-test';
  }
  if (candidate.isTest) {
    return 'incidental-test';
  }
  if (topSeeds.has(candidate.file.relativePath)) {
    return 'primary-implementation';
  }
  if (candidate.reasons.has('local-import-dependency')) {
    return 'direct-dependency';
  }
  if (candidate.reasons.has('local-importer-dependency')) {
    return 'direct-caller';
  }
  if (candidate.matchedTerms.size === 0) {
    return 'unmatched';
  }
  return 'incidental-lexical';
}

function sortDependencyEdges(candidate: ScoredCandidate): DependencyEdgeSummary[] {
  return Array.from(candidate.dependencyEdges.values()).sort((a, b) => {
    if (a.hop !== b.hop) return a.hop - b.hop;
    if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;
    return comparePaths(a.peerPath, b.peerPath);
  });
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundDensity(value: number): number {
  return Math.round(value * 10000) / 10000;
}

// ============================================================================
// Main Task-Aware Selection Pipeline
// ============================================================================

/**
 * Selects task-relevant context files deterministically using lexical relevance,
 * local dependency graph expansion, strict prefix-monotonic packing, and full
 * candidate-level observability.
 */
export function selectTaskFiles(
  files: ValidatedFile[],
  taskQuery: string,
  options: SelectorOptions = {}
): SelectionResult {
  if (options.maxOutputTokens !== undefined) {
    if (!Number.isInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0) {
      throw new Error('Invalid maxOutputTokens: must be a positive integer.');
    }
  }
  const packingStrategy: PackingStrategy = options.packingStrategy ?? 'monotonic-prefix-fallback';
  if (!VALID_PACKING_STRATEGIES.has(packingStrategy)) {
    throw new Error(
      `Invalid packingStrategy "${String(options.packingStrategy)}": must be one of ${Array.from(VALID_PACKING_STRATEGIES).join(', ')}.`
    );
  }
  const rankingStrategy: RankingStrategy = options.rankingStrategy ?? 'qroot-density';
  if (!VALID_RANKING_STRATEGIES.has(rankingStrategy)) {
    throw new Error(
      `Invalid rankingStrategy "${String(options.rankingStrategy)}": must be one of ${Array.from(VALID_RANKING_STRATEGIES).join(', ')}.`
    );
  }

  const query = parseTaskQuery(taskQuery);
  const taskQueryHash = hashTaskDescription(taskQuery);
  const testIntent = detectTestIntent(taskQuery);
  const format: OutputFormat = options.format || 'markdown';

  // When explicit test intent is detected, filter test-meta terms so generic words
  // ("test", "regression", "focused") do not inflate unrelated test files.
  const filteredTerms = testIntent
    ? query.rawTerms.filter(t => !TEST_INTENT_META_TERMS.has(t) && !TEST_INTENT_META_TERMS.has(stemTerm(t)))
    : query.rawTerms;
  const scoringTerms = filteredTerms.length > 0 ? filteredTerms : query.rawTerms;

  const graphEnabled = !options.disableGraphExpansion;

  // 1. Build local dependency graph across all validated candidates (skipped when graph ablation disables it)
  const graph: LocalDependencyGraph = graphEnabled
    ? buildLocalDependencyGraph(files)
    : { imports: new Map(), importedBy: new Map(), edgeKinds: new Map() };

  // 2. Precompute file tokens and document frequency (DF) across repository candidates
  const fileTokenMaps = new Map<string, Map<string, number>>();
  const rawFileTokenCounts = new Map<string, number>();
  for (const f of files) {
    fileTokenMaps.set(f.relativePath, extractFileTokens(f.content));
    const tok = countTokens(f.content);
    rawFileTokenCounts.set(f.relativePath, typeof tok === 'number' && Number.isFinite(tok) && tok >= 0 ? tok : 0);
  }

  const df = new Map<string, number>();
  for (const t of scoringTerms) {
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
    const lex = scoreLexicalFile(file, scoringTerms, tokens, df, files.length, testIntent);
    candidateMap.set(file.relativePath, {
      file,
      lexicalScore: lex.score,
      graphBoost: 0,
      totalScore: lex.score,
      reasons: lex.reasons,
      matchedTerms: lex.matchedTerms,
      supportingPaths: new Set(),
      dependencyEdges: new Map(),
      isDoc: lex.isDoc,
      isTest: lex.isTest,
      isRootConfig: lex.isRootConfig,
      hasSubstantiveTestMatch: lex.hasSubstantiveTestMatch,
      isDirectRegressionTest: false,
      relationshipKind: 'unmatched',
    });
  }

  // 4. Expand graph from lexical seeds
  const topSeeds = graphEnabled
    ? expandGraph(candidateMap, graph, MAX_GRAPH_HOPS, testIntent)
    : new Set<string>();

  // 4.5 Bounded direct implementation-to-test affinity (Decision 2)
  if (graphEnabled) {
    for (const candidate of candidateMap.values()) {
      if (!candidate.isTest || candidate.isRootConfig) continue;
      const outgoing = graph.imports.get(candidate.file.relativePath);
      if (!outgoing) continue;
      const linkedSeeds = [...outgoing].filter(target => topSeeds.has(target));
      if (linkedSeeds.length === 0) continue;

      const stemLinked = candidate.matchedTerms.size >= 1
        && linkedSeeds.some(seedPath => sharesModuleStem(candidate.file.relativePath, seedPath));

      if (candidate.hasSubstantiveTestMatch || stemLinked) {
        candidate.isDirectRegressionTest = true;
        if (testIntent) {
          if (candidate.hasSubstantiveTestMatch) {
            candidate.lexicalScore *= WEIGHT_DIRECT_TEST_SEED_COUPLED / WEIGHT_TEST_DISCOUNT_WITH_INTENT;
          } else {
            candidate.lexicalScore *= WEIGHT_TEST_DISCOUNT_WITH_INTENT / WEIGHT_TEST_DISCOUNT;
            candidate.reasons.add('test-intent-match');
          }
          candidate.totalScore = candidate.lexicalScore + candidate.graphBoost;
        }
      }
    }
  }

  for (const candidate of candidateMap.values()) {
    candidate.relationshipKind = classifyRelationshipKind(candidate, topSeeds);
  }

  // 5. Stage A — Eligibility filtering with explicit per-candidate omission accounting
  const allScored = [...candidateMap.values()].sort((a, b) => {
    if (Math.abs(b.totalScore - a.totalScore) > 1e-9) {
      return b.totalScore - a.totalScore;
    }
    return comparePaths(a.file.relativePath, b.file.relativePath);
  });
  const nonTestScored = allScored.filter(c => !c.isTest);
  const referenceMaxScore = nonTestScored.length > 0
    ? nonTestScored[0].totalScore
    : (allScored.length > 0 ? allScored[0].totalScore : 0);
  const cutoff = Math.max(SELECTION_MIN_SCORE, referenceMaxScore * SELECTION_CUTOFF_RATIO);

  const eligibleCandidates: ScoredCandidate[] = [];
  const eligibilityOmissions: OmittedFileDecision[] = [];

  for (const c of allScored) {
    const hasValidGraphRelation =
      (c.reasons.has('local-import-dependency') || c.reasons.has('local-importer-dependency')) &&
      c.supportingPaths.size > 0;
    const ext = path.extname(c.file.relativePath).toLowerCase();
    const isCode = CODE_EXTENSIONS.has(ext);
    const isDbtSourceYaml =
      (ext === '.yml' || ext === '.yaml') &&
      Array.from(c.dependencyEdges.values()).some(
        edge => edge.direction === 'imported-by' && edge.edgeKind === 'dbt-ref'
      );

    let omissionReason: OmissionReasonCode | null = null;
    if (c.matchedTerms.size === 0 && !hasValidGraphRelation) {
      omissionReason = 'no-query-or-graph-match';
    } else if (c.isTest && c.matchedTerms.size === 0) {
      omissionReason = 'test-without-query-match';
    } else if (
      !isCode &&
      !isDbtSourceYaml &&
      (c.matchedTerms.size === 0 || (!c.reasons.has('path-term-match') && c.lexicalScore < 10.0))
    ) {
      omissionReason = 'non-code-insufficient-lexical';
    } else if (c.totalScore < cutoff) {
      omissionReason = 'below-score-cutoff';
    }

    if (omissionReason !== null) {
      const edges = sortDependencyEdges(c);
      const omission: OmittedFileDecision = {
        path: c.file.relativePath,
        stage: 'eligibility',
        rank: null,
        score: roundScore(c.totalScore),
        lexicalScore: roundScore(c.lexicalScore),
        graphBoost: roundScore(c.graphBoost),
        relationshipKind: c.relationshipKind,
        reasons: Array.from(c.reasons).sort() as SelectionReasonCode[],
        estimatedFileTokens: rawFileTokenCounts.get(c.file.relativePath) ?? 0,
        utilityDensity: null,
        availableBudgetAtEvaluation: null,
        marginalPacketTokens: null,
        fitted: null,
        omissionReason,
      };
      if (edges.length > 0) omission.dependencyEdges = edges;
      if (c.matchedTerms.size > 0) omission.matchedTerms = Array.from(c.matchedTerms).sort(comparePaths);
      if (c.supportingPaths.size > 0) omission.supportingPaths = Array.from(c.supportingPaths).sort(comparePaths);
      eligibilityOmissions.push(omission);
    } else {
      eligibleCandidates.push(c);
    }
  }

  // Fail closed if no candidates meet the selection criteria
  if (eligibleCandidates.length === 0) {
    throw new Error('Task-aware selection found no relevant files for the specified task.');
  }

  // 6. Stage B — Budget-independent rank order π and strict prefix-monotonic packing (Decision 3)
  interface RankedCandidate {
    candidate: ScoredCandidate;
    rank: number;
    estFileTokens: number;
    framedTokens: number;
    density: number;
  }

  const rankedEligible: RankedCandidate[] = eligibleCandidates.map(c => {
    const estFileTokens = rawFileTokenCounts.get(c.file.relativePath) ?? 0;
    const singleFramed = formatSingleFile(
      {
        path: c.file.relativePath,
        content: c.file.content,
        bytes: c.file.bytes,
        tokens: estFileTokens,
        sha256: '',
      },
      format,
      0
    );
    const rawFramed = countTokens(singleFramed);
    const framedTokens = (typeof rawFramed === 'number' && Number.isFinite(rawFramed) && rawFramed > 0)
      ? rawFramed
      : 1;
    let density: number;
    switch (rankingStrategy) {
      case 'sqrt-density':
        density = c.totalScore / Math.sqrt(framedTokens);
        break;
      case 'log-density':
      case 'role-tier-log':
        density = c.totalScore / Math.log2(framedTokens + 2);
        break;
      case 'score-only':
        density = c.totalScore;
        break;
      case 'qroot-density':
      default:
        density = c.totalScore / Math.pow(framedTokens, 0.25);
        break;
    }
    return {
      candidate: c,
      rank: 0,
      estFileTokens,
      framedTokens,
      density,
    };
  });

  const ROLE_RANK_TIER: Record<RelationshipKind, number> = {
    'primary-implementation': 3,
    'direct-dependency': 2,
    'direct-caller': 2,
    'direct-regression-test': 2,
    'incidental-lexical': 1,
    'incidental-test': 0,
    documentation: 0,
    unmatched: 0,
  };

  // Sort eligible candidates into budget-independent total order π:
  // 0. Optional role tier descending (only for 'role-tier-log' evaluation arm)
  // 1. Utility density descending (default: score / framedTokens^0.25)
  // 2. Total score descending
  // 3. Framed tokens ascending
  // 4. Relative path ascending (locale-independent code-unit order)
  rankedEligible.sort((a, b) => {
    if (rankingStrategy === 'role-tier-log') {
      const ta = ROLE_RANK_TIER[a.candidate.relationshipKind] ?? 0;
      const tb = ROLE_RANK_TIER[b.candidate.relationshipKind] ?? 0;
      if (ta !== tb) return tb - ta;
    }
    if (Math.abs(b.density - a.density) > 1e-9) {
      return b.density - a.density;
    }
    if (Math.abs(b.candidate.totalScore - a.candidate.totalScore) > 1e-9) {
      return b.candidate.totalScore - a.candidate.totalScore;
    }
    if (a.framedTokens !== b.framedTokens) {
      return a.framedTokens - b.framedTokens;
    }
    return comparePaths(a.candidate.file.relativePath, b.candidate.file.relativePath);
  });

  rankedEligible.forEach((item, idx) => {
    item.rank = idx + 1;
  });

  const computePacketTokens = (items: RankedCandidate[]): number => {
    if (items.length === 0) return 0;
    const ordered = [...items].sort((a, b) =>
      comparePaths(a.candidate.file.relativePath, b.candidate.file.relativePath)
    );
    const trialFiles: FileInfo[] = ordered.map(it => ({
      path: it.candidate.file.relativePath,
      content: it.candidate.file.content,
      bytes: it.candidate.file.bytes,
      tokens: it.estFileTokens,
      sha256: '',
    }));
    return countTokens(generateOutput(trialFiles, format));
  };

  interface AdmittedTelemetry {
    item: RankedCandidate;
    availableBudgetAtEvaluation: number | null;
    marginalPacketTokens: number | null;
    fitted: boolean;
  }

  const admittedTelemetry: AdmittedTelemetry[] = [];
  const packingOmissions: OmittedFileDecision[] = [];
  let budgetSatisfied = true;
  let selectedTokens = 0;
  let prefixHaltedAt: string | null = null;
  let emptyPrefixFallbackActive = false;

  if (options.maxOutputTokens !== undefined) {
    const maxBudget = options.maxOutputTokens;
    const admittedItems: RankedCandidate[] = [];
    let currentTokens = 0;

    const pushPackingOmission = (
      item: RankedCandidate,
      availableBudget: number,
      marginalTokens: number,
      fitted: boolean,
      omissionReason: OmissionReasonCode,
      blockedByPath?: string
    ): void => {
      const edges = sortDependencyEdges(item.candidate);
      const omission: OmittedFileDecision = {
        path: item.candidate.file.relativePath,
        stage: 'packing',
        rank: item.rank,
        score: roundScore(item.candidate.totalScore),
        lexicalScore: roundScore(item.candidate.lexicalScore),
        graphBoost: roundScore(item.candidate.graphBoost),
        relationshipKind: item.candidate.relationshipKind,
        reasons: Array.from(item.candidate.reasons).sort() as SelectionReasonCode[],
        estimatedFileTokens: item.estFileTokens,
        utilityDensity: roundDensity(item.density),
        availableBudgetAtEvaluation: availableBudget,
        marginalPacketTokens: marginalTokens,
        fitted,
        omissionReason,
      };
      if (blockedByPath) omission.blockedByPath = blockedByPath;
      if (edges.length > 0) omission.dependencyEdges = edges;
      if (item.candidate.matchedTerms.size > 0) {
        omission.matchedTerms = Array.from(item.candidate.matchedTerms).sort(comparePaths);
      }
      if (item.candidate.supportingPaths.size > 0) {
        omission.supportingPaths = Array.from(item.candidate.supportingPaths).sort(comparePaths);
      }
      packingOmissions.push(omission);
    };

    for (const item of rankedEligible) {
      const availableBudget = Math.max(0, maxBudget - currentTokens);
      const trialTokens = computePacketTokens([...admittedItems, item]);
      const marginalTokens = trialTokens - currentTokens;

      if (packingStrategy === 'best-fit') {
        if (trialTokens <= maxBudget) {
          admittedItems.push(item);
          admittedTelemetry.push({
            item,
            availableBudgetAtEvaluation: availableBudget,
            marginalPacketTokens: marginalTokens,
            fitted: true,
          });
          currentTokens = trialTokens;
        } else {
          pushPackingOmission(item, availableBudget, marginalTokens, false, 'exceeded-remaining-budget');
        }
        continue;
      }

      // Option B default ('monotonic-prefix-fallback'):
      // Keep strict prefix-monotonicity whenever >=1 item fits; only skip past an
      // oversized leading prefix when strict packing would return 0 files.
      if (prefixHaltedAt === null) {
        if (trialTokens <= maxBudget) {
          admittedItems.push(item);
          admittedTelemetry.push({
            item,
            availableBudgetAtEvaluation: availableBudget,
            marginalPacketTokens: marginalTokens,
            fitted: true,
          });
          currentTokens = trialTokens;
        } else {
          prefixHaltedAt = item.candidate.file.relativePath;
          if (admittedItems.length === 0) {
            emptyPrefixFallbackActive = true;
          }
          pushPackingOmission(item, availableBudget, marginalTokens, false, 'exceeded-remaining-budget');
        }
      } else if (emptyPrefixFallbackActive) {
        if (trialTokens <= maxBudget) {
          admittedItems.push(item);
          admittedTelemetry.push({
            item,
            availableBudgetAtEvaluation: availableBudget,
            marginalPacketTokens: marginalTokens,
            fitted: true,
          });
          currentTokens = trialTokens;
        } else {
          pushPackingOmission(item, availableBudget, marginalTokens, false, 'exceeded-remaining-budget');
        }
      } else {
        // Strict prefix-monotonicity: do not admit past the halted item; evaluate hypothetical fit for observability
        const wouldFit = trialTokens <= maxBudget;
        pushPackingOmission(
          item,
          availableBudget,
          marginalTokens,
          wouldFit,
          wouldFit ? 'blocked-by-monotonic-prefix' : 'exceeded-remaining-budget',
          wouldFit ? prefixHaltedAt : undefined
        );
      }
    }

    if (admittedItems.length === 0 || currentTokens > maxBudget) {
      budgetSatisfied = false;
      selectedTokens = 0;
    } else {
      budgetSatisfied = true;
      selectedTokens = currentTokens;
    }
  } else {
    for (const item of rankedEligible) {
      admittedTelemetry.push({
        item,
        availableBudgetAtEvaluation: null,
        marginalPacketTokens: null,
        fitted: true,
      });
    }
    selectedTokens = computePacketTokens(rankedEligible);
  }

  // 7. Deterministic final ordering by normalized relative path
  const finalAdmitted = [...admittedTelemetry].sort((a, b) =>
    comparePaths(a.item.candidate.file.relativePath, b.item.candidate.file.relativePath)
  );
  const selectedFiles = finalAdmitted.map(entry => entry.item.candidate.file);

  // 8. Build auditable selection decisions and omissions for manifest
  const decisions: FileSelectionDecision[] = finalAdmitted.map(entry => {
    const c = entry.item.candidate;
    const sortedReasons = Array.from(c.reasons).sort() as SelectionReasonCode[];
    const edges = sortDependencyEdges(c);
    const decision: FileSelectionDecision = {
      path: c.file.relativePath,
      rank: entry.item.rank,
      score: roundScore(c.totalScore),
      lexicalScore: roundScore(c.lexicalScore),
      graphBoost: roundScore(c.graphBoost),
      relationshipKind: c.relationshipKind,
      reasons: sortedReasons,
      estimatedFileTokens: entry.item.estFileTokens,
      utilityDensity: roundDensity(entry.item.density),
      availableBudgetAtEvaluation: entry.availableBudgetAtEvaluation,
      marginalPacketTokens: entry.marginalPacketTokens,
      fitted: entry.fitted,
    };
    if (edges.length > 0) {
      decision.dependencyEdges = edges;
    }
    if (c.matchedTerms.size > 0) {
      decision.matchedTerms = Array.from(c.matchedTerms).sort(comparePaths);
    }
    if (c.supportingPaths.size > 0) {
      decision.supportingPaths = Array.from(c.supportingPaths).sort(comparePaths);
    }
    return decision;
  });

  const omissions: OmittedFileDecision[] = [...packingOmissions, ...eligibilityOmissions].sort((a, b) => {
    if (a.stage !== b.stage) return a.stage === 'packing' ? -1 : 1;
    const aRank = a.rank ?? Number.POSITIVE_INFINITY;
    const bRank = b.rank ?? Number.POSITIVE_INFINITY;
    if (aRank !== bRank) return aRank - bRank;
    return comparePaths(a.path, b.path);
  });

  if (files.length !== selectedFiles.length + omissions.length) {
    throw new Error(
      `Selection accounting invariant violated: ${files.length} candidates != ${selectedFiles.length} selected + ${omissions.length} omitted`
    );
  }

  const metadata: ManifestSelectionMetadata = {
    selectionMode: 'task-aware',
    algorithmVersion: ALGORITHM_VERSION,
    taskQueryHash,
    candidateCount: files.length,
    selectedCount: selectedFiles.length,
    omittedCount: omissions.length,
    prefixHaltedAt,
    decisions,
    omissions,
    tokenBudget: options.maxOutputTokens !== undefined ? {
      maxOutputTokens: options.maxOutputTokens,
      selectedTokens,
      budgetSatisfied,
    } : undefined,
  };

  // 9. Format explanation text if requested
  let explanationText: string | undefined;
  if (options.explain) {
    const lines: string[] = [];
    lines.push('================================================================');
    lines.push('CodeWinnow Task-Aware Context Selection Explanation');
    lines.push('================================================================');
    lines.push(`Task Query Hash   : ${taskQueryHash}`);
    lines.push(`Candidates Scanned: ${files.length}`);
    lines.push(`Files Selected    : ${selectedFiles.length}`);
    lines.push(`Candidates Omitted: ${omissions.length}`);
    if (options.maxOutputTokens !== undefined) {
      lines.push(`Token Budget      : ${selectedTokens.toLocaleString()} / ${options.maxOutputTokens.toLocaleString()} tokens (${budgetSatisfied ? 'SATISFIED' : 'EXCEEDED'})`);
      if (prefixHaltedAt) {
        const modeNote = emptyPrefixFallbackActive
          ? 'empty-prefix fallback active — skipped oversized leading item(s)'
          : 'monotonic prefix stop';
        lines.push(`Prefix Halted At  : ${prefixHaltedAt} (${modeNote})`);
      }
    } else {
      lines.push(`Context Tokens    : ${selectedTokens.toLocaleString()} tokens`);
    }
    lines.push('');
    lines.push('Selected Files and Deterministic Reasons:');

    decisions.forEach((d, idx) => {
      lines.push(`  ${idx + 1}. ${d.path} (Rank: #${d.rank ?? '-'}, Role: ${d.relationshipKind ?? 'unknown'}, Score: ${d.score.toFixed(2)}, Density: ${(d.utilityDensity ?? 0).toFixed(2)}, Tokens: ${d.estimatedFileTokens ?? 0})`);
      lines.push(`     Reasons : ${d.reasons.join(', ')}`);
      if (d.matchedTerms && d.matchedTerms.length > 0) {
        lines.push(`     Terms   : ${d.matchedTerms.join(', ')}`);
      }
      if (d.supportingPaths && d.supportingPaths.length > 0) {
        lines.push(`     Graph   : via ${d.supportingPaths.join(', ')}`);
      }
    });

    if (omissions.length > 0) {
      const countsByReason: Record<string, number> = {};
      for (const o of omissions) {
        countsByReason[o.omissionReason] = (countsByReason[o.omissionReason] || 0) + 1;
      }
      lines.push('');
      lines.push('Omitted Candidates Summary:');
      for (const reason of Object.keys(countsByReason).sort()) {
        lines.push(`  - ${reason}: ${countsByReason[reason]}`);
      }
      const priorityRoles = new Set<RelationshipKind>([
        'primary-implementation',
        'direct-dependency',
        'direct-regression-test',
      ]);
      const priorityOmissions = omissions.filter(
        o => o.stage === 'packing' || priorityRoles.has(o.relationshipKind)
      );
      const displayOmissions = priorityOmissions.length > 0 ? priorityOmissions.slice(0, 10) : omissions.slice(0, 5);
      lines.push('');
      lines.push('Notable Omitted Candidates:');
      displayOmissions.forEach((o, idx) => {
        const rankLabel = o.rank !== null ? `#${o.rank}` : 'eligibility';
        const budgetNote = o.marginalPacketTokens !== null && o.availableBudgetAtEvaluation !== null
          ? `, Marginal: ${o.marginalPacketTokens} / Avail: ${o.availableBudgetAtEvaluation}`
          : '';
        const blockNote = o.blockedByPath ? ` (blocked by ${o.blockedByPath})` : '';
        lines.push(`  ${idx + 1}. ${o.path} (Rank: ${rankLabel}, Role: ${o.relationshipKind}, Reason: ${o.omissionReason}${blockNote}, Score: ${o.score.toFixed(2)}, Tokens: ${o.estimatedFileTokens}${budgetNote})`);
      });
    }
    lines.push('================================================================');
    explanationText = lines.join('\n');
  }

  return {
    selectedFiles,
    metadata,
    explanationText,
  };
}
