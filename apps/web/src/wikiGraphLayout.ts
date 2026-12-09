import type { ProjectWikiEdge, ProjectWikiGraphView, ProjectWikiNode, ProjectWikiNodeKind } from '../../../packages/contracts/src/wiki-graph.ts';

export interface LayoutNodeInput {
  key: string;
  parentKey?: string;
  state?: string;
  inDegree?: number;
  outDegree?: number;
}

export interface LayoutEdgeInput {
  source: string;
  target: string;
  origin?: string;
}

export interface PositionedGraphNode<N extends LayoutNodeInput> {
  node: N;
  x: number;
  y: number;
  radius: number;
}

export interface GraphLayoutBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
}

export interface GraphLayoutResult<N extends LayoutNodeInput> {
  nodes: Array<PositionedGraphNode<N>>;
  byKey: Map<string, PositionedGraphNode<N>>;
  bounds: GraphLayoutBounds;
}

export type ProjectGraphCategoryFilter =
  | 'all'
  | 'project'
  | 'requirement'
  | 'architecture'
  | 'testing'
  | 'shared_memory';

export type ProjectGraphFocusMode = 'all' | 'hop1' | 'hop2';

const STRUCTURE_KINDS = new Set<ProjectWikiNodeKind>(['project_root', 'folder', 'module', 'memory_cluster']);

export function isStructureNodeKind(kind: ProjectWikiNodeKind): boolean {
  return STRUCTURE_KINDS.has(kind);
}

