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
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
var WonderAccountsWidget_1;
import * as React from '@theia/core/shared/react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { WonderClientService } from './wonder-client-service.js';
import { usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';
import { AccountsView, DEFAULT_SWITCH_OPTIONS, GitConfigView, useAccountsController } from './wonder-accounts-ui.js';
/**
 * Standalone Accounts panel. Kept so restored layouts and the
 * `wonder.openAccounts` command keep working; it renders the same redesigned
 * Accounts / Git configuration views as the unified Wonder sidebar.
 */
let WonderAccountsWidget = WonderAccountsWidget_1 = class WonderAccountsWidget extends ReactWidget {
    constructor(client, workspaceService, commandService, shell, terminal) {
        super();
        this.client = client;
        this.workspaceService = workspaceService;
        this.commandService = commandService;
        this.shell = shell;
        this.terminal = terminal;
        this.scrollOptions = undefined;
        this.id = WonderAccountsWidget_1.ID;
        this.title.label = 'Accounts';
        this.title.caption = 'Git/GitHub account switcher';
        this.title.iconClass = codicon('account');
        this.title.closable = false;
        this.addClass('wonder-accounts-widget');
    }
    render() {
        return React.createElement(WonderAccountsHost, { widget: this });
    }
    onAfterAttach(msg) {
        super.onAfterAttach(msg);
        this.update();
    }
};
WonderAccountsWidget.ID = 'wonder-accounts';
WonderAccountsWidget = WonderAccountsWidget_1 = __decorate([
    injectable(),
    __param(0, inject(WonderClientService)),
    __param(1, inject(WorkspaceService)),
    __param(2, inject(CommandService)),
    __param(3, inject(ApplicationShell)),
    __param(4, inject(TerminalService))
], WonderAccountsWidget);
export { WonderAccountsWidget };
const WonderAccountsHost = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root } = usePickedRoot(roots);
    return (React.createElement(WonderAccountsPanel, { key: root !== null && root !== void 0 ? root : '__no_workspace__', widget: widget, root: root }));
};
WonderAccountsHost.displayName = 'WonderAccountsHost';
const WonderAccountsPanel = ({ widget, root }) => {
    const [view, setView] = React.useState('accounts');
    const [options, setOptions] = React.useState(DEFAULT_SWITCH_OPTIONS);
    const controller = useAccountsController({
        client: widget.client,
        workspaceRoot: root,
        shell: widget.shell,
        terminal: widget.terminal
    });
    if (!root) {
        return (React.createElement("div", { className: "wa-standalone-scroll" },
            React.createElement("div", { className: "wa-view wa-accounts-view wonder-accounts-panel" },
                React.createElement("div", { className: "wa-empty-card" },
                    React.createElement("span", { className: "wa-empty-icon" },
                        React.createElement("span", { className: codicon('account'), "aria-hidden": "true" })),
                    React.createElement("strong", null, "No folder open"),
                    React.createElement("p", null, "Open a folder to manage Git and GitHub accounts.")))));
    }
    return (React.createElement("div", { className: "wa-standalone-scroll" }, view === 'accounts' ? (React.createElement(AccountsView, { controller: controller, options: options, onOpenGitConfig: () => setView('git') })) : (React.createElement(GitConfigView, { controller: controller, options: options, onOptionsChange: setOptions, onOpenAccounts: () => setView('accounts') }))));
};
WonderAccountsPanel.displayName = 'WonderAccountsPanel';
//# sourceMappingURL=wonder-accounts-widget.js.map