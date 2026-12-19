/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as React from '@theia/core/shared/react';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { WonderError } from '../common/wonder-protocol.js';

/** Filesystem paths of all workspace roots, in workspace order. */
export function readWorkspaceRoots(workspaceService: WorkspaceService): string[] {
    try {
        const roots = workspaceService.tryGetRoots();
        if (!roots || roots.length === 0) {
            return [];
        }
        return roots.filter(root => root.isDirectory !== false).map(root => root.resource.path.fsPath());
    } catch {
        return [];
    }
}

/** Path of `absolute` relative to `root`, or `undefined` when it is outside the root. */
export function relativeToRoot(root: string, absolute: string): string | undefined {
    const cleanRoot = root.length > 1 && root.endsWith('/') ? root.slice(0, -1) : root;
    const cleanAbs = absolute.length > 1 && absolute.endsWith('/') ? absolute.slice(0, -1) : absolute;
    if (cleanAbs === cleanRoot) {
        return '';
    }
    const prefix = cleanRoot.endsWith('/') ? cleanRoot : `${cleanRoot}/`;
    if (!cleanAbs.startsWith(prefix)) {
        return undefined;
    }
    return cleanAbs.slice(prefix.length);
}

/**
 * React hook that tracks all workspace root paths. Widgets key their panels by the selected
 * root so switching folders (or roots in a multi-root workspace) resets engine-bound state.
 */
export function useWorkspaceRoots(workspaceService: WorkspaceService): string[] {
    const [roots, setRoots] = React.useState<string[]>(() => readWorkspaceRoots(workspaceService));
    React.useEffect(() => {
        let disposed = false;
        const update = (): void => {
            if (!disposed) {
                setRoots(readWorkspaceRoots(workspaceService));
            }
        };
        const onRoots = workspaceService.onWorkspaceChanged(update);
        const onLocation = workspaceService.onWorkspaceLocationChanged(update);
        update();
        void workspaceService.ready.then(update, () => undefined);
        return () => {
            disposed = true;
            onRoots.dispose();
            onLocation.dispose();
        };
    }, [workspaceService]);
    return roots;
}

/**
 * Tracks a user-picked root within a list of workspace roots. Falls back to the first root
 * when nothing is picked or the pick leaves the workspace; `pick` is stable across renders.
 */
export function usePickedRoot(roots: string[]): { root: string | undefined; pick: (root: string) => void } {
    const [picked, setPicked] = React.useState<string | undefined>(undefined);
    React.useEffect(() => {
        if (picked !== undefined && !roots.includes(picked)) {
            setPicked(undefined);
        }
    }, [picked, roots]);
    const root = picked !== undefined && roots.includes(picked) ? picked : roots[0];
    return { root, pick: setPicked };
}

export function describeError(error: unknown): string {
    if (error instanceof WonderError) {
        return error.message;
    }
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

/** Copy text to the system clipboard, falling back to a hidden textarea when needed. */
export async function copyToClipboard(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // Fall through to the legacy path (Electron may reject when the window is unfocused).
    }
    try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        textarea.remove();
        return ok;
    } catch {
        return false;
    }
}