export function nodeRadiusFor(node: LayoutNodeInput): number {
  if (!node.parentKey && node.state === 'structure') return 22;
  if (node.state === 'structure') return 14;
  const degree = (node.inDegree ?? 0) + (node.outDegree ?? 0);
  return Math.min(20, 10 + Math.round(Math.sqrt(degree) * 2.4));
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * Deterministic tree-seeded force-directed layout.
 * - Seeds positions radially along parent->child tree sectors so identical graphs stay stable.
 * - Runs damped Coulomb repulsion + spring attraction along hierarchy and Wiki cross-links.
 * - Zero external dependencies; safe for SSR and unit tests.
 */
export function computeTreeSeededForceLayout<N extends LayoutNodeInput, E extends LayoutEdgeInput>(
  nodes: readonly N[],
  edges: readonly E[],
  options: { iterations?: number } = {},
): GraphLayoutResult<N> {
  if (!nodes.length) {
    return {
      nodes: [],
      byKey: new Map(),
      bounds: { minX: -200, maxX: 200, minY: -150, maxY: 150, width: 400, height: 300 },
    };
  }

  const ordered = [...nodes].sort((a, b) => a.key.localeCompare(b.key));
  const nodeSet = new Set(ordered.map(n => n.key));
  const childrenByParent = new Map<string, N[]>();
  const roots: N[] = [];

  for (const node of ordered) {
    if (node.parentKey && nodeSet.has(node.parentKey)) {
      const list = childrenByParent.get(node.parentKey) ?? [];
      list.push(node);
      childrenByParent.set(node.parentKey, list);
    } else {
      roots.push(node);
    }
  }

  const coords = new Map<string, { x: number; y: number; vx: number; vy: number; fixed: boolean }>();

  function placeSubtree(node: N, cx: number, cy: number, startAngle: number, endAngle: number, depth: number) {
    coords.set(node.key, { x: cx, y: cy, vx: 0, vy: 0, fixed: depth === 0 && roots.length === 1 });
    const children = childrenByParent.get(node.key) ?? [];
    if (!children.length) return;
    const span = Math.max(0.25, endAngle - startAngle);
    const radius = depth === 0 ? Math.max(150, children.length * 24) : Math.max(95, 76 + children.length * 10);
    children.forEach((child, index) => {
      const ratio = children.length === 1 ? 0.5 : (index + 0.5) / children.length;
      const angle = startAngle + span * ratio;
      const childSpan = span / Math.max(1, children.length);
      const jitter = (hashSeed(child.key) - 0.5) * 14;
      placeSubtree(
        child,
        cx + Math.cos(angle) * (radius + jitter),
        cy + Math.sin(angle) * (radius + jitter),
        angle - childSpan * 0.65,
        angle + childSpan * 0.65,
        depth + 1,
      );
    });
  }

  if (roots.length === 1 && roots[0]) {
    placeSubtree(roots[0], 0, 0, 0, Math.PI * 2, 0);
  } else {
    const ringRadius = Math.max(120, Math.sqrt(roots.length) * 68);
    roots.forEach((root, index) => {
      const angle = (index / Math.max(1, roots.length)) * Math.PI * 2;
      const span = (Math.PI * 2) / Math.max(1, roots.length);
      placeSubtree(
        root,
        Math.cos(angle) * ringRadius,
        Math.sin(angle) * ringRadius,
        angle - span * 0.45,
        angle + span * 0.45,
        1,
      );
    });
  }

  // Ensure any cyclic parent chains still get deterministic initial coordinates
  for (const node of ordered) {
    if (!coords.has(node.key)) {
      const angle = hashSeed(node.key) * Math.PI * 2;
      coords.set(node.key, { x: Math.cos(angle) * 140, y: Math.sin(angle) * 140, vx: 0, vy: 0, fixed: false });
    }
  }

  const activeEdges = edges.filter(edge => edge.source !== edge.target && coords.has(edge.source) && coords.has(edge.target));
  const iterations = options.iterations ?? (ordered.length > 180 ? 55 : 85);
  const repulsion = ordered.length > 120 ? 4800 : 6200;
  const damping = 0.76;

  for (let step = 0; step < iterations; step++) {
    const cooling = 1 - step / (iterations + 12);
    // Pairwise repulsion
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const pa = a ? coords.get(a.key) : undefined;
      if (!a || !pa) continue;
      for (let j = i + 1; j < ordered.length; j++) {
        const b = ordered[j];
        const pb = b ? coords.get(b.key) : undefined;
        if (!b || !pb) continue;
        let dx = pb.x - pa.x;
        let dy = pb.y - pa.y;
        const distSq = dx * dx + dy * dy;
        const dist = Math.sqrt(distSq) || 0.01;
        if (dist > 420) continue;
        if (dist < 1) {
          dx = (hashSeed(a.key + b.key) - 0.5) * 4;
          dy = (hashSeed(b.key + a.key) - 0.5) * 4;
        }
        const force = Math.min(24, repulsion / (dist * dist + 140)) * cooling;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (!pa.fixed) { pa.vx -= fx; pa.vy -= fy; }
        if (!pb.fixed) { pb.vx += fx; pb.vy += fy; }
      }
    }

    // Spring attraction along edges
    for (const edge of activeEdges) {
      const ps = coords.get(edge.source);
      const pt = coords.get(edge.target);
      if (!ps || !pt) continue;
      const dx = pt.x - ps.x;
      const dy = pt.y - ps.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const isHierarchy = edge.origin === 'hierarchy';
      const rest = isHierarchy ? 105 : 155;
      const stiffness = (isHierarchy ? 0.045 : 0.032) * cooling;
      const delta = (dist - rest) * stiffness;
      const fx = (dx / dist) * delta;
      const fy = (dy / dist) * delta;
      if (!ps.fixed) { ps.vx += fx; ps.vy += fy; }
      if (!pt.fixed) { pt.vx -= fx; pt.vy -= fy; }
    }

    // Gentle centering gravity + damped integration
    for (const node of ordered) {
      const p = coords.get(node.key);
      if (!p || p.fixed) continue;
      p.vx = (p.vx - p.x * 0.008 * cooling) * damping;
      p.vy = (p.vy - p.y * 0.008 * cooling) * damping;
      p.x += Math.max(-28, Math.min(28, p.vx));
      p.y += Math.max(-28, Math.min(28, p.vy));
    }
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const positioned: Array<PositionedGraphNode<N>> = [];
  const byKey = new Map<string, PositionedGraphNode<N>>();

  for (const node of ordered) {
    const p = coords.get(node.key);
    if (!p) continue;
    const radius = nodeRadiusFor(node);
    const x = Math.round(p.x * 10) / 10;
    const y = Math.round(p.y * 10) / 10;
    const entry: PositionedGraphNode<N> = { node, x, y, radius };
    positioned.push(entry);
    byKey.set(node.key, entry);
    if (x - radius < minX) minX = x - radius;
    if (x + radius > maxX) maxX = x + radius;
    if (y - radius < minY) minY = y - radius;
    if (y + radius > maxY) maxY = y + radius;
  }

  const pad = 72;
  minX -= pad; maxX += pad; minY -= pad; maxY += pad;
  return {
    nodes: positioned,
    byKey,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(480, maxX - minX),
      height: Math.max(360, maxY - minY),
    },
  };
}

