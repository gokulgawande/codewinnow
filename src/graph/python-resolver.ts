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

interface PythonRootEntry {
  /** Directory root from which absolute imports are resolved (`''` for repo root). */
  root: string;
  /** Enclosing package/project root used for locality tiering (`''` for repo root and top-level `src`). */
  packageRoot: string;
}

interface PythonRootIndex {
  roots: PythonRootEntry[];
  /** Maps top-level module/package segment -> candidate roots containing it (O(1) lookup). */
  byTopSegment: Map<string, PythonRootEntry[]>;
}

const PYTHON_DESCRIPTOR_FILES = new Set(['pyproject.toml', 'setup.py', 'setup.cfg']);

const EXCLUDED_ROOT_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'example',
  'examples',
  'fixture',
  'fixtures',
  'vendor',
  'third_party',
  'sample',
  'samples',
  'doc',
  'docs',
]);

function normalizeRelPath(rawPath: string): string {
  const replaced = rawPath.replace(/\\/g, '/');
  const norm = path.posix.normalize(replaced).replace(/^\.\//, '').replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

function isInsideExcludedTree(dirPath: string): boolean {
  if (!dirPath) return false;
  const parts = dirPath.split('/');
  for (const part of parts) {
    if (EXCLUDED_ROOT_SEGMENTS.has(part.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function findEnclosingPackageRoot(fromPath: string, packageRootSet: Set<string>): string {
  let slashPos = fromPath.lastIndexOf('/');
  while (slashPos !== -1) {
    const prefix = fromPath.slice(0, slashPos);
    if (packageRootSet.has(prefix)) {
      return prefix;
    }
    slashPos = fromPath.lastIndexOf('/', slashPos - 1);
  }
  return '';
}

function addParentInitEdges(
  targetPath: string,
  boundaryRoot: string,
  includeBoundary: boolean,
  fromPath: string,
  fileSet: Set<string>,
  resolved: Set<string>
): void {
  let dir = path.posix.dirname(targetPath);
  if (dir === '.') dir = '';

  while (true) {
    if (boundaryRoot && dir !== boundaryRoot && !dir.startsWith(`${boundaryRoot}/`)) {
      break;
    }
    if (dir === boundaryRoot && !includeBoundary) {
      break;
    }
    const initFile = dir ? `${dir}/__init__.py` : '__init__.py';
    if (fileSet.has(initFile) && initFile !== fromPath) {
      resolved.add(initFile);
    }
    if (dir === boundaryRoot || dir === '') {
      break;
    }
    const parent = path.posix.dirname(dir);
    dir = parent === '.' ? '' : parent;
  }
}

function resolvePythonImport(
  fromPath: string,
  importerPackageRoot: string,
  ref: PythonImportRef,
  fileSet: Set<string>,
  rootIndex: PythonRootIndex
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
        addParentInitEdges(baseTarget, targetBase, true, fromPath, fileSet, resolved);
      }
      for (const name of ref.importedNames) {
        const subTarget = resolveModuleInBase(targetBase, `${ref.module}.${name}`, fileSet);
        if (subTarget && subTarget !== fromPath) {
          resolved.add(subTarget);
          addParentInitEdges(subTarget, targetBase, true, fromPath, fileSet, resolved);
        }
      }
    } else {
      let hasUnresolvedName = false;
      for (const name of ref.importedNames) {
        const subTarget = resolveModuleInBase(targetBase, name, fileSet);
        if (subTarget && subTarget !== fromPath) {
          resolved.add(subTarget);
          addParentInitEdges(subTarget, targetBase, true, fromPath, fileSet, resolved);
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

    return Array.from(resolved).sort(compareCodeUnits);
  }

  // Absolute import: probe only roots indexed under the top-level module segment (O(1) lookup).
  // Prefer candidates in the importer's enclosing packageRoot before falling back to a unique
  // cross-package match (layout-based heuristic; abstains when multiple equally-local targets match).
  if (!ref.module) {
    return [];
  }

  const resolveByLocality = (dottedModule: string): { target: string; root: string } | null => {
    const dotIdx = dottedModule.indexOf('.');
    const topSegment = dotIdx === -1 ? dottedModule : dottedModule.slice(0, dotIdx);
    const candidateRoots = rootIndex.byTopSegment.get(topSegment);
    if (!candidateRoots || candidateRoots.length === 0) {
      return null;
    }

    const localMatches = new Map<string, string>();
    const otherMatches = new Map<string, string>();

    for (const entry of candidateRoots) {
      const hit = resolveModuleInBase(entry.root, dottedModule, fileSet);
      if (!hit) continue;
      if (entry.packageRoot === importerPackageRoot) {
        if (!localMatches.has(hit)) localMatches.set(hit, entry.root);
      } else {
        if (!otherMatches.has(hit)) otherMatches.set(hit, entry.root);
      }
    }

    if (localMatches.size === 1) {
      const [target, root] = localMatches.entries().next().value!;
      return { target, root };
    }
    if (localMatches.size > 1) {
      return null;
    }
    if (otherMatches.size === 1) {
      const [target, root] = otherMatches.entries().next().value!;
      return { target, root };
    }
    return null;
  };

  const baseTarget = resolveByLocality(ref.module);
  if (baseTarget && baseTarget.target !== fromPath) {
    resolved.add(baseTarget.target);
    addParentInitEdges(baseTarget.target, baseTarget.root, false, fromPath, fileSet, resolved);
  }
  for (const name of ref.importedNames) {
    const subTarget = resolveByLocality(`${ref.module}.${name}`);
    if (subTarget && subTarget.target !== fromPath) {
      resolved.add(subTarget.target);
      addParentInitEdges(subTarget.target, subTarget.root, false, fromPath, fileSet, resolved);
    }
  }

  return Array.from(resolved).sort(compareCodeUnits);
}

/**
 * Deterministically discovers candidate Python import roots from file paths:
 * - Always includes repo root (`''`).
 * - Includes top-level `src` and nested `<prefix>/src` directories containing `.py` files
 *   (case-insensitive `src` segment; outermost non-excluded `src` wins).
 * - Includes directories holding `pyproject.toml`, `setup.py`, or `setup.cfg` only when
 *   they directly contain a `.py` module or a non-`src`, non-excluded package subdir with
 *   `__init__.py` (so tooling-only configs do not create roots, while hybrid flat+`src`
 *   layouts keep both roots).
 * - Skips nested roots inside non-production trees (`test(s)`, `__tests__`, `example(s)`,
 *   `fixture(s)`, `vendor`, `third_party`, `sample(s)`, `doc(s)`).
 */
export function discoverPythonRoots(fileSet: Set<string>): string[] {
  return buildPythonRootIndex(fileSet).roots.map(r => r.root);
}

function buildPythonRootIndex(fileSet: Set<string>): PythonRootIndex {
  const srcRootMap = new Map<string, string>(); // srcRoot -> packageRoot
  const descriptorDirs = new Set<string>();
  const dirHasDirectPy = new Set<string>();
  const dirHasDirectPackage = new Set<string>();
  const normalizedPaths: string[] = [];

  for (const rawPath of fileSet) {
    const normalized = normalizeRelPath(rawPath);
    if (!normalized) continue;
    normalizedPaths.push(normalized);
  }

  for (const normalized of normalizedPaths) {
    const lower = normalized.toLowerCase();
    const base = path.posix.basename(lower);
    const rawDir = path.posix.dirname(normalized);
    const dir = rawDir === '.' ? '' : rawDir;

    if (PYTHON_DESCRIPTOR_FILES.has(base)) {
      if (dir && !isInsideExcludedTree(dir)) {
        descriptorDirs.add(dir);
      }
      continue;
    }

    if (!lower.endsWith('.py')) {
      continue;
    }

    // Track direct `.py` modules and direct `<pkg>/__init__.py` packages for descriptor validation
    dirHasDirectPy.add(dir);
    if (base === '__init__.py' && dir !== '') {
      const parentRaw = path.posix.dirname(dir);
      const parent = parentRaw === '.' ? '' : parentRaw;
      const pkgName = path.posix.basename(dir);
      if (pkgName.toLowerCase() !== 'src' && !EXCLUDED_ROOT_SEGMENTS.has(pkgName.toLowerCase())) {
        dirHasDirectPackage.add(parent);
      }
    }

    // Detect top-level or nested `src/` Python roots (case-insensitive; first non-excluded `src` wins)
    const parts = normalized.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i].toLowerCase() === 'src') {
        const prefix = parts.slice(0, i).join('/');
        if (!isInsideExcludedTree(prefix)) {
          const srcRoot = parts.slice(0, i + 1).join('/');
          if (!srcRootMap.has(srcRoot)) {
            srcRootMap.set(srcRoot, prefix);
          }
        }
        break;
      }
    }
  }

  const rootToEntry = new Map<string, PythonRootEntry>();
  rootToEntry.set('', { root: '', packageRoot: '' });

  for (const [srcRoot, pkgRoot] of srcRootMap.entries()) {
    rootToEntry.set(srcRoot, { root: srcRoot, packageRoot: pkgRoot });
  }

  for (const descDir of descriptorDirs) {
    // Only treat a descriptor directory as a flat root if it directly holds a `.py` module
    // or a non-`src` package directory (`<pkg>/__init__.py`). This skips tooling-only configs
    // and avoids redundant roots in pure `src/` or `lib/src/` layouts while preserving hybrid layouts.
    if (dirHasDirectPy.has(descDir) || dirHasDirectPackage.has(descDir)) {
      if (!rootToEntry.has(descDir)) {
        rootToEntry.set(descDir, { root: descDir, packageRoot: descDir });
      }
    }
  }

  const roots = Array.from(rootToEntry.values()).sort((a, b) => compareCodeUnits(a.root, b.root));

  // Build O(1) index: top-level module/package name under each root -> root entries
  // Walks each file's directory prefixes (O(N * depth)) instead of scanning all roots (O(N * R)).
  const byTopSegment = new Map<string, PythonRootEntry[]>();
  const seenSegRoot = new Set<string>();

  const indexEntrySegment = (entry: PythonRootEntry, rest: string): void => {
    const slashIdx = rest.indexOf('/');
    const topSegment =
      slashIdx === -1 ? rest.replace(/\.py$/i, '') : rest.slice(0, slashIdx);
    if (!topSegment) return;
    const key = `${topSegment}\0${entry.root}`;
    if (seenSegRoot.has(key)) return;
    seenSegRoot.add(key);
    let bucket = byTopSegment.get(topSegment);
    if (!bucket) {
      bucket = [];
      byTopSegment.set(topSegment, bucket);
    }
    bucket.push(entry);
  };

  const repoRootEntry = rootToEntry.get('')!;
  for (const normalized of normalizedPaths) {
    if (!normalized.toLowerCase().endsWith('.py')) {
      continue;
    }
    indexEntrySegment(repoRootEntry, normalized);
    let slashPos = normalized.indexOf('/');
    while (slashPos !== -1) {
      const prefix = normalized.slice(0, slashPos);
      const entry = rootToEntry.get(prefix);
      if (entry) {
        indexEntrySegment(entry, normalized.slice(slashPos + 1));
      }
      slashPos = normalized.indexOf('/', slashPos + 1);
    }
  }

  return { roots, byTopSegment };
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
  const normalizedFileSet = new Set<string>();
  const normToRawNormalized = new Map<string, string>();
  for (const raw of fileSet) {
    const clean = normalizeRelPath(raw);
    if (!clean) continue;
    normalizedFileSet.add(clean);
    if (!normToRawNormalized.has(clean)) {
      normToRawNormalized.set(clean, raw);
    }
  }

  const rootIndex = buildPythonRootIndex(normalizedFileSet);
  const packageRootSet = new Set(rootIndex.roots.map(r => r.packageRoot));

  // Process Python files in deterministic path order
  const pyFiles = files
    .filter(f => path.posix.extname(normalizeRelPath(f.relativePath)).toLowerCase() === '.py')
    .sort((a, b) => {
      const cmp = compareCodeUnits(
        normalizeRelPath(a.relativePath),
        normalizeRelPath(b.relativePath)
      );
      return cmp !== 0 ? cmp : compareCodeUnits(a.relativePath, b.relativePath);
    });

  for (const file of pyFiles) {
    const normFrom = normalizeRelPath(file.relativePath);
    const importerPackageRoot = findEnclosingPackageRoot(normFrom, packageRootSet);
    const pyRefs = parsePythonImports(file.content);

    const targetsToAdd = new Set<string>();
    for (const ref of pyRefs) {
      const targets = resolvePythonImport(
        normFrom,
        importerPackageRoot,
        ref,
        normalizedFileSet,
        rootIndex
      );
      for (const resolvedNorm of targets) {
        targetsToAdd.add(resolvedNorm);
      }
    }

    for (const resolvedNorm of Array.from(targetsToAdd).sort(compareCodeUnits)) {
      const rawKey = normToRawNormalized.get(resolvedNorm) ?? resolvedNorm;
      const resolvedOrig = normalizedToOriginal.get(rawKey) || resolvedNorm;
      addGraphEdge(graph, file.relativePath, resolvedOrig, 'py-import');
    }
  }
}
