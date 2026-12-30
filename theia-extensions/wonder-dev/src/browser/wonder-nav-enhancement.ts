/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';

const NAV_LABELS: Record<string, string> = {
    'shell-tab-explorer-view-container': 'Explorer',
    'shell-tab-wonder-container': 'Intelligence Graph',
    'shell-tab-scm-view-container': 'Source Control',
    'shell-tab-search-view-container': 'Search',
    'shell-tab-vsx-extensions-view-container': 'Extensions'
};

/**
 * Adds accessible labels, roving tabindex, arrow-key navigation and keyboard
 * activation to the left activity bar. The bar is rendered by Theia's
 * SideTabBar; this enhancement only augments DOM semantics and never moves
 * tabs, so Theia's own click/drag/visibility handling stays intact.
 */
@injectable()
export class WonderNavContribution implements FrontendApplicationContribution {
    protected bodyObserver: MutationObserver | undefined;
    protected containerObserver: MutationObserver | undefined;
    protected observedContainer: HTMLElement | undefined;
    protected scheduled = false;
    protected disposed = false;
    /** Tab that should keep keyboard focus while Theia activates its view. */
    protected pendingFocus: HTMLElement | undefined;
    protected pendingFocusTimer: number | undefined;

    onStart(): void {
        this.bodyObserver = new MutationObserver(() => this.schedule());
        this.bodyObserver.observe(document.body, { childList: true, subtree: true });
        document.addEventListener('focusin', this.onDocumentFocusIn, true);
        document.addEventListener('pointerdown', this.onDocumentPointerDown, true);
        this.schedule();
    }

    onStop(): void {
        this.disposed = true;
        this.clearPendingFocus();
        this.bodyObserver?.disconnect();
        this.containerObserver?.disconnect();
        this.observedContainer?.removeEventListener('keydown', this.onKeyDown, true);
        document.removeEventListener('focusin', this.onDocumentFocusIn, true);
        document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
        this.bodyObserver = undefined;
        this.containerObserver = undefined;
        this.observedContainer = undefined;
    }

    protected schedule(): void {
        if (this.scheduled || this.disposed) {
            return;
        }
        this.scheduled = true;
        window.requestAnimationFrame(() => {
            this.scheduled = false;
            if (!this.disposed) {
                this.enhance();
            }
        });
    }

    protected enhance(): void {
        const bar = document.querySelector<HTMLElement>('.theia-app-left');
        const container = bar?.closest<HTMLElement>('.theia-app-sidebar-container') ?? undefined;
        if (!container) {
            return;
        }
        if (this.observedContainer !== container) {
            this.containerObserver?.disconnect();
            this.observedContainer?.removeEventListener('keydown', this.onKeyDown, true);
            this.observedContainer = container;
            container.addEventListener('keydown', this.onKeyDown, true);
            this.containerObserver = new MutationObserver(() => this.schedule());
            this.containerObserver.observe(container, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['class']
            });
        }

        const tabs = this.allTabs();
        const current = tabs.find(tab => tab.classList.contains('lm-mod-current') && tab.offsetParent !== null);
        for (const tab of tabs) {
            const visible = tab.offsetParent !== null;
            const label = NAV_LABELS[tab.id] ?? tab.querySelector('.lm-TabBar-tabLabel')?.textContent?.trim() ?? 'View';
            this.setAttr(tab, 'role', 'tab');
            this.setAttr(tab, 'aria-label', label);
            this.setAttr(tab, 'aria-selected', visible && tab === current ? 'true' : 'false');
            if (!visible) {
                this.setAttr(tab, 'tabindex', '-1');
                this.setAttr(tab, 'aria-hidden', 'true');
            } else {
                tab.removeAttribute('aria-hidden');
                this.setAttr(tab, 'tabindex', current ? (tab === current ? '0' : '-1') : (tab === this.visibleTabs()[0] ? '0' : '-1'));
            }
        }

        const list = bar?.querySelector<HTMLElement>('.lm-TabBar-content');
        if (list) {
            this.setAttr(list, 'role', 'tablist');
            this.setAttr(list, 'aria-orientation', 'vertical');
            this.setAttr(list, 'aria-label', 'Main navigation');
        }

