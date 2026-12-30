/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as React from '@theia/core/shared/react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { ApplicationShell, codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { WonderClientService } from './wonder-client-service.js';
import { usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';
import {
    AccountsView,
    DEFAULT_SWITCH_OPTIONS,
    GitConfigView,
    GitSwitchOptions,
    useAccountsController
} from './wonder-accounts-ui.js';

/**
 * Standalone Accounts panel. Kept so restored layouts and the
 * `wonder.openAccounts` command keep working; it renders the same redesigned
 * Accounts / Git configuration views as the unified Wonder sidebar.
 */
@injectable()
export class WonderAccountsWidget extends ReactWidget {
    static readonly ID = 'wonder-accounts';

    constructor(
        @inject(WonderClientService) readonly client: WonderClientService,
        @inject(WorkspaceService) readonly workspaceService: WorkspaceService,
        @inject(CommandService) readonly commandService: CommandService,
        @inject(ApplicationShell) readonly shell: ApplicationShell,
        @inject(TerminalService) readonly terminal: TerminalService
    ) {
        super();
        this.scrollOptions = undefined;
        this.id = WonderAccountsWidget.ID;
        this.title.label = 'Accounts';
        this.title.caption = 'Git/GitHub account switcher';
        this.title.iconClass = codicon('account');
        this.title.closable = false;
        this.addClass('wonder-accounts-widget');
    }

    protected render(): React.ReactNode {
        return <WonderAccountsHost widget={this} />;
    }

    override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.update();
    }
}

const WonderAccountsHost: React.FC<{ widget: WonderAccountsWidget }> = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root } = usePickedRoot(roots);
    return (
        <WonderAccountsPanel
            key={root ?? '__no_workspace__'}
            widget={widget}
            root={root}
        />
    );
};
WonderAccountsHost.displayName = 'WonderAccountsHost';

const WonderAccountsPanel: React.FC<{ widget: WonderAccountsWidget; root: string | undefined }> = ({ widget, root }) => {
    const [view, setView] = React.useState<'accounts' | 'git'>('accounts');
    const [options, setOptions] = React.useState<GitSwitchOptions>(DEFAULT_SWITCH_OPTIONS);
    const controller = useAccountsController({
        client: widget.client,
        workspaceRoot: root,
        shell: widget.shell,
        terminal: widget.terminal
    });

    if (!root) {
        return (
            <div className="wa-standalone-scroll">
                <div className="wa-view wa-accounts-view wonder-accounts-panel">
                    <div className="wa-empty-card">
                        <span className="wa-empty-icon"><span className={codicon('account')} aria-hidden="true" /></span>
                        <strong>No folder open</strong>
                        <p>Open a folder to manage Git and GitHub accounts.</p>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="wa-standalone-scroll">
            {view === 'accounts' ? (
                <AccountsView
                    controller={controller}
                    options={options}
                    onOpenGitConfig={() => setView('git')}
                />
            ) : (
                <GitConfigView
                    controller={controller}
                    options={options}
                    onOptionsChange={setOptions}
                    onOpenAccounts={() => setView('accounts')}
                />
            )}
        </div>
    );
};
WonderAccountsPanel.displayName = 'WonderAccountsPanel';
