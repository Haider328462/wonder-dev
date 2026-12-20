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
import { ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { WonderClientService } from './wonder-client-service.js';
/**
 * Sidebar panel for switching between Git/GitHub accounts. Lists stored
 * accounts, lets the user add new ones, switch the active account (applying
 * git config and optionally rewriting the GitHub remote), and delete accounts.
 */
export declare class WonderAccountsWidget extends ReactWidget {
    readonly client: WonderClientService;
    readonly workspaceService: WorkspaceService;
    readonly commandService: CommandService;
    static readonly ID = "wonder-accounts";
    constructor(client: WonderClientService, workspaceService: WorkspaceService, commandService: CommandService);
    protected render(): React.ReactNode;
    onAfterAttach(msg: Message): void;
}
//# sourceMappingURL=wonder-accounts-widget.d.ts.map