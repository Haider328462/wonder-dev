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
import {
    AccountCurrentResult,
    AccountDto,
    AccountCreateRequest,
    AccountRepoStatus,
    AccountSwitchRequest,
    AccountSwitchResult,
} from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';

/**
 * Sidebar panel for switching between Git/GitHub accounts. Lists stored
 * accounts, shows the identity this project commits and pushes as, lets the
 * user add new ones, switch the active account (git config, gh login and
 * optional per-project push credentials) and delete accounts.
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

function commitLabel(status: AccountRepoStatus): string {
    if (status.commitName && status.commitEmail) {
        return `${status.commitName} <${status.commitEmail}>`;
    }
    return status.commitEmail ?? status.commitName ?? 'not configured';
}

function describeSwitch(result: AccountSwitchResult, account: AccountDto): string {
    const changes: string[] = [];
    if (result.gitWrittenLocal) {
        changes.push(`this project commits as ${account.gitName} <${account.gitEmail}>`);
    }
    if (result.gitWrittenGlobal) {
        changes.push('global git identity updated');
    }
    if (result.githubLoginSwitched) {
        changes.push(`gh active account is now ${result.githubActiveAccount ?? account.githubUsername}`);
    } else if (result.githubActiveAccount) {
        changes.push(`gh active account already ${result.githubActiveAccount}`);
    }
    if (result.repoCredentialsWritten) {
        changes.push(`this project pushes as ${account.githubUsername}`);
    }
    if (changes.length === 0) {
        return `Switched to ${account.name} (nothing changed).`;
    }
    const who = result.githubActiveAccount ?? account.githubUsername ?? account.gitName;
    return `Now committing and pushing as ${who}: ${changes.join('; ')}.`;
}

const WonderAccountsPanel: React.FC<{
    widget: WonderAccountsWidget;
    root: string | undefined;
    roots: string[];
    onSelectRoot: (root: string) => void;
}> = ({ widget, root }) => {
    const { client } = widget;
    const [accounts, setAccounts] = React.useState<AccountDto[]>([]);
    const [current, setCurrent] = React.useState<AccountCurrentResult>(null);
    const [status, setStatus] = React.useState<AccountRepoStatus | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [notice, setNotice] = React.useState<string | null>(null);
    const [needsSignin, setNeedsSignin] = React.useState<string | null>(null);

    // Add account form state
    const [name, setName] = React.useState('');
    const [gitName, setGitName] = React.useState('');
    const [gitEmail, setGitEmail] = React.useState('');
    const [githubUsername, setGithubUsername] = React.useState('');
    const [isDefault, setIsDefault] = React.useState(false);
    const [adding, setAdding] = React.useState(false);

    // Switch toggles. Default: this project only + the GitHub login; never touch
    // every repo on the machine unless the user opts in.
    const [applyGitLocal, setApplyGitLocal] = React.useState(true);
    const [applyGitGlobal, setApplyGitGlobal] = React.useState(false);
    const [applyGithubLogin, setApplyGithubLogin] = React.useState(true);
    const [applyRepoCredentials, setApplyRepoCredentials] = React.useState(false);

    const load = React.useCallback(async () => {
        if (!root) return;
        setLoading(true);
        setError(null);
        try {
            const [list, cur, repoStatus] = await Promise.all([
                client.accountsList(root),
                client.accountsCurrent(root),
                client.accountsStatus(root),
            ]);
            setAccounts(list);
            setCurrent(cur ?? null);
            setStatus(repoStatus ?? null);
        } catch (e) {
            setError(describeError(e));
        } finally {
            setLoading(false);
        }
    }, [root, client]);

    React.useEffect(() => {
        void load();
    }, [load]);

    const buildSwitchRequest = (accountId: string): AccountSwitchRequest => ({
        accountId,
        applyGitLocal,
        applyGitGlobal,
        applyGithubLogin,
        applyRepoCredentials,
        workspaceRoot: root,
    });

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
                isDefault,
            };
            await client.accountsCreate(root, request);
            setName('');
            setGitName('');
            setGitEmail('');
            setGithubUsername('');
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
        setNotice(null);
        setNeedsSignin(null);
        try {
            const res = await client.accountsSwitch(root, buildSwitchRequest(account.id));
            await load();
            setNeedsSignin(res.githubNeedsSignin);
            setNotice(describeSwitch(res, account));
            if (res.warnings.length > 0) {
                setError(res.warnings.join('\n'));
            }
            client.fireAccountsChanged();
        } catch (e) {
            setError(describeError(e));
        }
    };

    const handleSetDefault = async (account: AccountDto) => {
        if (!root) return;
        setError(null);
        setNotice(null);
        setNeedsSignin(null);
        try {
            await client.accountsSetDefault(root, { accountId: account.id });
            // Setting a default also applies it, so "Default" has a visible effect.
            const res = await client.accountsSwitch(root, buildSwitchRequest(account.id));
            await load();
            setNeedsSignin(res.githubNeedsSignin);
            setNotice(describeSwitch(res, account));
            if (res.warnings.length > 0) {
                setError(res.warnings.join('\n'));
            }
            client.fireAccountsChanged();
        } catch (e) {
            setError(describeError(e));
        }
    };

    const handleDelete = async (id: string) => {
        if (!root) return;
        if (!window.confirm('Delete this account?')) return;
        setError(null);
        try {
            await client.accountsDelete(root, { accountId: id });
            await load();
            client.fireAccountsChanged();
        } catch (e) {
            setError(describeError(e));
        }
    };

    const handleSignin = async (username: string) => {
        if (!root) return;
        setError(null);
        try {
            const terminal = await widget.terminal.newTerminal({
                title: `GitHub sign in (${username})`,
                cwd: root,
                iconClass: codicon('github'),
                destroyTermOnClose: true,
            });
            await widget.shell.addWidget(terminal, { area: 'bottom' });
            await widget.shell.activateWidget(terminal.id);
            await terminal.start();
            await terminal.executeCommand({
                cwd: root,
                args: ['gh', 'auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'],
            });
            setNotice(`Started gh auth login in the terminal for ${username}. Finish signing in there, then press Switch again.`);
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
    const signedIn = new Set(status?.ghSignedInAccounts ?? []);
    const needsSigninUsers = new Set<string>();
    for (const account of accounts) {
        if (account.githubUsername && status && !status.ghAvailable) {
            continue;
        }
        if (account.githubUsername && status && !signedIn.has(account.githubUsername)) {
            needsSigninUsers.add(account.githubUsername);
        }
    }
    if (needsSignin) {
        needsSigninUsers.add(needsSignin);
    }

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

            {notice && <div className="wonder-accounts-notice">{notice}</div>}
            {error && <div className="wonder-accounts-error">{error}</div>}

            {status && (
                <div className={`wonder-accounts-status ${status.mismatch ? 'wonder-accounts-status--mismatch' : ''}`}>
                    <h4>This project</h4>
                    <div className="wonder-accounts-status-row">
                        <span>Commits as</span>
                        <strong>{commitLabel(status)}</strong>
                    </div>
                    <div className="wonder-accounts-status-row">
                        <span>gh active</span>
                        <strong>
                            {status.ghActiveAccount
                                ?? (status.ghAvailable ? 'no active account' : 'gh CLI unavailable')}
                        </strong>
                    </div>
                    <div className="wonder-accounts-status-row">
                        <span>Pushes as</span>
                        <strong>
                            {status.pushAccount ?? 'unknown'}
                            {status.repoPushAccount
                                ? ' (this project)'
                                : status.pushAccount
                                    ? ' (gh active account)'
                                    : ''}
                        </strong>
                    </div>
                    {status.mismatch && (
                        <div className="wonder-accounts-status-warning">
                            Commits as {status.expectedAccount ?? commitLabel(status)}, pushes as {status.pushAccount ?? 'unknown'}
                        </div>
                    )}
                    {status.warnings
                        .filter(warning => !warning.startsWith('Commits as '))
                        .map(warning => (
                            <div key={warning} className="wonder-accounts-status-warning">{warning}</div>
                        ))}
                </div>
            )}

            {needsSigninUsers.size > 0 && (
                <div className="wonder-accounts-signin">
                    {[...needsSigninUsers].map(username => (
                        <div key={username} className="wonder-accounts-signin-row">
                            <span>Not signed in to gh as {username}</span>
                            <button
                                className="wonder-accounts-btn wonder-accounts-btn--signin"
                                onClick={() => void handleSignin(username)}
                            >
                                Sign in
                            </button>
                        </div>
                    ))}
                </div>
            )}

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
                                    onClick={() => void handleSetDefault(account)}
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
                        Commit as this account in this project only (local .git/config)
                    </label>
                </div>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={applyGitGlobal}
                            onChange={e => setApplyGitGlobal(e.target.checked)}
                        />
                        Also change my global git identity (~/.gitconfig)
                    </label>
                </div>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={applyGithubLogin}
                            onChange={e => setApplyGithubLogin(e.target.checked)}
                        />
                        Switch my GitHub login (gh auth switch)
                    </label>
                </div>
                <div className="wonder-accounts-field">
                    <label>
                        <input
                            type="checkbox"
                            checked={applyRepoCredentials}
                            onChange={e => setApplyRepoCredentials(e.target.checked)}
                        />
                        Push from this project as this account (per-project credentials via gh)
                    </label>
                </div>
            </div>

            {loading && <div className="wonder-accounts-loading">Loading…</div>}
        </div>
    );
};
