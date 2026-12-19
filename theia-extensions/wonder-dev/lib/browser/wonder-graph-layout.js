/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
const COLUMN_WIDTH = 230;
const ROW_HEIGHT = 26;
const RING_SPACING = 150;
/**
 * Deterministic tree/radial layout ported from the Phase 1 Atlas view. Pure function:
 * no DOM access, so it can be unit tested independently of the canvas widget.
 */
export function buildLayout(view, mode) {
    var _a, _b;
    if (!view || !Array.isArray(view.nodes) || view.nodes.length === 0) {
        return null;
    }
    const byId = new Map();
    for (const node of view.nodes) {
        byId.set(node.id, Object.assign(Object.assign({}, node), { kids: [], parentNode: null, w: 0, x: 0, y: 0 }));
    }
    for (const edge of view.edges || []) {
        const parent = byId.get(edge.from);
        const child = byId.get(edge.to);
        if (parent && child && parent !== child && !child.parentNode) {
            parent.kids.push(child);
            child.parentNode = parent;
        }
    }
    const root = (_b = (_a = byId.get(view.focus)) !== null && _a !== void 0 ? _a : view.nodes.map(n => byId.get(n.id)).find((n) => !!n && !n.parentNode)) !== null && _b !== void 0 ? _b : byId.values().next().value;
    if (!root) {
        return null;
    }
    // Break any accidental cycles so recursion always terminates on malformed input.
    const seen = new Set();
    const clean = (node) => {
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
    const weigh = (node) => {
        node.w = node.kids.length > 0 ? node.kids.reduce((sum, kid) => sum + weigh(kid), 0) : 1;
        return node.w;
    };
    weigh(root);
    const nodes = [];
    const collect = (node) => {
        nodes.push(node);
        for (const kid of node.kids) {
            collect(kid);
        }
    };
    if (mode === 'radial') {
        const place = (node, depth, a0, a1) => {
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
    }
    else {
        const place = (node, depth, start) => {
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
export function hueFor(ext) {
    let x = 7;
    for (const ch of ext || '') {
        x = (x * 31 + ch.charCodeAt(0)) % 360;
    }
    return x;
}
export function fmtBytes(n) {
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
export function fmtTime(ms) {
    if (!ms) {
        return '—';
    }
    try {
        return new Date(ms).toLocaleTimeString();
    }
    catch (_a) {
        return '—';
    }
}
export function fmtDateTime(ms) {
    if (!ms) {
        return '—';
    }
    try {
        return new Date(ms * 1000).toLocaleString();
    }
    catch (_a) {
        return '—';
    }
}
/** Parent directory of a workspace-relative path (`''` for root-level entries). */
export function parentRel(rel) {
    if (!rel) {
        return '';
    }
    const index = rel.lastIndexOf('/');
    return index > 0 ? rel.slice(0, index) : '';
}
/** Directory to focus when navigating to a search hit or node. */
export function dirForNode(node) {
    if (node.kind === 'directory' || node.kind === 'workspace') {
        return node.relPath;
    }
    return parentRel(node.relPath);
}
export function dirForHit(hit) {
    if (hit.kind === 'directory' || hit.kind === 'workspace') {
        return hit.rel;
    }
    return parentRel(hit.rel);
}
/** Join a canonical workspace root and a relative graph path (POSIX separators). */
export function joinRoot(root, rel) {
    if (!rel) {
        return root;
    }
    return root.endsWith('/') ? `${root}${rel}` : `${root}/${rel}`;
}
/** Format a workspace-relative path for display (`/` for the root). */
export function displayRel(rel) {
    return rel ? `/${rel}` : '/';
}
//# sourceMappingURL=wonder-graph-layout.js.map