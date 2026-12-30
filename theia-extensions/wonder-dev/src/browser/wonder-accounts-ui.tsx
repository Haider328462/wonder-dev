/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as React from '@theia/core/shared/react';
import { createPortal } from '@theia/core/shared/react-dom';
import { ApplicationShell } from '@theia/core/lib/browser';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import {
    AccountCreateRequest,
    AccountCurrentResult,
    AccountDto,
    AccountRepoStatus,
    AccountSwitchRequest,
    AccountSwitchResult
} from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { describeError } from './wonder-ui-utils.js';
import {
    formatAccountDate,
    WaAlert,
    WaAvatar,
    WaIcon,
    WaModal,
    WaSwitch
} from './wonder-ui-primitives.js';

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
export const DEFAULT_SWITCH_OPTIONS: GitSwitchOptions = {
    applyGitLocal: true,
    applyGitGlobal: false,
    applyGithubLogin: true,
    applyRepoCredentials: false
};

export type ActionResult = { ok: true } | { ok: false; error: string };
export type AddResult = { ok: true; account: AccountDto } | { ok: false; error: string };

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

function commitLabel(status: AccountRepoStatus | null): string {
    if (!status) {
        return 'Loading…';
    }
    if (status.commitName && status.commitEmail) {
        return `${status.commitName} <${status.commitEmail}>`;
    }
    return status.commitEmail ?? status.commitName ?? 'Not configured';
}

