/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { GraphViewDto, LayoutMode, NodeDto, SearchHitDto } from '../common/wonder-protocol.js';

/** Graph node enriched with tree links and deterministic layout coordinates. */
export interface LayoutNode extends NodeDto {
    kids: LayoutNode[];
    parentNode: LayoutNode | null;
    /** Layout weight: number of leaves in this subtree. */
    w: number;
    x: number;
    y: number;
}

export interface GraphLayout {
    byId: Map<string, LayoutNode>;
    root: LayoutNode;
    /** Nodes reachable from the focus node, in depth-first pre-order. */
    nodes: LayoutNode[];
}

const COLUMN_WIDTH = 230;
const ROW_HEIGHT = 26;

/* -------------------------------------------------------------------------- */
/* Obsidian-style force layout (radial mode)                                  */
/* -------------------------------------------------------------------------- */

// Forces roughly match Obsidian's graph settings: a soft center pull, strong repulsion
// between all nodes, spring links between connected nodes and a collision radius so
// circles stay readable. All constants are deterministic so layouts are reproducible.
const FORCE_LINK_DISTANCE = 60;
const FORCE_LINK_STRENGTH = 1.0;
const FORCE_REPEL = 30000;
const FORCE_CENTER = 0.003;
const FORCE_VELOCITY_DECAY = 0.6;
const FORCE_ALPHA_DECAY = 0.981;
const FORCE_ALPHA_MIN = 0.004;
const FORCE_MAX_VELOCITY = 70;
const FORCE_THETA = 0.86;
const FORCE_MAX_QUAD_DEPTH = 22;

interface SimNode {
    node: LayoutNode;
    x: number;
    y: number;
    vx: number;
    vy: number;
    r: number;
    fixed: boolean;
}

interface SimLink {
    a: SimNode;
    b: SimNode;
}

interface Quad {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    mass: number;
    sumX: number;
    sumY: number;
    leaf: SimNode | null;
    children: Quad[] | null;
}

function makeQuad(x0: number, y0: number, x1: number, y1: number): Quad {
    return { x0, y0, x1, y1, mass: 0, sumX: 0, sumY: 0, leaf: null, children: null };
}

function quadChildFor(q: Quad, n: SimNode): Quad {
    const mx = (q.x0 + q.x1) / 2;
    const my = (q.y0 + q.y1) / 2;
    const right = n.x >= mx;
    const bottom = n.y >= my;
    const children = q.children!;
    if (right && bottom) {
        return children[3];
    }
    if (right) {
        return children[1];
    }
    if (bottom) {
        return children[2];
    }
    return children[0];
}

function quadAdd(q: Quad, n: SimNode, depth: number): void {
    if (q.children === null) {
        if (q.leaf === null) {
            q.leaf = n;
            q.mass = 1;
            q.sumX = n.x;
            q.sumY = n.y;
            return;
        }
        if (depth >= FORCE_MAX_QUAD_DEPTH) {
            q.mass += 1;
            q.sumX += n.x;
            q.sumY += n.y;
            return;
        }
        const old = q.leaf;
        const mx = (q.x0 + q.x1) / 2;
        const my = (q.y0 + q.y1) / 2;
        q.leaf = null;
        q.children = [
            makeQuad(q.x0, q.y0, mx, my),
            makeQuad(mx, q.y0, q.x1, my),
            makeQuad(q.x0, my, mx, q.y1),
            makeQuad(mx, my, q.x1, q.y1)
        ];
        q.mass = 0;
        q.sumX = 0;
        q.sumY = 0;
        quadAdd(quadChildFor(q, old), old, depth + 1);
        quadAdd(quadChildFor(q, n), n, depth + 1);
        for (const child of q.children) {
            q.mass += child.mass;
            q.sumX += child.sumX;
            q.sumY += child.sumY;
        }
        return;
    }
    quadAdd(quadChildFor(q, n), n, depth + 1);
    q.mass += 1;
    q.sumX += n.x;
    q.sumY += n.y;
}

function quadRepel(q: Quad, n: SimNode, alpha: number, theta2: number): void {
    if (q.mass === 0) {
        return;
    }
    if (q.children === null && q.leaf === n) {
        return;
    }
    const cx = q.sumX / q.mass;
    const cy = q.sumY / q.mass;
    const dx = cx - n.x;
    const dy = cy - n.y;
    const d2 = dx * dx + dy * dy;
    const size = Math.max(q.x1 - q.x0, q.y1 - q.y0);
    if (q.children === null || size * size < theta2 * d2) {
        if (d2 < 0.0001) {
            return;
        }
        const dist = Math.sqrt(d2);
        const force = (FORCE_REPEL * alpha * q.mass) / Math.max(d2, 25);
        n.vx -= (dx / dist) * force;
        n.vy -= (dy / dist) * force;
        return;
    }
    for (const child of q.children) {
        quadRepel(child, n, alpha, theta2);
    }
}

