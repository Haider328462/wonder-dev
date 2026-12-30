/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
export type WonderSidebarView = 'overview' | 'accounts' | 'git';
/**
 * Tiny shared state for the Wonder left sidebar. The sidebar widget renders the
 * active view; commands (for example the Accounts status bar item) can ask the
 * sidebar to open on a specific view before revealing it.
 */
export declare class WonderSidebarService {
    protected view: WonderSidebarView;
    protected readonly listeners: Set<(view: WonderSidebarView) => void>;
    getView(): WonderSidebarView;
    setView(view: WonderSidebarView): void;
    onViewChanged(listener: (view: WonderSidebarView) => void): () => void;
}
//# sourceMappingURL=wonder-sidebar-service.d.ts.map