function ghActiveLabel(status: AccountRepoStatus | null): string {
    if (!status) {
        return 'Checking…';
    }
    if (!status.ghAvailable) {
        return 'gh CLI unavailable';
    }
    return status.ghActiveAccount ?? 'No active gh account';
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

function signinUsers(accounts: AccountDto[], status: AccountRepoStatus | null, needsSignin: string | null): string[] {
    const signedIn = new Set(status?.ghSignedInAccounts ?? []);
    const users = new Set<string>();
    if (!status || !status.ghAvailable) {
        return [];
    }
    for (const account of accounts) {
        if (account.githubUsername && !signedIn.has(account.githubUsername)) {
            users.add(account.githubUsername);
        }
    }
    if (needsSignin) {
        users.add(needsSignin);
    }
    return [...users];
}

interface GithubState {
    tone: 'ok' | 'warn' | 'muted';
    label: string;
}

function githubStateFor(account: AccountDto, status: AccountRepoStatus | null): GithubState {
    if (!account.githubUsername) {
        return { tone: 'muted', label: 'GitHub not linked' };
    }
    if (!status) {
        return { tone: 'muted', label: `GitHub: ${account.githubUsername}` };
    }
    if (!status.ghAvailable) {
        return { tone: 'muted', label: 'gh CLI unavailable' };
    }
    const signedIn = status.ghSignedInAccounts.includes(account.githubUsername);
    if (signedIn && status.ghActiveAccount === account.githubUsername) {
        return { tone: 'ok', label: `Signed in · active gh` };
    }
    if (signedIn) {
        return { tone: 'ok', label: 'Signed in' };
    }
    return { tone: 'warn', label: 'Sign-in needed' };
}

/**
 * Shared accounts/Git state used by the unified Wonder sidebar (Accounts and
 * Git configuration views) and by the standalone accounts widget.
 */
export function useAccountsController(runtime: AccountsRuntime): AccountsController {
    const { client, workspaceRoot: root, shell, terminal: terminalService } = runtime;
    const [accounts, setAccounts] = React.useState<AccountDto[]>([]);
    const [current, setCurrent] = React.useState<AccountCurrentResult>(null);
    const [status, setStatus] = React.useState<AccountRepoStatus | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [loaded, setLoaded] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [notice, setNotice] = React.useState<string | null>(null);
    const [warnings, setWarnings] = React.useState<string[]>([]);
    const [needsSignin, setNeedsSignin] = React.useState<string | null>(null);
    const [signinFeedback, setSigninFeedback] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState<string | null>(null);
    const selfChangeRef = React.useRef(false);

    const fireAccountsChanged = React.useCallback((): void => {
        // Let sibling controllers refresh without reloading ourselves for our own mutation.
        selfChangeRef.current = true;
        try {
            client.fireAccountsChanged();
        } finally {
            selfChangeRef.current = false;
        }
    }, [client]);

    const load = React.useCallback(async (showSpinner = true): Promise<boolean> => {
        if (!root) {
            setAccounts([]);
            setCurrent(null);
            setStatus(null);
            setLoaded(false);
            return false;
        }
        if (showSpinner) {
            setLoading(true);
        }
        try {
            const [list, cur, repoStatus] = await Promise.all([
                client.accountsList(root),
                client.accountsCurrent(root),
                client.accountsStatus(root)
            ]);
            setAccounts(list ?? []);
            setCurrent(cur ?? null);
            setStatus(repoStatus ?? null);
            setLoaded(true);
            setError(null);
            return true;
        } catch (e) {
            setError(describeError(e));
            return false;
        } finally {
            if (showSpinner) {
                setLoading(false);
            }
        }
    }, [root, client]);

    React.useEffect(() => {
        setAccounts([]);
        setCurrent(null);
        setStatus(null);
        setLoaded(false);
        setError(null);
        setNotice(null);
        setWarnings([]);
        setNeedsSignin(null);
        setSigninFeedback(null);
        setBusy(null);
        void load(true);
    }, [load]);

    React.useEffect(() => {
        const disposable = client.onAccountsChanged(() => {
            if (!selfChangeRef.current) {
                void load(false);
            }
        });
        return () => disposable.dispose();
    }, [client, load]);

    const clearFeedback = React.useCallback((): void => {
        setError(null);
        setNotice(null);
        setWarnings([]);
        setNeedsSignin(null);
        setSigninFeedback(null);
    }, []);

    const addAccount = React.useCallback(async (request: AccountCreateRequest): Promise<AddResult> => {
        if (!root) {
            return { ok: false, error: 'No workspace root selected.' };
        }
        setBusy('add');
        setError(null);
        try {
            const created = await client.accountsCreate(root, request);
            const reloaded = await load(false);
            if (reloaded) {
                setNotice(`Account “${created.name}” added.`);
            }
            fireAccountsChanged();
            return { ok: true, account: created };
        } catch (e) {
            const message = describeError(e);
            setError(message);
            return { ok: false, error: message };
        } finally {
            setBusy(null);
        }
    }, [root, client, load]);

    const switchAccount = React.useCallback(async (account: AccountDto, options: GitSwitchOptions): Promise<ActionResult> => {
        if (!root) {
            return { ok: false, error: 'No workspace root selected.' };
        }
        setBusy(`switch:${account.id}`);
        setError(null);
        setNotice(null);
        setWarnings([]);
        setNeedsSignin(null);
        setSigninFeedback(null);
        try {
            const request: AccountSwitchRequest = {
                accountId: account.id,
                applyGitLocal: options.applyGitLocal,
                applyGitGlobal: options.applyGitGlobal,
                applyGithubLogin: options.applyGithubLogin,
                applyRepoCredentials: options.applyRepoCredentials,
                workspaceRoot: root
            };
            const result = await client.accountsSwitch(root, request);
            await load(false);
            setNeedsSignin(result.githubNeedsSignin);
            setNotice(describeSwitch(result, account));
            setWarnings(result.warnings ?? []);
            fireAccountsChanged();
            return { ok: true };
        } catch (e) {
            const message = describeError(e);
            setError(message);
            return { ok: false, error: message };
        } finally {
            setBusy(null);
        }
    }, [root, client, load]);

    const setDefaultAccount = React.useCallback(async (account: AccountDto, options: GitSwitchOptions): Promise<ActionResult> => {
        if (!root) {
            return { ok: false, error: 'No workspace root selected.' };
        }
        setBusy(`default:${account.id}`);
        setError(null);
        setNotice(null);
        setWarnings([]);
        setNeedsSignin(null);
        setSigninFeedback(null);
        try {
            await client.accountsSetDefault(root, { accountId: account.id });
            // Setting a default also applies it so "Default" has a visible effect.
            const result = await client.accountsSwitch(root, {
                accountId: account.id,
                applyGitLocal: options.applyGitLocal,
                applyGitGlobal: options.applyGitGlobal,
                applyGithubLogin: options.applyGithubLogin,
                applyRepoCredentials: options.applyRepoCredentials,
                workspaceRoot: root
            });
            await load(false);
            setNeedsSignin(result.githubNeedsSignin);
            setNotice(`“${account.name}” is now the default account. ${describeSwitch(result, account)}`);
            setWarnings(result.warnings ?? []);
            fireAccountsChanged();
            return { ok: true };
        } catch (e) {
            const message = describeError(e);
            setError(message);
            await load(false);
            return { ok: false, error: message };
        } finally {
            setBusy(null);
        }
    }, [root, client, load]);

    const deleteAccount = React.useCallback(async (account: AccountDto): Promise<ActionResult> => {
        if (!root) {
            return { ok: false, error: 'No workspace root selected.' };
        }
        setBusy(`delete:${account.id}`);
        setError(null);
        setNotice(null);
        setSigninFeedback(null);
        try {
            await client.accountsDelete(root, { accountId: account.id });
            await load(false);
            setNotice(`Removed account “${account.name}”.`);
            fireAccountsChanged();
            return { ok: true };
        } catch (e) {
            const message = describeError(e);
            setError(message);
            return { ok: false, error: message };
        } finally {
            setBusy(null);
        }
    }, [root, client, load]);

    const signin = React.useCallback(async (username: string): Promise<void> => {
        if (!root) {
            return;
        }
        setBusy(`signin:${username}`);
        setError(null);
        setSigninFeedback(null);
        try {
            const terminal = await terminalService.newTerminal({
                title: `GitHub sign in (${username})`,
                cwd: root,
                iconClass: 'codicon codicon-github',
                destroyTermOnClose: true
            });
            await shell.addWidget(terminal, { area: 'bottom' });
            await shell.activateWidget(terminal.id);
            await terminal.start();
            await terminal.executeCommand({
                cwd: root,
                args: ['gh', 'auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web']
            });
            const feedback = `Started GitHub sign-in for ${username} in the terminal. Finish signing in there, then use Switch again.`;
            setSigninFeedback(feedback);
            setNotice(feedback);
        } catch (e) {
            setError(describeError(e));
        } finally {
            setBusy(null);
        }
    }, [root, terminalService, shell]);

    return {
        accounts,
        current,
        status,
        loading,
        loaded,
        error,
        notice,
        warnings,
        needsSignin,
        signinFeedback,
        busy,
        clearFeedback,
        load,
        addAccount,
        switchAccount,
        setDefaultAccount,
        deleteAccount,
        signin
    };
}

/* -------------------------------------------------------------------------- */
/* Small shared account bits                                                   */
/* -------------------------------------------------------------------------- */

const GithubStatusLine: React.FC<{ account: AccountDto; status: AccountRepoStatus | null }> = ({ account, status }) => {
    const state = githubStateFor(account, status);
    return (
        <span className={`wa-gh-status wa-gh-status-${state.tone}`}>
            <span className="wa-dot" aria-hidden="true" />
            <span>{state.label}</span>
            {account.githubUsername && state.tone !== 'muted' && (
                <span className="wa-gh-handle">@{account.githubUsername}</span>
            )}
            {account.githubUsername && state.tone === 'muted' && (
                <span className="wa-gh-handle">@{account.githubUsername}</span>
            )}
        </span>
    );
};

interface MenuPosition {
    left: number;
    top: number;
}

const AccountMenu: React.FC<{
    account: AccountDto;
    anchor: DOMRect;
    busy: boolean;
    onClose: () => void;
    onSetDefault: () => void;
    onDetails: () => void;
    onRemove: () => void;
}> = ({ account, anchor, busy, onClose, onSetDefault, onDetails, onRemove }) => {
    const menuRef = React.useRef<HTMLDivElement>(null);
    const [position, setPosition] = React.useState<MenuPosition>({
        left: Math.max(8, Math.min(anchor.right - 184, window.innerWidth - 192)),
        top: Math.min(anchor.bottom + 4, window.innerHeight - 160)
    });

    React.useLayoutEffect(() => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const rect = menu.getBoundingClientRect();
        const left = Math.max(8, Math.min(anchor.right - rect.width, window.innerWidth - rect.width - 8));
        let top = anchor.bottom + 4;
        if (top + rect.height > window.innerHeight - 8) {
            top = Math.max(8, anchor.top - rect.height - 4);
        }
        setPosition({ left, top });
        const firstItem = menu.querySelector<HTMLElement>('button:not([disabled])');
        firstItem?.focus();
    }, [anchor]);

    React.useEffect(() => {
        const onPointerDown = (event: PointerEvent): void => {
            const target = event.target as HTMLElement | null;
            if (!target) {
                return;
            }
            if (menuRef.current?.contains(target)) {
                return;
            }
            if (target.closest(`[data-account-menu="${account.id}"]`)) {
                return;
            }
            onClose();
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                onClose();
            }
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('resize', onClose);
        window.addEventListener('scroll', onClose, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('resize', onClose);
            window.removeEventListener('scroll', onClose, true);
        };
    }, [account.id, onClose]);

    const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
            return;
        }
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []);
        if (items.length === 0) {
            return;
        }
        event.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        let next = 0;
        if (event.key === 'ArrowDown') {
            next = (index + 1 + items.length) % items.length;
        } else if (event.key === 'ArrowUp') {
            next = (index - 1 + items.length) % items.length;
        } else if (event.key === 'End') {
            next = items.length - 1;
        }
        items[next].focus();
    };

    const choose = (action: () => void): void => {
        onClose();
        action();
    };

    return createPortal(
        <div
            ref={menuRef}
            className="wa-menu"
            role="menu"
            aria-label={`Actions for ${account.name}`}
            style={{ left: position.left, top: position.top }}
            onKeyDown={onMenuKeyDown}
        >
            <button
                type="button"
                role="menuitem"
                className="wa-menu-item"
                disabled={busy || account.isDefault}
                onClick={() => choose(onSetDefault)}
            >
                <WaIcon name="star-full" />
                <span>{account.isDefault ? 'Default account' : 'Set as Default'}</span>
                {account.isDefault && <WaIcon name="check" className="wa-menu-check" />}
            </button>
            <button
                type="button"
                role="menuitem"
                className="wa-menu-item"
                disabled={busy}
                onClick={() => choose(onDetails)}
            >
                <WaIcon name="info" />
                <span>Account Details</span>
            </button>
            <div className="wa-menu-divider" role="separator" />
            <button
                type="button"
                role="menuitem"
                className="wa-menu-item wa-menu-item-danger"
                disabled={busy}
                onClick={() => choose(onRemove)}
            >
                <WaIcon name="trash" />
                <span>Remove Account</span>
            </button>
        </div>,
        document.body
    );
};