/**
 * Interactive force simulation used by the radial (Obsidian-style) graph view.
 * Positions live on the LayoutNode objects (`x`, `y`) so the canvas renderer and
 * hit testing read the latest coordinates directly. Deterministic for a given layout.
 */
export class ForceSimulation {
    private readonly simNodes: SimNode[];
    private readonly byNode = new Map<LayoutNode, SimNode>();
    private readonly links: SimLink[] = [];
    private alpha: number;
    private pinned: SimNode | null = null;

    constructor(layout: GraphLayout, alpha = 1) {
        this.alpha = alpha;
        this.simNodes = layout.nodes.map(node => {
            const sim: SimNode = {
                node,
                x: node.x,
                y: node.y,
                vx: 0,
                vy: 0,
                r: nodeRadius(node),
                fixed: false
            };
            this.byNode.set(node, sim);
            return sim;
        });
        for (const node of layout.nodes) {
            if (!node.parentNode) {
                continue;
            }
            const a = this.byNode.get(node.parentNode);
            const b = this.byNode.get(node);
            if (a && b) {
                this.links.push({ a, b });
            }
        }
    }

    get running(): boolean {
        return this.alpha > FORCE_ALPHA_MIN;
    }

    get energy(): number {
        return this.alpha;
    }

    /** Pin a node at (x, y) in world space; pass null to release the pin. */
    pin(node: LayoutNode | null, x?: number, y?: number): void {
        if (this.pinned) {
            this.pinned.fixed = false;
            this.pinned.vx = 0;
            this.pinned.vy = 0;
        }
        this.pinned = null;
        if (!node) {
            return;
        }
        const sim = this.byNode.get(node);
        if (!sim) {
            return;
        }
        sim.fixed = true;
        if (typeof x === 'number' && typeof y === 'number') {
            sim.x = x;
            sim.y = y;
            sim.node.x = x;
            sim.node.y = y;
        }
        sim.vx = 0;
        sim.vy = 0;
        this.pinned = sim;
    }

    /** Wake the simulation up after a drag or layout change. */
    reheat(value = 0.65): void {
        this.alpha = Math.max(this.alpha, value);
    }

    stop(): void {
        this.alpha = 0;
    }

    tick(iterations = 1): void {
        for (let i = 0; i < iterations; i++) {
            if (!this.running) {
                return;
            }
            this.step();
        }
    }

