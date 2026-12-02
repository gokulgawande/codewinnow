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

export const ALGORITHM_VERSION = '1.1.0';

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
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.py',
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

export interface PythonImportRef {
  level: number;
  module: string | null;
  importedNames: string[];
}

/**
 * Strips Python comments (# ...) and string literals (', ", ''', """, and PEP 701 f-strings)
 * while preserving newline characters so import-like text in comments or strings
 * never produces false dependency edges and nested f-string expressions never leak
 * unbalanced parentheses or quotes into the import parser.
 */
export function stripPythonCommentsAndStrings(source: string): string {
  const MAX_FSTRING_DEPTH = 32;
  const VALID_PREFIXES = new Set(['r', 'u', 'b', 'f', 'fr', 'rf', 'br', 'rb']);
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  interface StringStartMatch {
    prefixLen: number;
    quote: string;
    isTriple: boolean;
    isFString: boolean;
  }

  function matchStringStart(idx: number): StringStartMatch | null {
    for (const prefixLen of [2, 1, 0]) {
      if (idx + prefixLen >= len) continue;
      if (prefixLen > 0) {
        if (idx > 0 && /[A-Za-z0-9_]/.test(source[idx - 1])) {
          continue;
        }
        const prefix = source.slice(idx, idx + prefixLen).toLowerCase();
        if (!VALID_PREFIXES.has(prefix)) continue;
      }
      const qIdx = idx + prefixLen;
      const ch = source[qIdx];
      if (ch !== '"' && ch !== "'") continue;
      const isTriple = source[qIdx + 1] === ch && source[qIdx + 2] === ch;
      const isFString = prefixLen > 0 && /[fF]/.test(source.slice(idx, qIdx));
      return { prefixLen, quote: ch, isTriple, isFString };
    }
    return null;
  }

  function consumePlainString(quoteChar: string, isTriple: boolean): void {
    i += isTriple ? 3 : 1;
    while (i < len) {
      if (!isTriple && source[i] === '\n') {
        return;
      }
      if (source[i] === '\\') {
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          out.push('\n');
          i += 3;
        } else if (source[i + 1] === '\n') {
          out.push('\n');
          i += 2;
        } else if (i + 1 < len) {
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (isTriple) {
        if (source[i] === quoteChar && source[i + 1] === quoteChar && source[i + 2] === quoteChar) {
          i += 3;
          return;
        }
        if (source[i] === '\n') {
          out.push('\n');
        }
        i++;
      } else {
        if (source[i] === quoteChar) {
          i += 1;
          return;
        }
        i++;
      }
    }
  }

  function consumeFStringExpr(
    outerIsTriple: boolean,
    depth: number,
    onNewline?: (idx: number, outLen: number) => void
  ): boolean {
    let braceDepth = 1;
    let parenDepth = 0;
    let bracketDepth = 0;
    let inFormatSpec = false;

    while (i < len && braceDepth > 0) {
      if (source[i] === '\n') {
        onNewline?.(i, out.length);
        out.push('\n');
        i++;
        continue;
      }
      if (inFormatSpec) {
        if (source[i] === '{') {
          i++;
          if (depth < MAX_FSTRING_DEPTH) {
            if (!consumeFStringExpr(outerIsTriple, depth + 1, onNewline)) {
              return false;
            }
          }
          continue;
        }
        if (source[i] === '}') {
          braceDepth--;
          i++;
          continue;
        }
        i++;
        continue;
      }

      if (source[i] === '#') {
        while (i < len && source[i] !== '\n') {
          i++;
        }
        continue;
      }

      const nested = matchStringStart(i);
      if (nested) {
        i += nested.prefixLen;
        if (nested.isFString && depth < MAX_FSTRING_DEPTH) {
          consumeFString(nested.quote, nested.isTriple, depth + 1);
        } else {
          consumePlainString(nested.quote, nested.isTriple);
        }
        continue;
      }

      const ch = source[i];
      if (ch === '(') {
        parenDepth++;
        i++;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        i++;
      } else if (ch === '[') {
        bracketDepth++;
        i++;
      } else if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        i++;
      } else if (ch === '{') {
        braceDepth++;
        i++;
      } else if (ch === '}') {
        braceDepth--;
        i++;
      } else if (ch === ':' && braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
        inFormatSpec = true;
        i++;
      } else {
        i++;
      }
    }

    return braceDepth === 0;
  }

  function consumeFString(quoteChar: string, isTriple: boolean, depth: number): boolean {
    if (depth > MAX_FSTRING_DEPTH) {
      consumePlainString(quoteChar, isTriple);
      return true;
    }

    let firstNewlineIdx = -1;
    let outLenAtFirstNewline = 0;
    const recordNewline = (idx: number, outLen: number): void => {
      if (!isTriple && firstNewlineIdx === -1) {
        firstNewlineIdx = idx;
        outLenAtFirstNewline = outLen;
      }
    };

    i += isTriple ? 3 : 1;
    while (i < len) {
      if (!isTriple && source[i] === '\n') {
        return false;
      }
      if (source[i] === '\\') {
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          out.push('\n');
          i += 3;
          continue;
        } else if (source[i + 1] === '\n') {
          out.push('\n');
          i += 2;
          continue;
        } else if (source[i + 1] === '\\' || source[i + 1] === quoteChar) {
          i += 2;
          continue;
        }
        i++;
        continue;
      }

      if (isTriple) {
        if (source[i] === quoteChar && source[i + 1] === quoteChar && source[i + 2] === quoteChar) {
          i += 3;
          return true;
        }
      } else if (source[i] === quoteChar) {
        i += 1;
        return true;
      }

      if (source[i] === '{') {
        if (source[i + 1] === '{') {
          i += 2;
          continue;
        }
        i++;
        const exprClosed = consumeFStringExpr(isTriple, depth, recordNewline);
        if (!exprClosed) {
          if (!isTriple && firstNewlineIdx !== -1) {
            i = firstNewlineIdx;
            out.length = outLenAtFirstNewline;
          }
          return false;
        }
        continue;
      }

      if (source[i] === '}') {
        if (source[i + 1] === '}') {
          i += 2;
          continue;
        }
        i++;
        continue;
      }

      if (source[i] === '\n') {
        out.push('\n');
      }
      i++;
    }

    if (!isTriple && firstNewlineIdx !== -1) {
      i = firstNewlineIdx;
      out.length = outLenAtFirstNewline;
    }
    return false;
  }

  while (i < len) {
    const ch = source[i];

    // Comment until end of line
    if (ch === '#') {
      while (i < len && source[i] !== '\n') {
        i++;
      }
      continue;
    }

    // String literal (single, double, triple-quoted, or f-string)
    const strMatch = matchStringStart(i);
    if (strMatch) {
      out.push(' ');
      i += strMatch.prefixLen;
      if (strMatch.isFString) {
        consumeFString(strMatch.quote, strMatch.isTriple, 0);
      } else {
        consumePlainString(strMatch.quote, strMatch.isTriple);
      }
      out.push(' ');
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/**
 * Parses static Python `import` and `from ... import ...` statements without
 * executing repository code. Dynamic imports (`__import__`, `importlib.import_module`)
 * and `__future__` imports are ignored.
 */
export function parsePythonImports(source: string): PythonImportRef[] {
  const stripped = stripPythonCommentsAndStrings(source).replace(/\\\r?\n/g, ' ');

  // Group into logical lines, joining lines while inside parentheses (...)
  const logicalLines: string[] = [];
  let current = '';
  let parenDepth = 0;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '(') {
      parenDepth++;
      current += ' ';
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ' ';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      if (parenDepth > 0) {
        current += ' ';
      } else {
        logicalLines.push(current);
        current = '';
      }
    } else if (ch === ';' && parenDepth === 0) {
      logicalLines.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) {
    logicalLines.push(current);
  }

  const refs: PythonImportRef[] = [];
  const dottedIdentRe = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
  const identRe = /^[A-Za-z_]\w*$/;

  for (const rawLine of logicalLines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. `from <dots><module?> import <names>`
    const fromMatch = line.match(/^from\s+(\.+)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?\s+import\s+(.+)$/)
      || line.match(/^from\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+import\s+(.+)$/);

    if (fromMatch) {
      let level = 0;
      let modName: string | null = null;
      let targetsRaw = '';

      if (fromMatch.length === 4) {
        level = fromMatch[1].length;
        modName = fromMatch[2] || null;
        targetsRaw = fromMatch[3];
      } else {
        modName = fromMatch[1];
        targetsRaw = fromMatch[2];
      }

      if (modName === '__future__') {
        continue;
      }

      const importedNames: string[] = [];
      for (const part of targetsRaw.split(',')) {
        const cleaned = part.trim().replace(/\s+as\s+[A-Za-z_]\w*$/, '').trim();
        if (!cleaned || cleaned === '*') continue;
        if (identRe.test(cleaned)) {
          importedNames.push(cleaned);
        }
      }

      if (modName !== null || importedNames.length > 0) {
        refs.push({ level, module: modName, importedNames });
      }
      continue;
    }

    // 2. `import <mod1> [as <alias1>], <mod2> ...`
    const importMatch = line.match(/^import\s+(.+)$/);
    if (importMatch) {
      for (const part of importMatch[1].split(',')) {
        const cleaned = part.trim().replace(/\s+as\s+[A-Za-z_]\w*$/, '').trim();
        if (dottedIdentRe.test(cleaned)) {
          refs.push({ level: 0, module: cleaned, importedNames: [] });
        }
      }
    }
  }

  return refs;
}

function resolveModuleInBase(baseDir: string, dottedModule: string, fileSet: Set<string>): string | null {
  const relPath = dottedModule.split('.').join('/');
  const prefix = baseDir && baseDir !== '.' ? `${baseDir}/` : '';
  const pyFile = `${prefix}${relPath}.py`;
  if (fileSet.has(pyFile)) {
    return pyFile;
  }
  const pkgInit = `${prefix}${relPath}/__init__.py`;
  if (fileSet.has(pkgInit)) {
    return pkgInit;
  }
  return null;
}

function resolvePythonImport(
  fromPath: string,
  ref: PythonImportRef,
  fileSet: Set<string>,
  pythonRoots: string[]
): string[] {
  const resolved = new Set<string>();

  if (ref.level > 0) {
    // Relative import: level 1 = current directory, level 2 = parent directory, etc.
    const fromDir = path.posix.dirname(fromPath);
    const segments = fromDir === '.' ? [] : fromDir.split('/');
    const upCount = ref.level - 1;
    if (upCount > segments.length) {
      return [];
    }
    const targetBase = segments.slice(0, segments.length - upCount).join('/');

    if (ref.module) {
      const baseTarget = resolveModuleInBase(targetBase, ref.module, fileSet);
      if (baseTarget && baseTarget !== fromPath) {
        resolved.add(baseTarget);
      }
      for (const name of ref.importedNames) {
        const subTarget = resolveModuleInBase(targetBase, `${ref.module}.${name}`, fileSet);
        if (subTarget && subTarget !== fromPath) {
          resolved.add(subTarget);
        }
      }
    } else {
      let hasUnresolvedName = false;
      for (const name of ref.importedNames) {
        const subTarget = resolveModuleInBase(targetBase, name, fileSet);
        if (subTarget && subTarget !== fromPath) {
          resolved.add(subTarget);
        } else {
          hasUnresolvedName = true;
        }
      }
      if (hasUnresolvedName || ref.importedNames.length === 0) {
        const prefix = targetBase ? `${targetBase}/` : '';
        const initFile = `${prefix}__init__.py`;
        if (fileSet.has(initFile) && initFile !== fromPath) {
          resolved.add(initFile);
        }
      }
    }

    return Array.from(resolved).sort();
  }

  // Absolute import: resolve unambiguously across detected Python roots
  if (!ref.module) {
    return [];
  }

  const resolveUnambiguous = (dottedModule: string): string | null => {
    const matches = new Set<string>();
    for (const root of pythonRoots) {
      const hit = resolveModuleInBase(root, dottedModule, fileSet);
      if (hit) {
        matches.add(hit);
      }
    }
    // Avoid speculative edges if multiple distinct files match the same module path
    if (matches.size === 1) {
      return Array.from(matches)[0];
    }
    return null;
  };

  const baseTarget = resolveUnambiguous(ref.module);
  if (baseTarget && baseTarget !== fromPath) {
    resolved.add(baseTarget);
  }
  for (const name of ref.importedNames) {
    const subTarget = resolveUnambiguous(`${ref.module}.${name}`);
    if (subTarget && subTarget !== fromPath) {
      resolved.add(subTarget);
    }
  }

  return Array.from(resolved).sort();
}

/**
 * Builds a local import graph for the provided validated files without executing repository code.
 */
export function buildLocalDependencyGraph(files: ValidatedFile[]): LocalDependencyGraph {
  const normalizedToOriginal = new Map<string, string>();
  for (const f of files) {
    normalizedToOriginal.set(f.relativePath.replace(/\\/g, '/'), f.relativePath);
  }
  const fileSet = new Set(normalizedToOriginal.keys());
  const imports = new Map<string, Set<string>>();
  const importedBy = new Map<string, Set<string>>();

  for (const f of files) {
    imports.set(f.relativePath, new Set());
    importedBy.set(f.relativePath, new Set());
  }

  const hasSrcPython = [...fileSet].some(p => p.startsWith('src/') && p.endsWith('.py'));
  const pythonRoots = hasSrcPython ? ['', 'src'] : [''];

  const importRegex = /(?:import\s+(?:[\w*\s{},]*\s+from\s+)?|export\s+(?:[\w*\s{},]*\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

  for (const file of files) {
    const normFrom = file.relativePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normFrom).toLowerCase();
    if (ext === '.py') {
      const pyRefs = parsePythonImports(file.content);
      for (const ref of pyRefs) {
        const targets = resolvePythonImport(normFrom, ref, fileSet, pythonRoots);
        for (const resolvedNorm of targets) {
          const resolvedOrig = normalizedToOriginal.get(resolvedNorm) || resolvedNorm;
          imports.get(file.relativePath)!.add(resolvedOrig);
          importedBy.get(resolvedOrig)!.add(file.relativePath);
        }
      }
      continue;
    }

    if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
      continue;
    }

    let match: RegExpExecArray | null;
    importRegex.lastIndex = 0;
    while ((match = importRegex.exec(file.content)) !== null) {
      const specifier = match[1];
      const resolvedNorm = resolveRelativeImport(normFrom, specifier, fileSet);
      if (resolvedNorm && resolvedNorm !== normFrom) {
        const resolvedOrig = normalizedToOriginal.get(resolvedNorm) || resolvedNorm;
        imports.get(file.relativePath)!.add(resolvedOrig);
        importedBy.get(resolvedOrig)!.add(file.relativePath);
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
 * Determines whether a relative path represents a test or spec file.
 */
export function isTestFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase();
  return (
    normalized.includes('.test.') ||
    normalized.includes('.spec.') ||
    /(?:^|\/)tests?\//.test(normalized) ||
    /(?:^|\/)__tests__\//.test(normalized) ||
    /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/.test(normalized)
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
} {
  let baseNonBodyScore = 0;
  let bodyStandardScore = 0;
  let bodyIntentScore = 0;
  const reasons = new Set<SelectionReasonCode>();
  const matchedTerms = new Set<string>();

  const isDoc = file.relativePath.endsWith('.md') || file.relativePath.endsWith('.txt');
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

      // Declaration statement match bonus
      const declRegex = new RegExp(`(?:class|interface|type|function|def|const|let|var|export)\\s+[\\w]*${term}[\\w]*`, 'i');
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

  return { score, reasons, matchedTerms };
}

/**
 * Propagates scores across the local dependency graph from high-confidence lexical seeds.
 */
function expandGraph(
  candidates: Map<string, ScoredCandidate>,
  graph: LocalDependencyGraph,
  maxHops: number = MAX_GRAPH_HOPS,
  testIntent: boolean = false
): void {
  const sortedLexical = [...candidates.values()]
    .filter(c => c.lexicalScore > 2.0)
    .sort((a, b) => {
      if (Math.abs(b.lexicalScore - a.lexicalScore) > 1e-9) {
        return b.lexicalScore - a.lexicalScore;
      }
      return a.file.relativePath.localeCompare(b.file.relativePath);
    });

  // Prefer production files as graph seeds so test files cannot displace core
  // production modules from MAX_SEEDS and pull in broad test-only imports.
  const prodSeeds = sortedLexical.filter(c => !isTestFile(c.file.relativePath));
  const seedPool = prodSeeds.length > 0 ? prodSeeds : sortedLexical;

  const maxLexicalScore = seedPool.length > 0 ? seedPool[0].lexicalScore : 0;
  const topSeeds = seedPool
    .filter(c => c.lexicalScore >= Math.max(SEED_SCORE_THRESHOLD, maxLexicalScore * SEED_RELATIVE_FRACTION))
    .slice(0, MAX_SEEDS)
    .map(c => c.file.relativePath);

  for (const seedPath of topSeeds) {
    const seed = candidates.get(seedPath);
    if (!seed || seed.lexicalScore <= 0) continue;

    // 1-hop outgoing dependencies (files imported by seed), dampened by target in-degree
    // so shared dependency hubs (e.g. ports/types) do not overpower focused helpers.
    const directImports = graph.imports.get(seedPath) || new Set();
    const outDegree = Math.max(1, directImports.size);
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
        const impOutDegree = Math.max(1, graph.imports.get(impPath)?.size || 1);
        const callerHubDampening = 1.0 / Math.sqrt(impOutDegree);
        const boost1 = seed.lexicalScore * DECAY_IMPORTER_DEPENDENCY * inNormFactor * impWeight * callerHubDampening;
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
              const isTestImp2 = isTestFile(imp2Path);
              const impWeight2 = isTestImp2 ? (testIntent ? DECAY_TEST_IMPORTER_WITH_INTENT : DECAY_TEST_IMPORTER) : 1.0;
              const imp2OutDegree = Math.max(1, graph.imports.get(imp2Path)?.size || 1);
              const callerHubDampening2 = 1.0 / Math.sqrt(imp2OutDegree);
              const boost2 = boost1 * DECAY_SECOND_HOP * hop2InNorm * impWeight2 * callerHubDampening2;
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
  if (options.maxOutputTokens !== undefined) {
    if (!Number.isInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0) {
      throw new Error('Invalid maxOutputTokens: must be a positive integer.');
    }
  }

  const query = parseTaskQuery(taskQuery);
  const taskQueryHash = hashTaskDescription(taskQuery);
  const testIntent = detectTestIntent(taskQuery);

  // When explicit test intent is detected, filter test-meta terms so generic words
  // ("test", "regression", "focused") do not inflate unrelated test files.
  const filteredTerms = testIntent
    ? query.rawTerms.filter(t => !TEST_INTENT_META_TERMS.has(t) && !TEST_INTENT_META_TERMS.has(stemTerm(t)))
    : query.rawTerms;
  const scoringTerms = filteredTerms.length > 0 ? filteredTerms : query.rawTerms;

  // 1. Build local dependency graph across all validated candidates
  const graph = buildLocalDependencyGraph(files);

  // 2. Precompute file tokens and document frequency (DF) across repository candidates
  const fileTokenMaps = new Map<string, Map<string, number>>();
  for (const f of files) {
    fileTokenMaps.set(f.relativePath, extractFileTokens(f.content));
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
    const { score, reasons, matchedTerms } = scoreLexicalFile(file, scoringTerms, tokens, df, files.length, testIntent);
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
  expandGraph(candidateMap, graph, MAX_GRAPH_HOPS, testIntent);

  // 5. Filter candidates meeting selection threshold and relevance criteria
  const allScored = [...candidateMap.values()].sort((a, b) => {
    if (Math.abs(b.totalScore - a.totalScore) > 1e-9) {
      return b.totalScore - a.totalScore;
    }
    return a.file.relativePath.localeCompare(b.file.relativePath);
  });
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
    const isCode = CODE_EXTENSIONS.has(ext);
    if (!isCode) {
      if (c.matchedTerms.size === 0) return false;
      if (!c.reasons.has('path-term-match') && c.lexicalScore < 10.0) {
        return false;
      }
    }

    // 5.4 Test files with zero matched query terms are callers, not functional dependencies;
    // do not admit test files as pure graph dependencies without query relevance.
    const isTest = isTestFile(c.file.relativePath);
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

  if (options.maxOutputTokens !== undefined) {
    const maxBudget = options.maxOutputTokens;

    // Calculate estimated token cost safely for each eligible candidate.
    // Use sublinear sqrt(estTokens) scaling so genuinely relevant regression tests
    // are not linearly displaced by tiny incidental files under tight budgets.
    const candidateDensities = eligibleCandidates.map(c => {
      const rawTokens = countTokens(c.file.content);
      const estTokens = (typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens > 0)
        ? rawTokens
        : 1;
      const density = c.totalScore / Math.sqrt(estTokens);
      return { candidate: c, estTokens, density };
    });

    // Sort by utility density (score / sqrt(estimatedTokens)) descending with explicit stable tie-breaks:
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
          const aD = a.totalScore / Math.sqrt(aTok);
          const bD = b.totalScore / Math.sqrt(bTok);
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
