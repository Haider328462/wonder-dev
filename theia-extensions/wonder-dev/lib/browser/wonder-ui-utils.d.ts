/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { WorkspaceService } from '@theia/workspace/lib/browser';
/** Filesystem paths of all workspace roots, in workspace order. */
export declare function readWorkspaceRoots(workspaceService: WorkspaceService): string[];
/** Path of `absolute` relative to `root`, or `undefined` when it is outside the root. */
export declare function relativeToRoot(root: string, absolute: string): string | undefined;
/**
 * React hook that tracks all workspace root paths. Widgets key their panels by the selected
 * root so switching folders (or roots in a multi-root workspace) resets engine-bound state.
 */
export declare function useWorkspaceRoots(workspaceService: WorkspaceService): string[];
/**
 * Tracks a user-picked root within a list of workspace roots. Falls back to the first root
 * when nothing is picked or the pick leaves the workspace; `pick` is stable across renders.
 */
export declare function usePickedRoot(roots: string[]): {
    root: string | undefined;
    pick: (root: string) => void;
};
export declare function describeError(error: unknown): string;
/** Copy text to the system clipboard, falling back to a hidden textarea when needed. */
export declare function copyToClipboard(text: string): Promise<boolean>;
//# sourceMappingURL=wonder-ui-utils.d.ts.map