    private step(): void {
        this.alpha *= FORCE_ALPHA_DECAY;
        const alpha = this.alpha;
        if (alpha < FORCE_ALPHA_MIN) {
            this.alpha = 0;
            return;
        }
        // Soft gravity toward the origin keeps disconnected parts on screen.
        for (const s of this.simNodes) {
            if (s.fixed) {
                s.vx = 0;
                s.vy = 0;
                continue;
            }
            s.vx -= s.x * FORCE_CENTER * alpha;
            s.vy -= s.y * FORCE_CENTER * alpha;
        }
        // Spring links along containment edges.
        for (const link of this.links) {
            const dx = link.b.x - link.a.x;
            const dy = link.b.y - link.a.y;
            const dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
            const k = ((dist - FORCE_LINK_DISTANCE) / dist) * FORCE_LINK_STRENGTH * alpha;
            if (!link.a.fixed) {
                link.a.vx += dx * k;
                link.a.vy += dy * k;
            }
            if (!link.b.fixed) {
                link.b.vx -= dx * k;
                link.b.vy -= dy * k;
            }
        }
        // Barnes-Hut many-body repulsion (n log n per tick).
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const s of this.simNodes) {
            if (s.x < minX) { minX = s.x; }
            if (s.y < minY) { minY = s.y; }
            if (s.x > maxX) { maxX = s.x; }
            if (s.y > maxY) { maxY = s.y; }
        }
        if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
            return;
        }
        const pad = 1;
        const root = makeQuad(minX - pad, minY - pad, maxX + pad, maxY + pad);
        for (const s of this.simNodes) {
            quadAdd(root, s, 0);
        }
        const theta2 = FORCE_THETA * FORCE_THETA;
        for (const s of this.simNodes) {
            if (!s.fixed) {
                quadRepel(root, s, alpha, theta2);
            }
        }
        // Light collision pass keeps node circles from overlapping at rest.
        this.applyCollision();
        // Integrate velocities (Verlet-like damping).
        for (const s of this.simNodes) {
            if (s.fixed) {
                s.node.x = s.x;
                s.node.y = s.y;
                continue;
            }
            const speed = Math.sqrt(s.vx * s.vx + s.vy * s.vy);
            if (speed > FORCE_MAX_VELOCITY) {
                const scale = FORCE_MAX_VELOCITY / speed;
                s.vx *= scale;
                s.vy *= scale;
            }
            s.vx *= FORCE_VELOCITY_DECAY;
            s.vy *= FORCE_VELOCITY_DECAY;
            s.x += s.vx;
            s.y += s.vy;
            s.node.x = s.x;
            s.node.y = s.y;
        }
    }

    private applyCollision(): void {
        if (this.simNodes.length > 5000) {
            return;
        }
        const cell = 30;
        const grid = new Map<string, SimNode[]>();
        for (const s of this.simNodes) {
            const key = `${Math.floor(s.x / cell)}:${Math.floor(s.y / cell)}`;
            const bucket = grid.get(key);
            if (bucket) {
                bucket.push(s);
            } else {
                grid.set(key, [s]);
            }
        }
        for (const s of this.simNodes) {
            if (s.fixed) {
                continue;
            }
            const gx = Math.floor(s.x / cell);
            const gy = Math.floor(s.y / cell);
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const bucket = grid.get(`${gx + dx}:${gy + dy}`);
                    if (!bucket) {
                        continue;
                    }
                    for (const other of bucket) {
                        if (other === s) {
                            continue;
                        }
                        const ddx = s.x - other.x;
                        const ddy = s.y - other.y;
                        const dist = Math.sqrt(ddx * ddx + ddy * ddy) || 0.001;
                        const minDist = s.r + other.r + 6;
                        if (dist < minDist) {
                            const push = ((minDist - dist) / dist) * 0.35;
                            s.vx += ddx * push;
                            s.vy += ddy * push;
                        }
                    }
                }
            }
        }
    }
}

/** Obsidian-style node radius: bigger for higher-degree nodes, capped for readability. */
export function nodeRadius(node: Pick<LayoutNode, 'kind' | 'kids' | 'parentNode'>): number {
    const degree = node.kids.length + (node.parentNode ? 1 : 0);
    const base = node.kind === 'workspace' ? 9 : node.kind === 'directory' ? 5.5 : 4.5;
    return Math.min(16, base + Math.sqrt(degree) * 1.25);
}

/** Undirected neighbours of a node (parent + children). */
export function neighborsOf(node: LayoutNode): Set<LayoutNode> {
    const out = new Set<LayoutNode>();
    if (node.parentNode) {
        out.add(node.parentNode);
    }
    for (const kid of node.kids) {
        out.add(kid);
    }
    return out;
}

/**
 * Deterministic tree/radial layout ported from the Phase 1 Atlas view. Pure function:
 * no DOM access, so it can be unit tested independently of the canvas widget.
 *
 * - `tree`: tidy left-to-right tree (columns by depth, rows by leaf weight).
 * - `radial`: Obsidian-style force-directed graph. Nodes start on a golden-angle
 *   spiral and relax under repulsion, spring links, gravity and collision so the
 *   result looks like Obsidian's graph view rather than fixed rings.
 */
