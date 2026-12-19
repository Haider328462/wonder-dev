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
const RING_SPACING = 150;

/**
 * Deterministic tree/radial layout ported from the Phase 1 Atlas view. Pure function:
 * no DOM access, so it can be unit tested independently of the canvas widget.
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

    if (mode === 'radial') {
        const place = (node: LayoutNode, depth: number, a0: number, a1: number): void => {
            const angle = (a0 + a1) / 2;
            node.x = Math.cos(angle) * depth * RING_SPACING;
            node.y = Math.sin(angle) * depth * RING_SPACING;
            let cursor = a0;
            for (const kid of node.kids) {
                const span = (a1 - a0) * (kid.w / Math.max(1, node.w));
                place(kid, depth + 1, cursor, cursor + span);
                cursor += span;
            }
        };
        place(root, 0, -Math.PI / 2, Math.PI * 1.5 - 0.0001);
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
    collect(root);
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
