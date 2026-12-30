/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
import { injectable } from '@theia/core/shared/inversify';
/**
 * Tiny shared state for the Wonder left sidebar. The sidebar widget renders the
 * active view; commands (for example the Accounts status bar item) can ask the
 * sidebar to open on a specific view before revealing it.
 */
let WonderSidebarService = class WonderSidebarService {
    constructor() {
        this.view = 'overview';
        this.listeners = new Set();
    }
    getView() {
        return this.view;
    }
    setView(view) {
        if (this.view === view) {
            return;
        }
        this.view = view;
        for (const listener of [...this.listeners]) {
            listener(view);
        }
    }
    onViewChanged(listener) {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
};
WonderSidebarService = __decorate([
    injectable()
], WonderSidebarService);
export { WonderSidebarService };
//# sourceMappingURL=wonder-sidebar-service.js.map