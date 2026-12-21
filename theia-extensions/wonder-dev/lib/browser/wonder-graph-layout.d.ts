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
/**
 * Interactive force simulation used by the radial (Obsidian-style) graph view.
 * Positions live on the LayoutNode objects (`x`, `y`) so the canvas renderer and
 * hit testing read the latest coordinates directly. Deterministic for a given layout.
 */
export declare class ForceSimulation {
    private readonly simNodes;
    private readonly byNode;
    private readonly links;
    private alpha;
    private pinned;
    constructor(layout: GraphLayout, alpha?: number);
    get running(): boolean;
    get energy(): number;
    /** Pin a node at (x, y) in world space; pass null to release the pin. */
    pin(node: LayoutNode | null, x?: number, y?: number): void;
    /** Wake the simulation up after a drag or layout change. */
    reheat(value?: number): void;
    stop(): void;
    tick(iterations?: number): void;
    private step;
    private applyCollision;
}
/** Obsidian-style node radius: bigger for higher-degree nodes, capped for readability. */
export declare function nodeRadius(node: Pick<LayoutNode, 'kind' | 'kids' | 'parentNode'>): number;
/** Undirected neighbours of a node (parent + children). */
export declare function neighborsOf(node: LayoutNode): Set<LayoutNode>;
/**
 * Deterministic tree/radial layout ported from the Phase 1 Atlas view. Pure function:
 * no DOM access, so it can be unit tested independently of the canvas widget.
 *
 * - `tree`: tidy left-to-right tree (columns by depth, rows by leaf weight).
 * - `radial`: Obsidian-style force-directed graph. Nodes start on a golden-angle
 *   spiral and relax under repulsion, spring links, gravity and collision so the
 *   result looks like Obsidian's graph view rather than fixed rings.
 */
export declare function buildLayout(view: GraphViewDto, mode: LayoutMode): GraphLayout | null;
/** Stable hue (0..359) derived from a file extension, used for file node colors. */
export declare function hueFor(ext: string | null | undefined): number;
export declare function fmtBytes(n: number): string;
export declare function fmtTime(ms: number | null | undefined): string;
export declare function fmtDateTime(ms: number | null | undefined): string;
/** Parent directory of a workspace-relative path (`''` for root-level entries). */
export declare function parentRel(rel: string): string;
/** Directory to focus when navigating to a search hit or node. */
export declare function dirForNode(node: Pick<NodeDto, 'kind' | 'relPath'>): string;
export declare function dirForHit(hit: Pick<SearchHitDto, 'kind' | 'rel'>): string;
/** Join a canonical workspace root and a relative graph path (POSIX separators). */
export declare function joinRoot(root: string, rel: string): string;
/** Format a workspace-relative path for display (`/` for the root). */
export declare function displayRel(rel: string): string;
//# sourceMappingURL=wonder-graph-layout.d.ts.map