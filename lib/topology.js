/**
 * topology.js - Agent topology model and structural assertions
 *
 * Pure functions for building topology models from node arrays and
 * running structural assertions (span-of-control, etc.) against them.
 *
 * v1 supports strict tree topologies only. DAGs are rejected with a clear error.
 * Foundation for AQA-2 (coordination overhead) and AQA-3 (death dividend verification).
 */

// ─── Build Topology Model ─────────────────────────────────────────────────────

/**
 * Validate and index a nodes array into a traversable topology model.
 *
 * @param {Array} nodes - array of { id, role?, model?, parentId, meta? }
 * @returns {{ nodeMap, childrenOf, roots, metrics }} or throws with structured error
 */
export function buildTopologyModel(nodes) {
  if (!Array.isArray(nodes)) {
    throw new TopologyError('nodes must be an array');
  }

  // Handle empty topology
  if (nodes.length === 0) {
    return {
      nodeMap: new Map(),
      childrenOf: new Map(),
      roots: [],
      metrics: { nodeCount: 0, maxDepth: 0, maxBreadth: 0, maxSpan: 0, spanMap: {} },
    };
  }

  // Build nodeMap and check for duplicate IDs
  const nodeMap = new Map();
  for (const node of nodes) {
    if (!node.id) throw new TopologyError(`Node missing required "id" field: ${JSON.stringify(node)}`);
    if (nodeMap.has(node.id)) throw new TopologyError(`Duplicate node id: "${node.id}"`);
    nodeMap.set(node.id, node);
  }

  // Validate parentId references and detect DAGs (multiple parents)
  const childrenOf = new Map();
  const roots = [];
  const childParentMap = new Map(); // track parent per child for DAG detection

  for (const node of nodes) {
    if (node.parentId === null || node.parentId === undefined) {
      roots.push(node);
    } else {
      if (!nodeMap.has(node.parentId)) {
        throw new TopologyError(`Node "${node.id}" references nonexistent parent "${node.parentId}"`);
      }
      // DAG detection: check if this node already has a parent assigned
      if (childParentMap.has(node.id)) {
        throw new TopologyError(
          `Node "${node.id}" has multiple parents — v1 supports tree topologies only. DAG support planned for AQA-4.`
        );
      }
      childParentMap.set(node.id, node.parentId);

      if (!childrenOf.has(node.parentId)) childrenOf.set(node.parentId, []);
      childrenOf.get(node.parentId).push(node);
    }
  }

  if (roots.length === 0) {
    throw new TopologyError('No root nodes found (all nodes have a parentId). Possible cycle.');
  }

  // Cycle detection via BFS from roots — all reachable nodes should equal total nodes
  const visited = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current.id)) {
      throw new TopologyError(`Cycle detected at node "${current.id}"`);
    }
    visited.add(current.id);
    const children = childrenOf.get(current.id) || [];
    queue.push(...children);
  }

  if (visited.size !== nodes.length) {
    const orphans = nodes.filter(n => !visited.has(n.id)).map(n => n.id);
    throw new TopologyError(
      `Unreachable nodes detected (possible cycle or disconnected graph): ${orphans.join(', ')}`
    );
  }

  // Compute metrics
  const spanMap = {};
  for (const [parentId, children] of childrenOf.entries()) {
    spanMap[parentId] = children.length;
  }

  const maxSpan = Object.values(spanMap).length > 0
    ? Math.max(...Object.values(spanMap))
    : 0;

  // BFS for depth and breadth
  let maxDepth = 0;
  let maxBreadth = 0;
  const depthQueue = roots.map(r => ({ node: r, depth: 1 }));
  const depthLevels = new Map(); // depth → count

  while (depthQueue.length > 0) {
    const { node, depth } = depthQueue.shift();
    if (depth > maxDepth) maxDepth = depth;
    depthLevels.set(depth, (depthLevels.get(depth) || 0) + 1);

    const children = childrenOf.get(node.id) || [];
    for (const child of children) {
      depthQueue.push({ node: child, depth: depth + 1 });
    }
  }

  for (const count of depthLevels.values()) {
    if (count > maxBreadth) maxBreadth = count;
  }

  return {
    nodeMap,
    childrenOf,
    roots,
    metrics: {
      nodeCount: nodes.length,
      maxDepth,
      maxBreadth,
      maxSpan,
      spanMap,
    },
  };
}

// ─── Span-of-Control Assertion ────────────────────────────────────────────────

/**
 * Assert that no supervisor in the topology exceeds span-of-control thresholds.
 *
 * Research basis: ICS optimum 5 (range 3-7), Google/MIT plateau at 4 agents,
 * jazz ensemble optimum 4-5.
 *
 * @param {Object} topologyModel - output of buildTopologyModel()
 * @param {Object} params - { warnThreshold: 5, failThreshold: 7 }
 * @param {Object} opts - { id, name } for the verdict
 * @returns {Object} standard verdict { assertionId, name, status, value, message, meta }
 */
export function assertSpanOfControl(topologyModel, params = {}, opts = {}) {
  const { warnThreshold = 5, failThreshold = 7 } = params;
  const { id = 'span-of-control', name = 'Span of control within safe range' } = opts;
  const { metrics, spanMap, nodeMap } = topologyModel;

  const violations = [];
  const supervisors = [];

  for (const [nodeId, span] of Object.entries(metrics.spanMap)) {
    if (span > failThreshold) {
      violations.push({ nodeId, span, level: 'fail' });
      supervisors.push({ id: nodeId, span, status: 'fail' });
    } else if (span > warnThreshold) {
      violations.push({ nodeId, span, level: 'warn' });
      supervisors.push({ id: nodeId, span, status: 'warn' });
    } else {
      supervisors.push({ id: nodeId, span, status: 'pass' });
    }
  }

  // Determine overall status
  let status = 'pass';
  if (violations.some(v => v.level === 'fail')) {
    status = 'fail';
  } else if (violations.some(v => v.level === 'warn')) {
    status = 'warn';
  }

  // Build message
  let message;
  if (status === 'pass') {
    message = `All supervisors within safe range (≤${failThreshold} subordinates)`;
  } else {
    const parts = violations.map(v => {
      const node = nodeMap.get(v.nodeId);
      const role = node?.role ? ` (${node.role})` : '';
      return `"${v.nodeId}"${role} has ${v.span} subordinates — elevated coordination risk (arXiv:2512.08296)`;
    });
    message = parts.join('; ');
  }

  return {
    assertionId: id,
    name,
    status,
    value: `${metrics.nodeCount} nodes, depth ${metrics.maxDepth}, max span ${metrics.maxSpan}`,
    message,
    meta: {
      topologyMetrics: {
        nodeCount: metrics.nodeCount,
        maxDepth: metrics.maxDepth,
        maxBreadth: metrics.maxBreadth,
        maxSpan: metrics.maxSpan,
      },
      supervisors,
      violations,
      spanMap: metrics.spanMap,
    },
  };
}

// ─── Error Class ──────────────────────────────────────────────────────────────

export class TopologyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TopologyError';
  }
}
