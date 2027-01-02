import { GraphEdgeKind, ValidatedFile } from '../types.js';
import { LocalDependencyGraph } from './types.js';
import { resolveTsJsGraphEdges } from './ts-js-resolver.js';
import { resolvePythonGraphEdges } from './python-resolver.js';
import { resolveJavaGraphEdges } from './java-resolver.js';
import { resolveSqlGraphEdges } from './sql-resolver.js';

export { type LocalDependencyGraph, makeEdgeKey, addGraphEdge } from './types.js';
export { type PythonImportRef, stripPythonCommentsAndStrings, parsePythonImports } from './python-resolver.js';
export {
  type JavaSourceSpan,
  type JavaPackageDecl,
  type JavaImportRef,
  type JavaTypeKind,
  type JavaTypeDecl,
  type JavaScanResult,
  type JavaCompilationUnit,
  type JavaSourceRootKind,
  type JavaSourceRoot,
  type JavaResolutionDiagnostic,
  type JavaGraphResolutionResult,
  stripJavaCommentsAndLiterals,
  parseJavaCompilationUnit,
  discoverJavaSourceRoots,
  isJavaTestFile,
  resolveJavaGraphWithDiagnostics,
  resolveJavaGraphEdges,
} from './java-resolver.js';
export {
  type ParsedSqlIdentifier,
  type DbtRefExtraction,
  type SqlObjectEntry,
  extractJinjaAndStrip,
  stripSqlCommentsAndStrings,
  resolveSqlGraphEdges,
} from './sql-resolver.js';

/**
 * Builds a local import graph for the provided validated files without executing repository code.
 */
export function buildLocalDependencyGraph(files: ValidatedFile[]): LocalDependencyGraph {
  const normalizedToOriginal = new Map<string, string>();
  for (const f of files) {
    const normalized = f.relativePath.replace(/\\/g, '/');
    const existing = normalizedToOriginal.get(normalized);
    if (existing === undefined || f.relativePath < existing) {
      normalizedToOriginal.set(normalized, f.relativePath);
    }
  }
  const fileSet = new Set(normalizedToOriginal.keys());
  const imports = new Map<string, Set<string>>();
  const importedBy = new Map<string, Set<string>>();
  const edgeKinds = new Map<string, GraphEdgeKind>();

  for (const f of files) {
    imports.set(f.relativePath, new Set());
    importedBy.set(f.relativePath, new Set());
  }

  const graph: LocalDependencyGraph = { imports, importedBy, edgeKinds };

  resolveTsJsGraphEdges(files, normalizedToOriginal, fileSet, graph);
  resolvePythonGraphEdges(files, normalizedToOriginal, fileSet, graph);
  resolveJavaGraphEdges(files, normalizedToOriginal, fileSet, graph);
  resolveSqlGraphEdges(files, normalizedToOriginal, fileSet, graph);

  return graph;
}
