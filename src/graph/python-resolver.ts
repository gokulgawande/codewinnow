import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { LocalDependencyGraph, addGraphEdge } from './types.js';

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
      if (!isTriple && (source[i] === '\n' || source[i] === '\r')) {
        return;
      }
      if (source[i] === '\\') {
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          out.push('\n');
          i += 3;
        } else if (source[i + 1] === '\n' || source[i + 1] === '\r') {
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
        if (source[i] === '\n' || source[i] === '\r') {
          out.push('\n');
          if (source[i] === '\r' && source[i + 1] === '\n') {
            i += 2;
            continue;
          }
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
      if (source[i] === '\n' || source[i] === '\r') {
        onNewline?.(i, out.length);
        out.push('\n');
        i += source[i] === '\r' && source[i + 1] === '\n' ? 2 : 1;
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
        while (i < len && source[i] !== '\n' && source[i] !== '\r') {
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
      if (!isTriple && (source[i] === '\n' || source[i] === '\r')) {
        return false;
      }
      if (source[i] === '\\') {
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          out.push('\n');
          i += 3;
          continue;
        } else if (source[i + 1] === '\n' || source[i + 1] === '\r') {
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

      if (source[i] === '\n' || source[i] === '\r') {
        out.push('\n');
        if (source[i] === '\r' && source[i + 1] === '\n') {
          i += 2;
          continue;
        }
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
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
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
  const stripped = stripPythonCommentsAndStrings(source)
    .replace(/\\\r?\n/g, ' ')
    .replace(/\\\r/g, ' ');

  // Group into logical lines, joining lines while inside (), [], or {}
  const logicalLines: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '(') {
      parenDepth++;
      current += ' ';
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ' ';
    } else if (ch === '[') {
      bracketDepth++;
      current += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === '{') {
      braceDepth++;
      current += ch;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
    } else if (ch === '\r') {
      if (stripped[i + 1] === '\n') {
        continue;
      }
      if (parenDepth > 0 || bracketDepth > 0 || braceDepth > 0) {
        current += ' ';
      } else {
        logicalLines.push(current);
        current = '';
      }
    } else if (ch === '\n') {
      if (parenDepth > 0 || bracketDepth > 0 || braceDepth > 0) {
        current += ' ';
      } else {
        logicalLines.push(current);
        current = '';
      }
    } else if (ch === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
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
  // CPython import precedence: a package directory (`pkg/__init__.py`) takes precedence
  // over a sibling module file (`pkg.py`).
  const pkgInit = `${prefix}${relPath}/__init__.py`;
  if (fileSet.has(pkgInit)) {
    return pkgInit;
  }
  const pyFile = `${prefix}${relPath}.py`;
  if (fileSet.has(pyFile)) {
    return pyFile;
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

const PYTHON_DESCRIPTOR_FILES = new Set(['pyproject.toml', 'setup.py', 'setup.cfg']);

function isInsideTestTree(dirPath: string): boolean {
  if (!dirPath) return false;
  return /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/i.test(dirPath);
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministically discovers candidate Python import roots from file paths:
 * - Always includes repo root (`''`).
 * - Includes top-level `src` and nested `<prefix>/src` directories containing `.py` files.
 * - Includes directories holding `pyproject.toml`, `setup.py`, or `setup.cfg` when no
 *   nested `<dir>/src` root exists for that package.
 * - Skips nested roots located inside test directories (`tests/`, `test/`, `__tests__/`).
 */
export function discoverPythonRoots(fileSet: Set<string>): string[] {
  const roots = new Set<string>(['']);
  const srcRoots = new Set<string>();
  const descriptorDirs = new Set<string>();

  for (const rawPath of fileSet) {
    const normalized = rawPath.replace(/\\/g, '/');
    const lower = normalized.toLowerCase();
    const base = path.posix.basename(lower);

    if (PYTHON_DESCRIPTOR_FILES.has(base)) {
      const dir = path.posix.dirname(normalized);
      const cleanDir = dir === '.' ? '' : dir;
      if (cleanDir && !isInsideTestTree(cleanDir)) {
        descriptorDirs.add(cleanDir);
      }
      continue;
    }

    if (lower.endsWith('.py')) {
      const parts = normalized.split('/');
      // Inspect directory segments only (exclude filename)
      for (let i = 0; i < parts.length - 1; i++) {
        if (parts[i] === 'src') {
          const prefix = parts.slice(0, i).join('/');
          if (!isInsideTestTree(prefix)) {
            srcRoots.add(parts.slice(0, i + 1).join('/'));
          }
          break;
        }
      }
    }
  }

  for (const sr of srcRoots) {
    roots.add(sr);
  }
  for (const descDir of descriptorDirs) {
    if (!srcRoots.has(`${descDir}/src`)) {
      roots.add(descDir);
    }
  }

  return Array.from(roots).sort(compareCodeUnits);
}

/**
 * Populates local static Python import edges into the provided dependency graph.
 */
export function resolvePythonGraphEdges(
  files: ValidatedFile[],
  normalizedToOriginal: Map<string, string>,
  fileSet: Set<string>,
  graph: LocalDependencyGraph
): void {
  const pythonRoots = discoverPythonRoots(fileSet);

  for (const file of files) {
    const normFrom = file.relativePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normFrom).toLowerCase();
    if (ext !== '.py') {
      continue;
    }

    const pyRefs = parsePythonImports(file.content);
    for (const ref of pyRefs) {
      const targets = resolvePythonImport(normFrom, ref, fileSet, pythonRoots);
      for (const resolvedNorm of targets) {
        const resolvedOrig = normalizedToOriginal.get(resolvedNorm) || resolvedNorm;
        addGraphEdge(graph, file.relativePath, resolvedOrig, 'py-import');
      }
    }
  }
}
