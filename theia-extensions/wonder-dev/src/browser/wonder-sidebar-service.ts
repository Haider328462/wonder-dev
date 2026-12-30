/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { injectable } from '@theia/core/shared/inversify';

export type WonderSidebarView = 'overview' | 'accounts' | 'git';

/**
 * Tiny shared state for the Wonder left sidebar. The sidebar widget renders the
 * active view; commands (for example the Accounts status bar item) can ask the
 * sidebar to open on a specific view before revealing it.
 */
@injectable()
export class WonderSidebarService {
    protected view: WonderSidebarView = 'overview';
    protected readonly listeners = new Set<(view: WonderSidebarView) => void>();

    getView(): WonderSidebarView {
        return this.view;
    }

    setView(view: WonderSidebarView): void {
        if (this.view === view) {
            return;
        }
        this.view = view;
        for (const listener of [...this.listeners]) {
            listener(view);
        }
    }

    onViewChanged(listener: (view: WonderSidebarView) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
}