export function collectNeighborhood(
  edges: readonly { source: string; target: string }[],
  anchorKey: string,
  hops: 1 | 2,
): Set<string> {
  const visited = new Set<string>([anchorKey]);
  let frontier = [anchorKey];
  for (let step = 0; step < hops; step++) {
    const next: string[] = [];
    const frontierSet = new Set(frontier);
    for (const edge of edges) {
      if (frontierSet.has(edge.source) && !visited.has(edge.target)) {
        visited.add(edge.target);
        next.push(edge.target);
      } else if (frontierSet.has(edge.target) && !visited.has(edge.source)) {
        visited.add(edge.source);
        next.push(edge.source);
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return visited;
}

function matchesCategory(node: ProjectWikiNode, category: ProjectGraphCategoryFilter): boolean {
  if (category === 'all') return true;
  if (isStructureNodeKind(node.kind)) return true;
  if (category === 'project') return node.kind === 'material_project';
  if (category === 'requirement') return node.kind === 'material_requirement';
  if (category === 'architecture') return node.kind === 'material_architecture';
  if (category === 'testing') return node.kind === 'material_testing';
  return node.kind === 'topic_decision' || node.kind === 'project_experience' || node.kind === 'project_digest';
}

export function filterProjectGraphData(
  graph: ProjectWikiGraphView,
  options: {
    showHierarchy: boolean;
    category: ProjectGraphCategoryFilter;
    search: string;
    selectedKey?: string;
    focusMode: ProjectGraphFocusMode;
  },
): {
  nodes: ProjectWikiNode[];
  edges: ProjectWikiEdge[];
  matchedKeys: Set<string>;
} {
  let candidateNodes = graph.nodes.filter(node => {
    if (!options.showHierarchy && isStructureNodeKind(node.kind)) return false;
    return matchesCategory(node, options.category);
  });

  // When a specific category is active alongside hierarchy, keep only structure nodes that have visible descendants
  if (options.showHierarchy && options.category !== 'all') {
    const atomicKeys = new Set(candidateNodes.filter(n => !isStructureNodeKind(n.kind)).map(n => n.key));
    const byKey = new Map(graph.nodes.map(n => [n.key, n]));
    const keepStructure = new Set<string>();
    for (const key of atomicKeys) {
      let current = byKey.get(key)?.parentKey;
      while (current && !keepStructure.has(current)) {
        keepStructure.add(current);
        current = byKey.get(current)?.parentKey;
      }
    }
    candidateNodes = candidateNodes.filter(n => !isStructureNodeKind(n.kind) || keepStructure.has(n.key));
  }

  const candidateKeySet = new Set(candidateNodes.map(n => n.key));
  let candidateEdges = graph.edges.filter(edge => {
    if (!options.showHierarchy && edge.origin === 'hierarchy') return false;
    return candidateKeySet.has(edge.source) && candidateKeySet.has(edge.target);
  });

  if (options.selectedKey && options.focusMode !== 'all' && candidateKeySet.has(options.selectedKey)) {
    const hops: 1 | 2 = options.focusMode === 'hop1' ? 1 : 2;
    const neighborhood = collectNeighborhood(candidateEdges, options.selectedKey, hops);
    candidateNodes = candidateNodes.filter(n => neighborhood.has(n.key));
    candidateEdges = candidateEdges.filter(e => neighborhood.has(e.source) && neighborhood.has(e.target));
  }

  const needle = options.search.trim().toLowerCase();
  const matchedKeys = new Set<string>();
  if (needle) {
    for (const node of candidateNodes) {
      if (
        node.title.toLowerCase().includes(needle) ||
        node.code.toLowerCase().includes(needle) ||
        (node.path?.toLowerCase().includes(needle) ?? false) ||
        node.summary.toLowerCase().includes(needle) ||
        (node.keywords?.some(kw => kw.toLowerCase().includes(needle)) ?? false)
      ) {
        matchedKeys.add(node.key);
      }
    }
  }

  return { nodes: candidateNodes, edges: candidateEdges, matchedKeys };
}