/* -------------------------------------------------------------------------- */
/* Add account dialog                                                          */
/* -------------------------------------------------------------------------- */

const AddAccountDialog: React.FC<{ controller: AccountsController; onClose: () => void }> = ({ controller, onClose }) => {
    const [name, setName] = React.useState('');
    const [gitName, setGitName] = React.useState('');
    const [gitEmail, setGitEmail] = React.useState('');
    const [githubUsername, setGithubUsername] = React.useState('');
    const [isDefault, setIsDefault] = React.useState(false);
    const [formError, setFormError] = React.useState<string | null>(null);
    const adding = controller.busy === 'add';
    const canSubmit = !adding && name.trim().length > 0 && gitName.trim().length > 0 && gitEmail.trim().length > 0;

    const onSubmit = async (event: React.FormEvent): Promise<void> => {
        event.preventDefault();
        if (!canSubmit) {
            return;
        }
        setFormError(null);
        const result = await controller.addAccount({
            name: name.trim(),
            gitName: gitName.trim(),
            gitEmail: gitEmail.trim(),
            githubUsername: githubUsername.trim() || undefined,
            isDefault
        });
        if (result.ok) {
            onClose();
        } else {
            setFormError(result.error);
        }
    };

    return (
        <WaModal
            title="Add Account"
            subtitle="Save a Git identity and optional GitHub login for switching."
            icon="account"
            onClose={onClose}
            busy={adding}
        >
            <form className="wa-form wonder-accounts-form" onSubmit={event => void onSubmit(event)}>
                {formError && <WaAlert tone="error">{formError}</WaAlert>}
                <label className="wa-field">
                    <span className="wa-field-label">Account name</span>
                    <input
                        className="wa-input"
                        value={name}
                        onChange={event => setName(event.target.value)}
                        placeholder="e.g. Work"
                        disabled={adding}
                        autoComplete="off"
                    />
                </label>
                <div className="wa-field-row">
                    <label className="wa-field">
                        <span className="wa-field-label">Git user name</span>
                        <input
                            className="wa-input"
                            value={gitName}
                            onChange={event => setGitName(event.target.value)}
                            placeholder="e.g. Haider"
                            disabled={adding}
                            autoComplete="off"
                        />
                    </label>
                    <label className="wa-field">
                        <span className="wa-field-label">Git email</span>
                        <input
                            className="wa-input"
                            value={gitEmail}
                            onChange={event => setGitEmail(event.target.value)}
                            placeholder="you@example.com"
                            disabled={adding}
                            autoComplete="off"
                        />
                    </label>
                </div>
                <label className="wa-field">
                    <span className="wa-field-label">GitHub username <span className="wa-optional">optional</span></span>
                    <input
                        className="wa-input"
                        value={githubUsername}
                        onChange={event => setGithubUsername(event.target.value)}
                        placeholder="e.g. Haider328462"
                        disabled={adding}
                        autoComplete="off"
                    />
                </label>
                <WaSwitch
                    checked={isDefault}
                    onChange={setIsDefault}
                    disabled={adding}
                    label="Make default account"
                    description="New workspaces and the default scope will start with this account."
                />
                <div className="wa-form-actions">
                    <button type="button" className="wa-btn wa-btn-ghost" onClick={onClose} disabled={adding}>
                        Cancel
                    </button>
                    <button type="submit" className="wa-btn wa-btn-primary" disabled={!canSubmit}>
                        {adding ? 'Adding…' : 'Add Account'}
                    </button>
                </div>
            </form>
        </WaModal>
    );
};

