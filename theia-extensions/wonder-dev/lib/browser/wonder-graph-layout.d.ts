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
 * Deterministic tree/radial layout ported from the Phase 1 Atlas view. Pure function:
 * no DOM access, so it can be unit tested independently of the canvas widget.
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