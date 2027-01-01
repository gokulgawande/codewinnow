import { GraphEdgeKind, ValidatedFile } from '../types.js';
import { LocalDependencyGraph } from './types.js';
import { resolveTsJsGraphEdges } from './ts-js-resolver.js';
import { resolvePythonGraphEdges } from './python-resolver.js';

export { type LocalDependencyGraph, makeEdgeKey, addGraphEdge } from './types.js';
export { type PythonImportRef, stripPythonCommentsAndStrings, parsePythonImports } from './python-resolver.js';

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
  const edgeKinds = new Map<string, GraphEdgeKind>();

  for (const f of files) {
    imports.set(f.relativePath, new Set());
    importedBy.set(f.relativePath, new Set());
  }

  const graph: LocalDependencyGraph = { imports, importedBy, edgeKinds };

  resolveTsJsGraphEdges(files, normalizedToOriginal, fileSet, graph);
  resolvePythonGraphEdges(files, normalizedToOriginal, fileSet, graph);

  return graph;
}
