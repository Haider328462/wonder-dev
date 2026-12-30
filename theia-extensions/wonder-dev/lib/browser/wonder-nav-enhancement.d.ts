/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
/**
 * Adds accessible labels, roving tabindex, arrow-key navigation and keyboard
 * activation to the left activity bar. The bar is rendered by Theia's
 * SideTabBar; this enhancement only augments DOM semantics and never moves
 * tabs, so Theia's own click/drag/visibility handling stays intact.
 */
export declare class WonderNavContribution implements FrontendApplicationContribution {
    protected bodyObserver: MutationObserver | undefined;
    protected containerObserver: MutationObserver | undefined;
    protected observedContainer: HTMLElement | undefined;
    protected scheduled: boolean;
    protected disposed: boolean;
    /** Tab that should keep keyboard focus while Theia activates its view. */
    protected pendingFocus: HTMLElement | undefined;
    protected pendingFocusTimer: number | undefined;
    onStart(): void;
    onStop(): void;
    protected schedule(): void;
    protected enhance(): void;
    protected setAttr(element: HTMLElement, name: string, value: string): void;
    protected allTabs(): HTMLElement[];
    protected visibleTabs(): HTMLElement[];
    protected readonly onKeyDown: (event: KeyboardEvent) => void;
    /**
     * Keep keyboard focus on the tab while its view container activates. Theia
     * focuses the newly activated widget (for example, the Explorer tree) on a
     * later tick, which would otherwise drop focus out of the tab list after
     * one arrow press.
     */
    protected retainFocus(tab: HTMLElement): void;
    protected clearPendingFocus(): void;
    protected readonly onDocumentFocusIn: (event: FocusEvent) => void;
    protected readonly onDocumentPointerDown: () => void;
    protected activateTab(tab: HTMLElement): void;
}
//# sourceMappingURL=wonder-nav-enhancement.d.ts.map