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
import { codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import {
    AccountCurrentResult,
    AccountDto,
    AccountCreateRequest,
    AccountSwitchRequest,
} from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';

/**
 * Sidebar panel for switching between Git/GitHub accounts. Lists stored
 * accounts, lets the user add new ones, switch the active account (applying
 * git config and optionally rewriting the GitHub remote), and delete accounts.
 */
@injectable()
export class WonderAccountsWidget extends ReactWidget {
    static readonly ID = 'wonder-accounts';

    constructor(
        @inject(WonderClientService) readonly client: WonderClientService,
        @inject(WorkspaceService) readonly workspaceService: WorkspaceService,
        @inject(CommandService) readonly commandService: CommandService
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
    const { root, pick } = usePickedRoot(roots);
    return (
        <WonderAccountsPanel
            key={root ?? '__no_workspace__'}
            widget={widget}
            root={root}
            roots={roots}
            onSelectRoot={pick}
        />
    );
};
WonderAccountsHost.displayName = 'WonderAccountsHost';

const WonderAccountsPanel: React.FC<{
    widget: WonderAccountsWidget;
    root: string | undefined;
    roots: string[];
    onSelectRoot: (root: string) => void;
}> = ({ widget, root, roots, onSelectRoot }) => {
    const { client } = widget;
    const [accounts, setAccounts] = React.useState<AccountDto[]>([]);
    const [current, setCurrent] = React.useState<AccountCurrentResult>(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    // Add account form state
    const [name, setName] = React.useState('');
    const [gitName, setGitName] = React.useState('');
    const [gitEmail, setGitEmail] = React.useState('');
    const [githubUsername, setGithubUsername] = React.useState('');
    const [githubToken, setGithubToken] = React.useState('');
    const [isDefault, setIsDefault] = React.useState(false);
    const [adding, setAdding] = React.useState(false);

    // Switch toggles
    const [applyGitLocal, setApplyGitLocal] = React.useState(true);
    const [applyGitGlobal, setApplyGitGlobal] = React.useState(true);
    const [applyGithubRemote, setApplyGithubRemote] = React.useState(false);

    const load = React.useCallback(async () => {
        if (!root) return;
        setLoading(true);
        setError(null);
        try {
            const [list, cur] = await Promise.all([
                client.accountsList(root),
                client.accountsCurrent(root),
            ]);
            setAccounts(list);
            setCurrent(cur ?? null);
        } catch (e) {
            setError(describeError(e));
        } finally {
            setLoading(false);
        }
    }, [root, client]);

    React.useEffect(() => {
        void load();
    }, [load]);

    const handleAdd = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!root) return;
        setError(null);
        setAdding(true);
        try {
            const request: AccountCreateRequest = {
                name,
                gitName,
                gitEmail,
                githubUsername: githubUsername || undefined,
                githubToken: githubToken || undefined,
                isDefault,
            };
            await client.accountsCreate(root, request);
            setName('');
            setGitName('');
            setGitEmail('');
            setGithubUsername('');
            setGithubToken('');
            setIsDefault(false);
            await load();
        } catch (e) {
            setError(describeError(e));
        } finally {
            setAdding(false);
        }
    };

    const handleSwitch = async (account: AccountDto) => {
        if (!root) return;
        setError(null);
        const request: AccountSwitchRequest = {
            accountId: account.id,
            applyGitLocal,
            applyGitGlobal,
            applyGithubRemote,
            workspaceRoot: root,
        };
        try {
            const res = await client.accountsSwitch(root, request);
            await load();
            if (res.warnings.length > 0) {
                setError(res.warnings.join('\n'));
            }
        } catch (e) {
            setError(describeError(e));
        }
    };

    const handleSetDefault = async (id: string) => {
        if (!root) return;
        setError(null);
        try {
            await client.accountsSetDefault(root, { accountId: id });
            await load();
        } catch (e) {
            setError(describeError(e));
        }
    };

    const handleDelete = async (id: string) => {
        if (!root) return;
        if (!window.confirm('Delete this account? Its stored GitHub token will be removed.')) return;
        setError(null);
        try {
            await client.accountsDelete(root, { accountId: id });
            await load();
        } catch (e) {
            setError(describeError(e));
        }
    };

    if (!root) {
        return (
            <div className="wonder-accounts-empty">
                No workspace root selected. Open a folder to manage accounts.
            </div>
        );
    }

    const currentId = current?.id ?? null;

    return (
        <div className="wonder-accounts-panel">
            <div className="wonder-accounts-header">
                <h3>Accounts</h3>
                {current && (
                    <span className="wonder-accounts-current">
                        Current: {current.name} ({current.gitEmail})
                    </span>
                )}
            </div>

            {error && <div className="wonder-accounts-error">{error}</div>}

            <div className="wonder-accounts-list">
                {accounts.length === 0 && (
                    <div className="wonder-accounts-empty">No accounts yet. Add one below.</div>
                )}
                {accounts.map(account => (
                    <div
                        key={account.id}
                        className={`wonder-accounts-entry ${currentId === account.id ? 'wonder-accounts-entry--active' : ''}`}
                    >
                        <div className="wonder-accounts-entry-main">
                            <strong>{account.name}</strong>
                            <span className="wonder-accounts-entry-meta">
                                {account.gitName} &lt;{account.gitEmail}&gt;
                            </span>
                            {account.githubUsername && (
                                <span className="wonder-accounts-entry-meta">
                                    GitHub: {account.githubUsername}
                                </span>
                            )}
                            {account.isDefault && (
                                <span className="wonder-accounts-entry-badge">default</span>
                            )}
                            {currentId === account.id && (
                                <span className="wonder-accounts-entry-badge">active</span>
                            )}
                        </div>
                        <div className="wonder-accounts-entry-actions">
                            {currentId !== account.id && (
                                <button
                                    className="wonder-accounts-btn wonder-accounts-btn--switch"
                                    onClick={() => void handleSwitch(account)}
                                >
                                    Switch
                                </button>
                            )}
                            {!account.isDefault && (
                                <button
                                    className="wonder-accounts-btn wonder-accounts-btn--default"
                                    onClick={() => void handleSetDefault(account.id)}
                                >
                                    Set default
                                </button>
                            )}
                            <button
                                className="wonder-accounts-btn wonder-accounts-btn--delete"
                                onClick={() => void handleDelete(account.id)}
                            >
                                Delete
                            </button>
                        </div>
                    </div>
                ))}
            </div>

            <div className="wonder-accounts-divider" />

            <form className="wonder-accounts-form" onSubmit={handleAdd}>
                <h4>Add account</h4>
                <div className="wonder-accounts-field">
                    <label>Name</label>
                    <input
                        value={name}
                        onChange={e => setName(e.target.value)}
                        placeholder="e.g. Work"
                        disabled={adding}
                    />
                </div>
                <div className="wonder-accounts-field">
                    <label>Git user name</label>
                    <input
                        value={gitName}
                        onChange={e => setGitName(e.target.value)}
                        placeholder="e.g. Haider"
                        disabled={adding}
                    />
                </div>
                <div className="wonder-accounts-field">
                    <label>Git email</label>
                    <input
                        value={gitEmail}
                        onChange={e => setGitEmail(e.target.value)}
                        placeholder="e.g. you@example.com"
                        disabled={adding}
                    />
                </div>
                <div className="wonder-accounts-field">
                    <label>GitHub username</label>
                    <input
                        value={githubUsername}
                        onChange={e => setGithubUsername(e.target.value)}
                        placeholder="e.g. Haider328462"
                        disabled={adding}
                    />
                </div>
                <div className="wonder-accounts-field">
                    <label>GitHub token (PAT)</label>
                    <input
                        type="password"
                        value={githubToken}
                        onChange={e => setGithubToken(e.target.value)}
                        placeholder="personal access token"
                        disabled={adding}
                    />
                </div>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={isDefault}
                            onChange={e => setIsDefault(e.target.checked)}
                            disabled={adding}
                        />
                        Make default account
                    </label>
                </div>
                <button
                    type="submit"
                    className="wonder-accounts-btn wonder-accounts-btn--add"
                    disabled={adding || !name || !gitName || !gitEmail}
                >
                    {adding ? 'Adding…' : 'Add account'}
                </button>
            </form>

            <div className="wonder-accounts-divider" />

            <div className="wonder-accounts-switch-options">
                <h4>Switch options</h4>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={applyGitLocal}
                            onChange={e => setApplyGitLocal(e.target.checked)}
                        />
                        Write Git name/email to local repo config
                    </label>
                </div>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={applyGitGlobal}
                            onChange={e => setApplyGitGlobal(e.target.checked)}
                        />
                        Write Git name/email to global config (~/.gitconfig)
                    </label>
                </div>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={applyGithubRemote}
                            onChange={e => setApplyGithubRemote(e.target.checked)}
                        />
                        Rewrite GitHub origin remote to this account
                    </label>
                </div>
            </div>

            {loading && <div className="wonder-accounts-loading">Loading…</div>}
        </div>
    );
};