export function buildLayout(view: GraphViewDto, mode: LayoutMode): GraphLayout | null {
    if (!view || !Array.isArray(view.nodes) || view.nodes.length === 0) {
        return null;
    }
    const byId = new Map<string, LayoutNode>();
    for (const node of view.nodes) {
        byId.set(node.id, { ...node, kids: [], parentNode: null, w: 0, x: 0, y: 0 });
    }
    for (const edge of view.edges || []) {
        const parent = byId.get(edge.from);
        const child = byId.get(edge.to);
        if (parent && child && parent !== child && !child.parentNode) {
            parent.kids.push(child);
            child.parentNode = parent;
        }
    }
    const root = byId.get(view.focus) ?? view.nodes.map(n => byId.get(n.id)).find((n): n is LayoutNode => !!n && !n.parentNode) ?? byId.values().next().value;
    if (!root) {
        return null;
    }
    // Break any accidental cycles so recursion always terminates on malformed input.
    const seen = new Set<LayoutNode>();
    const clean = (node: LayoutNode): void => {
        if (seen.has(node)) {
            return;
        }
        seen.add(node);
        node.kids = node.kids.filter(kid => !seen.has(kid));
        for (const kid of node.kids) {
            clean(kid);
        }
    };
    clean(root);

    const weigh = (node: LayoutNode): number => {
        node.w = node.kids.length > 0 ? node.kids.reduce((sum, kid) => sum + weigh(kid), 0) : 1;
        return node.w;
    };
    weigh(root);

    const nodes: LayoutNode[] = [];
    const collect = (node: LayoutNode): void => {
        nodes.push(node);
        for (const kid of node.kids) {
            collect(kid);
        }
    };
    collect(root);

    if (mode === 'radial') {
        // Golden-angle spiral start: evenly spread, deterministic and cheap for deep trees.
        const golden = Math.PI * (3 - Math.sqrt(5));
        root.x = 0;
        root.y = 0;
        for (let i = 1; i < nodes.length; i++) {
            const node = nodes[i];
            const jitter = ((node.seed ?? 0) % 360) * (Math.PI / 180) * 0.02;
            const angle = i * golden + jitter;
            const radius = 24 * Math.sqrt(i);
            node.x = Math.cos(angle) * radius;
            node.y = Math.sin(angle) * radius;
        }
        const sim = new ForceSimulation({ byId, root, nodes });
        const ticks = nodes.length <= 300 ? 280 : nodes.length <= 1200 ? 190 : nodes.length <= 4000 ? 120 : 70;
        sim.tick(ticks);
        sim.stop();
    } else {
        const place = (node: LayoutNode, depth: number, start: number): void => {
            node.x = depth * COLUMN_WIDTH;
            node.y = (start + node.w / 2) * ROW_HEIGHT;
            let cursor = start;
            for (const kid of node.kids) {
                place(kid, depth + 1, cursor);
                cursor += kid.w;
            }
        };
        place(root, 0, 0);
    }
    return { byId, root, nodes };
}

/** Stable hue (0..359) derived from a file extension, used for file node colors. */
export function hueFor(ext: string | null | undefined): number {
    let x = 7;
    for (const ch of ext || '') {
        x = (x * 31 + ch.charCodeAt(0)) % 360;
    }
    return x;
}

export function fmtBytes(n: number): string {
    if (!Number.isFinite(n) || n < 0) {
        return '—';
    }
    if (n < 1024) {
        return `${n} B`;
    }
    if (n < 1048576) {
        return `${(n / 1024).toFixed(1)} KiB`;
    }
    if (n < 1073741824) {
        return `${(n / 1048576).toFixed(1)} MiB`;
    }
    return `${(n / 1073741824).toFixed(2)} GiB`;
}

export function fmtTime(ms: number | null | undefined): string {
    if (!ms) {
        return '—';
    }
    try {
        return new Date(ms).toLocaleTimeString();
    } catch {
        return '—';
    }
}

export function fmtDateTime(ms: number | null | undefined): string {
    if (!ms) {
        return '—';
    }
    try {
        return new Date(ms * 1000).toLocaleString();
    } catch {
        return '—';
    }
}

/** Parent directory of a workspace-relative path (`''` for root-level entries). */
export function parentRel(rel: string): string {
    if (!rel) {
        return '';
    }
    const index = rel.lastIndexOf('/');
    return index > 0 ? rel.slice(0, index) : '';
}

/** Directory to focus when navigating to a search hit or node. */
export function dirForNode(node: Pick<NodeDto, 'kind' | 'relPath'>): string {
    if (node.kind === 'directory' || node.kind === 'workspace') {
        return node.relPath;
    }
    return parentRel(node.relPath);
}

export function dirForHit(hit: Pick<SearchHitDto, 'kind' | 'rel'>): string {
    if (hit.kind === 'directory' || hit.kind === 'workspace') {
        return hit.rel;
    }
    return parentRel(hit.rel);
}

/** Join a canonical workspace root and a relative graph path (POSIX separators). */
export function joinRoot(root: string, rel: string): string {
    if (!rel) {
        return root;
    }
    return root.endsWith('/') ? `${root}${rel}` : `${root}/${rel}`;
}

/** Format a workspace-relative path for display (`/` for the root). */
export function displayRel(rel: string): string {
    return rel ? `/${rel}` : '/';
}