const AccountDetailsDialog: React.FC<{ account: AccountDto; onClose: () => void }> = ({ account, onClose }) => (
    <WaModal title="Account Details" subtitle={account.name} icon="account" onClose={onClose}>
        <dl className="wa-kv-list">
            <div className="wa-kv-row">
                <dt>Name</dt>
                <dd>{account.name}</dd>
            </div>
            <div className="wa-kv-row">
                <dt>Git identity</dt>
                <dd className="wa-mono">{account.gitName} &lt;{account.gitEmail}&gt;</dd>
            </div>
            <div className="wa-kv-row">
                <dt>GitHub</dt>
                <dd>{account.githubUsername ? `@${account.githubUsername}` : 'Not linked'}</dd>
            </div>
            <div className="wa-kv-row">
                <dt>Default</dt>
                <dd>{account.isDefault ? 'Yes' : 'No'}</dd>
            </div>
            <div className="wa-kv-row">
                <dt>Created</dt>
                <dd>{formatAccountDate(account.createdAt)}</dd>
            </div>
        </dl>
        <div className="wa-form-actions">
            <button type="button" className="wa-btn wa-btn-primary" onClick={onClose}>Done</button>
        </div>
    </WaModal>
);

const RemoveAccountDialog: React.FC<{
    account: AccountDto;
    isActive: boolean;
    controller: AccountsController;
    onClose: () => void;
}> = ({ account, isActive, controller, onClose }) => {
    const [dialogError, setDialogError] = React.useState<string | null>(null);
    const deleting = controller.busy === `delete:${account.id}`;

    const confirm = async (): Promise<void> => {
        setDialogError(null);
        const result = await controller.deleteAccount(account);
        if (result.ok) {
            onClose();
        } else {
            setDialogError(result.error);
        }
    };

    return (
        <WaModal
            title="Remove Account"
            subtitle="This only removes the saved account from Wonder Dev."
            icon="trash"
            onClose={onClose}
            busy={deleting}
            footer={(
                <>
                    <button type="button" className="wa-btn wa-btn-ghost" onClick={onClose} disabled={deleting}>
                        Cancel
                    </button>
                    <button type="button" className="wa-btn wa-btn-danger" onClick={() => void confirm()} disabled={deleting}>
                        {deleting ? 'Removing…' : 'Remove Account'}
                    </button>
                </>
            )}
        >
            <div className="wa-remove-target">
                <WaAvatar name={account.name} size="md" />
                <div className="wa-remove-target-text">
                    <strong>{account.name}</strong>
                    <span className="wa-meta">{account.gitName} &lt;{account.gitEmail}&gt;</span>
                    {account.githubUsername && <span className="wa-meta">GitHub @{account.githubUsername}</span>}
                </div>
                <div className="wa-badge-stack">
                    {isActive && <span className="wa-badge wa-badge-accent">Active</span>}
                    {account.isDefault && <span className="wa-badge">Default</span>}
                </div>
            </div>
            <p className="wa-dialog-copy">
                Remove <strong>{account.name}</strong>? GitHub credentials stay in <span className="wa-mono">gh</span>, and
                existing Git configuration in this project is not changed.
            </p>
            {isActive && (
                <WaAlert tone="warning">
                    This is the currently active account. After removal, Wonder Dev falls back to the default (or first remaining) account.
                </WaAlert>
            )}
            {dialogError && <WaAlert tone="error">{dialogError}</WaAlert>}
        </WaModal>
    );
};

