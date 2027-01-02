import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { LocalDependencyGraph, addGraphEdge } from './types.js';

const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

type ScanToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'punct'; value: string };

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'new',
  'of',
  'else',
  'do',
]);

const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '/',
]);

const EXPORT_DECL_KEYWORDS = new Set([
  'function',
  'class',
  'const',
  'let',
  'var',
  'interface',
  'enum',
  'namespace',
  'default',
  'async',
  'abstract',
  'declare',
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57); // 0-9
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Single-pass lexical scanner over TS/JS source code that skips line comments,
 * block/JSDoc comments, string literals, template literals (handling nested `${}`),
 * and regex literals, emitting only code tokens relevant to import/export extraction.
 */
function tokenizeTsJsCode(content: string): ScanToken[] {
  const tokens: ScanToken[] = [];
  const len = content.length;
  let i = 0;
  let regexAllowed = true;
  const templateBraceDepth: number[] = [];

  const scanTemplateSegment = (hasInterpolationPrefix: boolean): void => {
    let raw = '';
    let hasInterpolation = hasInterpolationPrefix;
    while (i < len) {
      const ch = content[i];
      if (ch === '\\') {
        if (i + 1 < len) {
          raw += content[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === '`') {
        i++;
        if (!hasInterpolation) {
          tokens.push({ kind: 'string', value: raw });
        }
        regexAllowed = false;
        return;
      }
      if (ch === '$' && i + 1 < len && content[i + 1] === '{') {
        i += 2;
        templateBraceDepth.push(0);
        regexAllowed = true;
        return;
      }
      raw += ch;
      i++;
    }
    // Unterminated template literal at EOF: emit nothing
  };

  while (i < len) {
    const ch = content[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }

    // Comments or regex literal or division operator
    if (ch === '/') {
      const next = i + 1 < len ? content[i + 1] : '';
      if (next === '/') {
        // Line comment
        i += 2;
        while (i < len && content[i] !== '\n' && content[i] !== '\r') {
          i++;
        }
        continue;
      }
      if (next === '*') {
        // Block / JSDoc comment
        i += 2;
        while (i < len) {
          if (content[i] === '*' && i + 1 < len && content[i + 1] === '/') {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      if (regexAllowed) {
        // Regex literal: track character class [...] and escapes
        i++;
        let inCharClass = false;
        while (i < len) {
          const rc = content[i];
          if (rc === '\\') {
            i += i + 1 < len ? 2 : 1;
            continue;
          }
          if (rc === '[') {
            inCharClass = true;
            i++;
            continue;
          }
          if (rc === ']') {
            inCharClass = false;
            i++;
            continue;
          }
          if (rc === '/' && !inCharClass) {
            i++;
            // Consume regex flags
            while (i < len && isIdentPart(content[i])) {
              i++;
            }
            break;
          }
          if (rc === '\n' || rc === '\r') {
            // Malformed/unterminated regex on single line
            break;
          }
          i++;
        }
        regexAllowed = false;
        continue;
      }
      tokens.push({ kind: 'punct', value: '/' });
      i++;
      regexAllowed = true;
      continue;
    }

    // Single- or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let str = '';
      let closed = false;
      while (i < len) {
        const sc = content[i];
        if (sc === '\\') {
          if (i + 1 < len) {
            str += content[i + 1];
            i += 2;
          } else {
            i++;
          }
          continue;
        }
        if (sc === quote) {
          i++;
          closed = true;
          break;
        }
        if (sc === '\n' || sc === '\r') {
          break;
        }
        str += sc;
        i++;
      }
      if (closed) {
        tokens.push({ kind: 'string', value: str });
      }
      regexAllowed = false;
      continue;
    }

    // Template literal
    if (ch === '`') {
      i++;
      scanTemplateSegment(false);
      continue;
    }

    // Template expression brace tracking
    if (ch === '{' && templateBraceDepth.length > 0) {
      templateBraceDepth[templateBraceDepth.length - 1]++;
      tokens.push({ kind: 'punct', value: '{' });
      i++;
      regexAllowed = true;
      continue;
    }

    if (ch === '}' && templateBraceDepth.length > 0) {
      const depth = templateBraceDepth[templateBraceDepth.length - 1];
      if (depth === 0) {
        templateBraceDepth.pop();
        i++;
        scanTemplateSegment(true);
        continue;
      }
      templateBraceDepth[templateBraceDepth.length - 1] = depth - 1;
      tokens.push({ kind: 'punct', value: '}' });
      i++;
      regexAllowed = false;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(content[i])) {
        i++;
      }
      const value = content.slice(start, i);
      tokens.push({ kind: 'ident', value });
      regexAllowed = REGEX_PRECEDING_KEYWORDS.has(value);
      continue;
    }

    // Numeric literal (skip value; not needed for import extraction)
    if (isDigit(ch)) {
      i++;
      while (i < len && (isIdentPart(content[i]) || content[i] === '.')) {
        i++;
      }
      regexAllowed = false;
      continue;
    }

    // Punctuation
    tokens.push({ kind: 'punct', value: ch });
    i++;
    regexAllowed = REGEX_PRECEDING_PUNCT.has(ch);
  }

  return tokens;
}

/**
 * Extracts static relative/module specifiers from real code tokens only
 * (comments, strings, templates, and regex literals have already been skipped).
 */
export function extractTsJsImportSpecifiers(content: string): string[] {
  const tokens = tokenizeTsJsCode(content);
  const specifiers: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== 'ident') continue;

    // Ignore property accesses such as `obj.import(...)` or `obj.require(...)`
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.kind === 'punct' && prev.value === '.') {
      continue;
    }

    if (tok.value === 'require') {
      const t1 = tokens[i + 1];
      const t2 = tokens[i + 2];
      const t3 = tokens[i + 3];
      if (
        t1?.kind === 'punct' && t1.value === '(' &&
        t2?.kind === 'string' &&
        t3?.kind === 'punct' && t3.value === ')'
      ) {
        specifiers.push(t2.value);
        i += 3;
      }
      continue;
    }

    if (tok.value === 'import') {
      const t1 = tokens[i + 1];
      if (!t1) continue;

      // Dynamic import('./x') or import(`./x`)
      if (t1.kind === 'punct' && t1.value === '(') {
        const t2 = tokens[i + 2];
        const t3 = tokens[i + 3];
        if (
          t2?.kind === 'string' &&
          t3?.kind === 'punct' && (t3.value === ')' || t3.value === ',')
        ) {
          specifiers.push(t2.value);
          i += 3;
        }
        continue;
      }

      // Side-effect import './x'
      if (t1.kind === 'string') {
        specifiers.push(t1.value);
        i += 1;
        continue;
      }

      // Static import clause: import ... from './x'
      let braceDepth = 0;
      let j = i + 1;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur.kind === 'punct') {
          if (cur.value === '{') {
            braceDepth++;
          } else if (cur.value === '}') {
            if (braceDepth === 0) break;
            braceDepth--;
          } else if (cur.value === ';' || cur.value === '=' || cur.value === '(' || cur.value === ')') {
            break;
          } else if (cur.value !== ',' && cur.value !== '*') {
            break;
          }
          j++;
          continue;
        }
        if (cur.kind === 'ident') {
          if (braceDepth === 0 && cur.value === 'from') {
            const specTok = tokens[j + 1];
            if (specTok?.kind === 'string') {
              specifiers.push(specTok.value);
              i = j + 1;
            }
            break;
          }
          j++;
          continue;
        }
        break;
      }
      continue;
    }

    if (tok.value === 'export') {
      let braceDepth = 0;
      let sawCloseBrace = false;
      let j = i + 1;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur.kind === 'punct') {
          if (cur.value === '{') {
            braceDepth++;
          } else if (cur.value === '}') {
            if (braceDepth === 0) break;
            braceDepth--;
            if (braceDepth === 0) sawCloseBrace = true;
          } else if (cur.value === ';' || cur.value === '=' || cur.value === '(' || cur.value === ')') {
            break;
          } else if (cur.value !== ',' && cur.value !== '*') {
            break;
          }
          j++;
          continue;
        }
        if (cur.kind === 'ident') {
          if (braceDepth === 0 && cur.value === 'from') {
            const specTok = tokens[j + 1];
            if (specTok?.kind === 'string') {
              specifiers.push(specTok.value);
              i = j + 1;
            }
            break;
          }
          if (braceDepth === 0 && EXPORT_DECL_KEYWORDS.has(cur.value)) {
            break;
          }
          if (sawCloseBrace && braceDepth === 0) {
            break;
          }
          j++;
          continue;
        }
        break;
      }
    }
  }

  return specifiers;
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
 * Populates local relative TS/JS import edges into the provided dependency graph.
 */
export function resolveTsJsGraphEdges(
  files: ValidatedFile[],
  normalizedToOriginal: Map<string, string>,
  fileSet: Set<string>,
  graph: LocalDependencyGraph
): void {
  for (const file of files) {
    const normFrom = file.relativePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normFrom).toLowerCase();
    if (!TS_JS_EXTENSIONS.has(ext)) {
      continue;
    }

    const specifiers = extractTsJsImportSpecifiers(file.content);
    for (const specifier of specifiers) {
      const resolvedNorm = resolveRelativeImport(normFrom, specifier, fileSet);
      if (resolvedNorm && resolvedNorm !== normFrom) {
        const resolvedOrig = normalizedToOriginal.get(resolvedNorm) || resolvedNorm;
        addGraphEdge(graph, file.relativePath, resolvedOrig, 'ts-relative');
      }
    }
  }
}
