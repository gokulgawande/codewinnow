import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { LocalDependencyGraph, addGraphEdge } from './types.js';

const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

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
  const importRegex = /(?:import\s+(?:[\w*\s{},]*\s+from\s+)?|export\s+(?:[\w*\s{},]*\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

  for (const file of files) {
    const normFrom = file.relativePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normFrom).toLowerCase();
    if (!TS_JS_EXTENSIONS.has(ext)) {
      continue;
    }

    let match: RegExpExecArray | null;
    importRegex.lastIndex = 0;
    while ((match = importRegex.exec(file.content)) !== null) {
      const specifier = match[1];
      const resolvedNorm = resolveRelativeImport(normFrom, specifier, fileSet);
      if (resolvedNorm && resolvedNorm !== normFrom) {
        const resolvedOrig = normalizedToOriginal.get(resolvedNorm) || resolvedNorm;
        addGraphEdge(graph, file.relativePath, resolvedOrig, 'ts-relative');
      }
    }
  }
}
