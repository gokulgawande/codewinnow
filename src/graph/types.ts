import { GraphEdgeKind } from '../types.js';

export interface LocalDependencyGraph {
  imports: Map<string, Set<string>>;
  importedBy: Map<string, Set<string>>;
  edgeKinds?: Map<string, GraphEdgeKind>;
}

/**
 * Builds a collision-free map key for a directed graph edge (`fromPath` -> `toPath`).
 */
export function makeEdgeKey(fromPath: string, toPath: string): string {
  return `${fromPath}\0${toPath}`;
}

/**
 * Registers a directed dependency edge between two files in the graph.
 */
export function addGraphEdge(
  graph: LocalDependencyGraph,
  fromPath: string,
  toPath: string,
  edgeKind: GraphEdgeKind
): void {
  if (fromPath === toPath) return;
  let outSet = graph.imports.get(fromPath);
  if (!outSet) {
    outSet = new Set();
    graph.imports.set(fromPath, outSet);
  }
  outSet.add(toPath);

  let inSet = graph.importedBy.get(toPath);
  if (!inSet) {
    inSet = new Set();
    graph.importedBy.set(toPath, inSet);
  }
  inSet.add(fromPath);

  if (graph.edgeKinds) {
    graph.edgeKinds.set(makeEdgeKey(fromPath, toPath), edgeKind);
  }
}
