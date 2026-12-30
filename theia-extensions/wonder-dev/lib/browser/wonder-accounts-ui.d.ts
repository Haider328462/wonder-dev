/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import * as React from '@theia/core/shared/react';
import { ApplicationShell } from '@theia/core/lib/browser';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { AccountCreateRequest, AccountCurrentResult, AccountDto, AccountRepoStatus } from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
export type SidebarView = 'overview' | 'accounts' | 'git';
export interface GitSwitchOptions {
    applyGitLocal: boolean;
    applyGitGlobal: boolean;
    applyGithubLogin: boolean;
    applyRepoCredentials: boolean;
}
/**
 * Defaults preserved from the original Accounts panel: this project and the
 * GitHub login are switched, while the global git identity and per-repo
 * credentials are opt-in.
 */
export declare const DEFAULT_SWITCH_OPTIONS: GitSwitchOptions;
export type ActionResult = {
    ok: true;
} | {
    ok: false;
    error: string;
};
export type AddResult = {
    ok: true;
    account: AccountDto;
} | {
    ok: false;
    error: string;
};
export interface AccountsController {
    accounts: AccountDto[];
    current: AccountCurrentResult;
    status: AccountRepoStatus | null;
    loading: boolean;
    loaded: boolean;
    error: string | null;
    notice: string | null;
    warnings: string[];
    needsSignin: string | null;
    signinFeedback: string | null;
    busy: string | null;
    clearFeedback(): void;
    load(showSpinner?: boolean): Promise<boolean>;
    addAccount(request: AccountCreateRequest): Promise<AddResult>;
    switchAccount(account: AccountDto, options: GitSwitchOptions): Promise<ActionResult>;
    setDefaultAccount(account: AccountDto, options: GitSwitchOptions): Promise<ActionResult>;
    deleteAccount(account: AccountDto): Promise<ActionResult>;
    signin(username: string): Promise<void>;
}
export interface AccountsRuntime {
    client: WonderClientService;
    workspaceRoot: string | undefined;
    shell: ApplicationShell;
    terminal: TerminalService;
}
/**
 * Shared accounts/Git state used by the unified Wonder sidebar (Accounts and
 * Git configuration views) and by the standalone accounts widget.
 */
export declare function useAccountsController(runtime: AccountsRuntime): AccountsController;
export interface AccountsViewProps {
    controller: AccountsController;
    options: GitSwitchOptions;
    onOpenGitConfig: () => void;
}
export declare const AccountsView: React.FC<AccountsViewProps>;
export interface GitConfigViewProps {
    controller: AccountsController;
    options: GitSwitchOptions;
    onOptionsChange: (next: GitSwitchOptions) => void;
    onOpenAccounts: () => void;
}
export declare const GitConfigView: React.FC<GitConfigViewProps>;
//# sourceMappingURL=wonder-accounts-ui.d.ts.map