        for (const item of Array.from(container.querySelectorAll<HTMLElement>('.theia-sidebar-menu-item'))) {
            const icon = item.querySelector<HTMLElement>('i');
            const label = icon?.classList.contains('codicon-settings-gear') ? 'Settings' : 'View menu';
            this.setAttr(item, 'role', 'button');
            this.setAttr(item, 'aria-label', label);
            this.setAttr(item, 'aria-haspopup', 'menu');
            this.setAttr(item, 'tabindex', '0');
        }
    }

    protected setAttr(element: HTMLElement, name: string, value: string): void {
        if (element.getAttribute(name) !== value) {
            element.setAttribute(name, value);
        }
    }

    protected allTabs(): HTMLElement[] {
        const container = this.observedContainer;
        if (!container) {
            return [];
        }
        return Array.from(container.querySelectorAll<HTMLElement>('.theia-app-left .lm-TabBar-content > .lm-TabBar-tab'));
    }

    protected visibleTabs(): HTMLElement[] {
        return this.allTabs()
            .filter(tab => tab.offsetParent !== null)
            .sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return ra.top - rb.top || ra.left - rb.left;
            });
    }

    protected readonly onKeyDown = (event: KeyboardEvent): void => {
        const target = event.target instanceof HTMLElement ? event.target : undefined;
        const container = this.observedContainer;
        if (!target || !container) {
            return;
        }
        const menuItem = target.closest<HTMLElement>('.theia-sidebar-menu-item');
        if (menuItem && container.contains(menuItem)) {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                menuItem.click();
            }
            return;
        }
        const tab = target.closest<HTMLElement>('.lm-TabBar-tab');
        if (!tab || !container.contains(tab)) {
            return;
        }
        if (event.key === 'Tab') {
            // Let focus move on normally when leaving the tab list.
            this.clearPendingFocus();
            return;
        }
        const tabs = this.visibleTabs();
        const index = tabs.indexOf(tab);
        if (index < 0 || tabs.length === 0) {
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            this.activateTab(tab);
            this.retainFocus(tab);
            return;
        }
        let nextIndex: number | undefined;
        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            nextIndex = (index + 1) % tabs.length;
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
            nextIndex = (index - 1 + tabs.length) % tabs.length;
        } else if (event.key === 'Home') {
            nextIndex = 0;
        } else if (event.key === 'End') {
            nextIndex = tabs.length - 1;
        }
        if (nextIndex === undefined) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const next = tabs[nextIndex];
        if (!next.classList.contains('lm-mod-current')) {
            this.activateTab(next);
        }
        this.retainFocus(next);
    };

    /**
     * Keep keyboard focus on the tab while its view container activates. Theia
     * focuses the newly activated widget (for example, the Explorer tree) on a
     * later tick, which would otherwise drop focus out of the tab list after
     * one arrow press.
     */
    protected retainFocus(tab: HTMLElement): void {
        this.clearPendingFocus();
        this.pendingFocus = tab;
        tab.focus({ preventScroll: true });
        this.pendingFocusTimer = window.setTimeout(() => this.clearPendingFocus(), 500);
        window.requestAnimationFrame(() => {
            if (this.pendingFocus === tab && tab.isConnected) {
                tab.focus({ preventScroll: true });
            }
        });
    }

    protected clearPendingFocus(): void {
        if (this.pendingFocusTimer !== undefined) {
            window.clearTimeout(this.pendingFocusTimer);
            this.pendingFocusTimer = undefined;
        }
        this.pendingFocus = undefined;
    }

    protected readonly onDocumentFocusIn = (event: FocusEvent): void => {
        const pending = this.pendingFocus;
        if (!pending) {
            return;
        }
        const target = event.target;
        if (target instanceof Node && (target === pending || pending.contains(target))) {
            return;
        }
        if (!pending.isConnected) {
            this.clearPendingFocus();
            return;
        }
        pending.focus({ preventScroll: true });
    };

    protected readonly onDocumentPointerDown = (): void => {
        this.clearPendingFocus();
    };

    protected activateTab(tab: HTMLElement): void {
        const rect = tab.getBoundingClientRect();
        const target = tab.querySelector<HTMLElement>('.lm-TabBar-tabIcon') ?? tab;
        const init: PointerEventInit = {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
            button: 0,
            buttons: 1,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true
        };
        target.dispatchEvent(new PointerEvent('pointerdown', init));
        target.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
    }
}
