/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import * as React from '@theia/core/shared/react';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { ApplicationShell, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { WonderClientService } from './wonder-client-service.js';
/**
 * Sidebar panel for switching between Git/GitHub accounts. Lists stored
 * accounts, shows the identity this project commits and pushes as, lets the
 * user add new ones, switch the active account (git config, gh login and
 * optional per-project push credentials) and delete accounts.
 */
export declare class WonderAccountsWidget extends ReactWidget {
    readonly client: WonderClientService;
    readonly workspaceService: WorkspaceService;
    readonly commandService: CommandService;
    readonly shell: ApplicationShell;
    readonly terminal: TerminalService;
    static readonly ID = "wonder-accounts";
    constructor(client: WonderClientService, workspaceService: WorkspaceService, commandService: CommandService, shell: ApplicationShell, terminal: TerminalService);
    protected render(): React.ReactNode;
    onAfterAttach(msg: Message): void;
}
//# sourceMappingURL=wonder-accounts-widget.d.ts.map