/* -------------------------------------------------------------------------- */
/* Accounts view                                                               */
/* -------------------------------------------------------------------------- */

export interface AccountsViewProps {
    controller: AccountsController;
    options: GitSwitchOptions;
    onOpenGitConfig: () => void;
}

export const AccountsView: React.FC<AccountsViewProps> = ({ controller, options, onOpenGitConfig }) => {
    const { accounts, current, status, loading, loaded, error, notice, warnings, needsSignin, signinFeedback, busy } = controller;
    const [addOpen, setAddOpen] = React.useState(false);
    const [detailsId, setDetailsId] = React.useState<string | null>(null);
    const [removeId, setRemoveId] = React.useState<string | null>(null);
    const [menu, setMenu] = React.useState<{ accountId: string; anchor: DOMRect } | null>(null);

    const currentId = current?.id ?? null;
    const activeAccount = accounts.find(account => account.id === currentId) ?? (current && accounts.every(a => a.id !== current.id) ? current : undefined);
    const otherAccounts = accounts.filter(account => account.id !== activeAccount?.id);
    const needsSigninList = signinUsers(accounts, status, needsSignin);
    const detailsAccount = detailsId ? accounts.find(account => account.id === detailsId) ?? null : null;
    const removeAccount = removeId ? accounts.find(account => account.id === removeId) ?? null : null;
    const anyBusy = busy !== null;

    const openMenu = (account: AccountDto, button: HTMLButtonElement): void => {
        const anchor = button.getBoundingClientRect();
        setMenu(currentMenu => currentMenu?.accountId === account.id ? null : { accountId: account.id, anchor });
    };

    const menuAccount = menu ? accounts.find(account => account.id === menu.accountId) ?? null : null;

    return (
        <div className="wa-view wa-accounts-view wonder-accounts-panel">
            <div className="wa-view-head">
                <div className="wa-view-title-wrap">
                    <h2 className="wa-view-title">
                        Accounts
                        <span className="wa-count-pill" title={`${accounts.length} saved accounts`}>{accounts.length}</span>
                    </h2>
                    <p className="wa-view-sub">Git &amp; GitHub identities</p>
                </div>
                <button
                    type="button"
                    className="wa-btn wa-btn-primary wa-add-account-btn"
                    onClick={() => setAddOpen(true)}
                    disabled={!loaded && loading}
                >
                    <WaIcon name="add" />
                    <span>Add Account</span>
                </button>
            </div>

            {error && (
                <WaAlert tone="error">
                    <div>{error}</div>
                    <button type="button" className="wa-link-btn" onClick={() => void controller.load(true)} disabled={loading}>
                        {loading ? 'Retrying…' : 'Retry'}
                    </button>
                </WaAlert>
            )}
            {warnings.length > 0 && (
                <WaAlert tone="warning">
                    {warnings.map(warning => <div key={warning}>{warning}</div>)}
                </WaAlert>
            )}
            {notice && !signinFeedback && <WaAlert tone="success">{notice}</WaAlert>}
            {signinFeedback && <WaAlert tone="info">{signinFeedback}</WaAlert>}

            {loading && !loaded ? (
                <div className="wa-loading-list" aria-live="polite">
                    <div className="wa-skeleton wa-skeleton-card" />
                    <div className="wa-skeleton wa-skeleton-row" />
                    <div className="wa-skeleton wa-skeleton-row" />
                    <span className="wa-sr">Loading accounts…</span>
                </div>
            ) : loaded && accounts.length === 0 ? (
                <div className="wa-empty-card">
                    <span className="wa-empty-icon"><WaIcon name="account" /></span>
                    <strong>No accounts yet</strong>
                    <p>Add a Git identity to switch commit identity and GitHub login per project.</p>
                    <button type="button" className="wa-btn wa-btn-primary" onClick={() => setAddOpen(true)}>
                        <WaIcon name="add" />
                        <span>Add Account</span>
                    </button>
                </div>
            ) : (
                <>
                    {activeAccount && (
                        <section className="wa-section" aria-label="Active account">
                            <div className="wa-section-label">Active account</div>
                            <div className="wa-active-card wonder-accounts-entry wonder-accounts-entry--active">
                                <div className="wa-active-top">
                                    <WaAvatar name={activeAccount.name} size="lg" />
                                    <div className="wa-active-copy">
                                        <div className="wa-name-line">
                                            <strong className="wa-account-name">{activeAccount.name}</strong>
                                            <span className="wa-badge wa-badge-accent">Active</span>
                                            {activeAccount.isDefault && <span className="wa-badge">Default</span>}
                                        </div>
                                        <div className="wa-meta wa-email" title={activeAccount.gitEmail}>{activeAccount.gitEmail}</div>
                                        <GithubStatusLine account={activeAccount} status={status} />
                                    </div>
                                    <button
                                        type="button"
                                        className="wa-icon-btn wa-kebab"
                                        data-account-menu={activeAccount.id}
                                        aria-label={`More actions for ${activeAccount.name}`}
                                        aria-haspopup="menu"
                                        aria-expanded={menu?.accountId === activeAccount.id}
                                        title="More actions"
                                        disabled={anyBusy}
                                        onClick={event => openMenu(activeAccount, event.currentTarget)}
                                    >
                                        <WaIcon name="ellipsis" />
                                    </button>
                                </div>
                                <div className="wa-active-meta">
                                    <div className="wa-mini-row">
                                        <span className="wa-mini-key">Git identity</span>
                                        <span className="wa-mini-val" title={`${activeAccount.gitName} <${activeAccount.gitEmail}>`}>
                                            {activeAccount.gitName}
                                        </span>
                                    </div>
                                    <div className="wa-mini-row">
                                        <span className="wa-mini-key">Project commit</span>
                                        <span className="wa-mini-val" title={commitLabel(status)}>{commitLabel(status)}</span>
                                    </div>
                                </div>
                            </div>
                        </section>
                    )}

                    {needsSigninList.length > 0 && (
                        <WaAlert tone="warning" icon="github">
                            <div className="wa-signin-title">GitHub sign-in needed</div>
                            {needsSigninList.map(username => (
                                <div className="wa-signin-row" key={username}>
                                    <span>Not signed in as <strong>{username}</strong></span>
                                    <button
                                        type="button"
                                        className="wa-btn wa-btn-sm"
                                        onClick={() => void controller.signin(username)}
                                        disabled={anyBusy}
                                    >
                                        {busy === `signin:${username}` ? 'Opening…' : 'Sign in'}
                                    </button>
                                </div>
                            ))}
                        </WaAlert>
                    )}

                    {otherAccounts.length > 0 && (
                        <section className="wa-section" aria-label="Other accounts">
                            <div className="wa-section-label">{activeAccount ? 'Other accounts' : 'Saved accounts'}</div>
                            <div className="wa-account-list">
                                {otherAccounts.map(account => {
                                    const switching = busy === `switch:${account.id}` || busy === `default:${account.id}`;
                                    return (
                                        <div key={account.id} className="wa-account-row wonder-accounts-entry">
                                            <div className="wa-account-main">
                                                <WaAvatar name={account.name} size="sm" />
                                                <div className="wa-account-text">
                                                    <div className="wa-name-line">
                                                        <span className="wa-account-name">{account.name}</span>
                                                        {account.isDefault && <span className="wa-badge">Default</span>}
                                                    </div>
                                                    <div className="wa-meta wa-email" title={account.gitEmail}>{account.gitEmail}</div>
                                                    <GithubStatusLine account={account} status={status} />
                                                </div>
                                            </div>
                                            <div className="wa-account-actions">
                                                <button
                                                    type="button"
                                                    className="wa-btn wa-btn-sm wa-switch-btn"
                                                    onClick={() => {
                                                        setMenu(null);
                                                        void controller.switchAccount(account, options);
                                                    }}
                                                    disabled={anyBusy}
                                                    title={`Switch to ${account.name}`}
                                                >
                                                    {switching ? 'Switching…' : 'Switch'}
                                                </button>
                                                <button
                                                    type="button"
                                                    className="wa-icon-btn wa-kebab"
                                                    data-account-menu={account.id}
                                                    aria-label={`More actions for ${account.name}`}
                                                    aria-haspopup="menu"
                                                    aria-expanded={menu?.accountId === account.id}
                                                    title="More actions"
                                                    disabled={anyBusy}
                                                    onClick={event => openMenu(account, event.currentTarget)}
                                                >
                                                    <WaIcon name="ellipsis" />
                                                </button>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </section>
                    )}

                    <div className="wa-view-foot">
                        {status?.mismatch && (
                            <WaAlert tone="warning">
                                Commits as {status.expectedAccount ?? commitLabel(status)}, pushes as {status.pushAccount ?? 'unknown'}.
                            </WaAlert>
                        )}
                        <button type="button" className="wa-link-btn" onClick={onOpenGitConfig}>
                            <WaIcon name="settings-gear" />
                            <span>Configure identity, GitHub login &amp; push preferences</span>
                        </button>
                    </div>
                </>
            )}

            {menu && menuAccount && (
                <AccountMenu
                    account={menuAccount}
                    anchor={menu.anchor}
                    busy={anyBusy}
                    onClose={() => setMenu(null)}
                    onSetDefault={() => void controller.setDefaultAccount(menuAccount, options)}
                    onDetails={() => setDetailsId(menuAccount.id)}
                    onRemove={() => setRemoveId(menuAccount.id)}
                />
            )}
            {addOpen && <AddAccountDialog controller={controller} onClose={() => setAddOpen(false)} />}
            {detailsAccount && <AccountDetailsDialog account={detailsAccount} onClose={() => setDetailsId(null)} />}
            {removeAccount && (
                <RemoveAccountDialog
                    account={removeAccount}
                    isActive={removeAccount.id === currentId}
                    controller={controller}
                    onClose={() => setRemoveId(null)}
                />
            )}
        </div>
    );
};
AccountsView.displayName = 'AccountsView';

/* -------------------------------------------------------------------------- */
/* Git configuration view                                                      */
/* -------------------------------------------------------------------------- */

export interface GitConfigViewProps {
    controller: AccountsController;
    options: GitSwitchOptions;
    onOptionsChange: (next: GitSwitchOptions) => void;
    onOpenAccounts: () => void;
}

export const GitConfigView: React.FC<GitConfigViewProps> = ({ controller, options, onOptionsChange, onOpenAccounts }) => {
    const { accounts, current, status, busy, needsSignin, error, notice, warnings, signinFeedback } = controller;
    const anyBusy = busy !== null;
    const needsSigninList = signinUsers(accounts, status, needsSignin);
    const activeAccount = current ?? accounts.find(account => account.isDefault) ?? null;
    const signedIn = status?.ghSignedInAccounts ?? [];
    const applying = activeAccount ? busy === `switch:${activeAccount.id}` : false;
    const pushMode = status?.repoPushAccount
        ? 'Per-project credentials'
        : status?.pushAccount
            ? 'Active gh account'
            : status?.ghAvailable === false
                ? 'gh CLI unavailable'
                : 'Not configured';

    const setOption = <K extends keyof GitSwitchOptions>(key: K, value: GitSwitchOptions[K]): void => {
        onOptionsChange({ ...options, [key]: value });
    };

    return (
        <div className="wa-view wa-git-view">
            <div className="wa-view-head">
                <div className="wa-view-title-wrap">
                    <h2 className="wa-view-title">Git configuration</h2>
                    <p className="wa-view-sub">Identity, GitHub authentication and push behavior for this project</p>
                </div>
            </div>

            {error && (
                <WaAlert tone="error">
                    <div>{error}</div>
                    <button type="button" className="wa-link-btn" onClick={() => void controller.load(true)}>Retry</button>
                </WaAlert>
            )}
            {warnings.length > 0 && (
                <WaAlert tone="warning">
                    {warnings.map(warning => <div key={warning}>{warning}</div>)}
                </WaAlert>
            )}
            {notice && !signinFeedback && <WaAlert tone="success">{notice}</WaAlert>}

            <section className="wa-group" aria-labelledby="wa-git-identity-title">
                <div className="wa-group-head">
                    <span className="wa-group-index">1</span>
                    <div>
                        <h3 id="wa-git-identity-title" className="wa-group-title">Account Identity</h3>
                        <p className="wa-group-sub">Who commits in this repository</p>
                    </div>
                </div>
                <div className="wa-card">
                    <div className="wa-state-card">
                        <div className="wa-kv-row">
                            <span className="wa-kv-key">Project commits as</span>
                            <span className="wa-kv-val" title={commitLabel(status)}>{commitLabel(status)}</span>
                        </div>
                        <div className="wa-kv-row">
                            <span className="wa-kv-key">Account</span>
                            <span className="wa-kv-val">
                                {activeAccount ? activeAccount.name : 'No active account'}
                                {activeAccount?.isDefault && <span className="wa-badge wa-badge-inline">Default</span>}
                            </span>
                        </div>
                    </div>
                    <WaSwitch
                        checked={options.applyGitLocal}
                        onChange={checked => setOption('applyGitLocal', checked)}
                        label="Commit as this account in this project"
                        description="Writes user.name and user.email to this repository's local .git/config."
                    />
                    <WaSwitch
                        checked={options.applyGitGlobal}
                        onChange={checked => setOption('applyGitGlobal', checked)}
                        tone="warning"
                        label="Also change my global Git identity"
                        description="Updates ~/.gitconfig for every Git repository on this computer."
                    />
                    {options.applyGitGlobal && (
                        <WaAlert tone="warning" className="wa-inline-alert">
                            Global identity affects all repositories on this machine, not just this project.
                        </WaAlert>
                    )}
                </div>
            </section>

            <section className="wa-group" aria-labelledby="wa-git-auth-title">
                <div className="wa-group-head">
                    <span className="wa-group-index">2</span>
                    <div>
                        <h3 id="wa-git-auth-title" className="wa-group-title">GitHub Authentication</h3>
                        <p className="wa-group-sub">gh CLI login used for pushes and GitHub commands</p>
                    </div>
                </div>
                <div className="wa-card">
                    <div className="wa-state-card">
                        <div className="wa-kv-row">
                            <span className="wa-kv-key">gh active account</span>
                            <span className={`wa-kv-val ${status && !status.ghAvailable ? 'wa-tone-warn' : ''}`}>{ghActiveLabel(status)}</span>
                        </div>
                        <div className="wa-kv-row">
                            <span className="wa-kv-key">Signed in</span>
                            <span className="wa-kv-val">
                                {signedIn.length > 0
                                    ? signedIn.map(user => <span key={user} className="wa-chip wa-chip-ok">{user}</span>)
                                    : <span className="wa-muted">{status?.ghAvailable === false ? 'gh unavailable' : 'None detected'}</span>}
                            </span>
                        </div>
                    </div>
                    <WaSwitch
                        checked={options.applyGithubLogin}
                        onChange={checked => setOption('applyGithubLogin', checked)}
                        label="Switch my GitHub login"
                        description="Runs gh auth switch so pushes and gh commands use the selected account."
                    />
                    {signinFeedback && <WaAlert tone="info" className="wa-inline-alert">{signinFeedback}</WaAlert>}
                    {needsSigninList.length > 0 && (
                        <div className="wa-signin-box">
                            {needsSigninList.map(username => (
                                <div className="wa-signin-row" key={username}>
                                    <span>Not signed in as <strong>{username}</strong></span>
                                    <button
                                        type="button"
                                        className="wa-btn wa-btn-sm"
                                        onClick={() => void controller.signin(username)}
                                        disabled={anyBusy}
                                    >
                                        {busy === `signin:${username}` ? 'Opening…' : 'Sign in'}
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </section>

            <section className="wa-group" aria-labelledby="wa-git-push-title">
                <div className="wa-group-head">
                    <span className="wa-group-index">3</span>
                    <div>
                        <h3 id="wa-git-push-title" className="wa-group-title">Push Preferences</h3>
                        <p className="wa-group-sub">Which credentials Git uses when pushing</p>
                    </div>
                </div>
                <div className="wa-card">
                    <div className="wa-state-card">
                        <div className="wa-kv-row">
                            <span className="wa-kv-key">Pushes as</span>
                            <span className="wa-kv-val">
                                {status?.pushAccount ?? 'Unknown'}
                                {status?.repoPushAccount && <span className="wa-badge wa-badge-inline">This project</span>}
                            </span>
                        </div>
                        <div className="wa-kv-row">
                            <span className="wa-kv-key">Current mode</span>
                            <span className="wa-kv-val">{pushMode}</span>
                        </div>
                    </div>
                    {status?.mismatch && (
                        <WaAlert tone="warning" className="wa-inline-alert">
                            Commits as {status.expectedAccount ?? commitLabel(status)}, pushes as {status.pushAccount ?? 'unknown'}.
                        </WaAlert>
                    )}
                    <WaSwitch
                        checked={options.applyRepoCredentials}
                        onChange={checked => setOption('applyRepoCredentials', checked)}
                        label="Use per-project push credentials"
                        description={
                            options.applyRepoCredentials
                                ? 'On next switch: writes a repo-local credential helper that reads gh auth token for the selected account; other projects keep using the active gh login.'
                                : 'Off: pushes use the active gh account; other projects and gh commands share that login.'
                        }
                    />
                </div>
            </section>

            <div className="wa-git-actions">
                <button
                    type="button"
                    className="wa-btn wa-btn-primary"
                    onClick={() => {
                        if (activeAccount) {
                            void controller.switchAccount(activeAccount, options);
                        }
                    }}
                    disabled={!activeAccount || anyBusy}
                >
                    {applying ? 'Applying…' : activeAccount ? `Apply ${activeAccount.name} with these settings` : 'No account to apply'}
                </button>
                <p className="wa-hint">
                    {activeAccount
                        ? 'Applies the active account to this project using the options above.'
                        : 'Add an account before applying Git settings.'}
                </p>
                {accounts.length === 0 && (
                    <button type="button" className="wa-link-btn" onClick={onOpenAccounts}>
                        <WaIcon name="account" />
                        <span>Go to Accounts</span>
                    </button>
                )}
            </div>
        </div>
    );
};
GitConfigView.displayName = 'GitConfigView';
