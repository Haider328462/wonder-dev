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
import { describeError } from './wonder-ui-utils.js';
import { formatAccountDate, WaAlert, WaAvatar, WaIcon, WaModal, WaSwitch } from './wonder-ui-primitives.js';
/**
 * Defaults preserved from the original Accounts panel: this project and the
 * GitHub login are switched, while the global git identity and per-repo
 * credentials are opt-in.
 */
export const DEFAULT_SWITCH_OPTIONS = {
    applyGitLocal: true,
    applyGitGlobal: false,
    applyGithubLogin: true,
    applyRepoCredentials: false
};
function commitLabel(status) {
    var _a, _b;
    if (!status) {
        return 'Loading…';
    }
    if (status.commitName && status.commitEmail) {
        return `${status.commitName} <${status.commitEmail}>`;
    }
    return (_b = (_a = status.commitEmail) !== null && _a !== void 0 ? _a : status.commitName) !== null && _b !== void 0 ? _b : 'Not configured';
}
function ghActiveLabel(status) {
    var _a;
    if (!status) {
        return 'Checking…';
    }
    if (!status.ghAvailable) {
        return 'gh CLI unavailable';
    }
    return (_a = status.ghActiveAccount) !== null && _a !== void 0 ? _a : 'No active gh account';
}
function describeSwitch(result, account) {
    var _a, _b, _c;
    const changes = [];
    if (result.gitWrittenLocal) {
        changes.push(`this project commits as ${account.gitName} <${account.gitEmail}>`);
    }
    if (result.gitWrittenGlobal) {
        changes.push('global git identity updated');
    }
    if (result.githubLoginSwitched) {
        changes.push(`gh active account is now ${(_a = result.githubActiveAccount) !== null && _a !== void 0 ? _a : account.githubUsername}`);
    }
    else if (result.githubActiveAccount) {
        changes.push(`gh active account already ${result.githubActiveAccount}`);
    }
    if (result.repoCredentialsWritten) {
        changes.push(`this project pushes as ${account.githubUsername}`);
    }
    if (changes.length === 0) {
        return `Switched to ${account.name} (nothing changed).`;
    }
    const who = (_c = (_b = result.githubActiveAccount) !== null && _b !== void 0 ? _b : account.githubUsername) !== null && _c !== void 0 ? _c : account.gitName;
    return `Now committing and pushing as ${who}: ${changes.join('; ')}.`;
}
function signinUsers(accounts, status, needsSignin) {
    var _a;
    const signedIn = new Set((_a = status === null || status === void 0 ? void 0 : status.ghSignedInAccounts) !== null && _a !== void 0 ? _a : []);
    const users = new Set();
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
function githubStateFor(account, status) {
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
export function useAccountsController(runtime) {
    const { client, workspaceRoot: root, shell, terminal: terminalService } = runtime;
    const [accounts, setAccounts] = React.useState([]);
    const [current, setCurrent] = React.useState(null);
    const [status, setStatus] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [loaded, setLoaded] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [notice, setNotice] = React.useState(null);
    const [warnings, setWarnings] = React.useState([]);
    const [needsSignin, setNeedsSignin] = React.useState(null);
    const [signinFeedback, setSigninFeedback] = React.useState(null);
    const [busy, setBusy] = React.useState(null);
    const selfChangeRef = React.useRef(false);
    const fireAccountsChanged = React.useCallback(() => {
        // Let sibling controllers refresh without reloading ourselves for our own mutation.
        selfChangeRef.current = true;
        try {
            client.fireAccountsChanged();
        }
        finally {
            selfChangeRef.current = false;
        }
    }, [client]);
    const load = React.useCallback(async (showSpinner = true) => {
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
            setAccounts(list !== null && list !== void 0 ? list : []);
            setCurrent(cur !== null && cur !== void 0 ? cur : null);
            setStatus(repoStatus !== null && repoStatus !== void 0 ? repoStatus : null);
            setLoaded(true);
            setError(null);
            return true;
        }
        catch (e) {
            setError(describeError(e));
            return false;
        }
        finally {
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
    const clearFeedback = React.useCallback(() => {
        setError(null);
        setNotice(null);
        setWarnings([]);
        setNeedsSignin(null);
        setSigninFeedback(null);
    }, []);
    const addAccount = React.useCallback(async (request) => {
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
        }
        catch (e) {
            const message = describeError(e);
            setError(message);
            return { ok: false, error: message };
        }
        finally {
            setBusy(null);
        }
    }, [root, client, load]);
    const switchAccount = React.useCallback(async (account, options) => {
        var _a;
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
            const request = {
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
            setWarnings((_a = result.warnings) !== null && _a !== void 0 ? _a : []);
            fireAccountsChanged();
            return { ok: true };
        }
        catch (e) {
            const message = describeError(e);
            setError(message);
            return { ok: false, error: message };
        }
        finally {
            setBusy(null);
        }
    }, [root, client, load]);
    const setDefaultAccount = React.useCallback(async (account, options) => {
        var _a;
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
            setWarnings((_a = result.warnings) !== null && _a !== void 0 ? _a : []);
            fireAccountsChanged();
            return { ok: true };
        }
        catch (e) {
            const message = describeError(e);
            setError(message);
            await load(false);
            return { ok: false, error: message };
        }
        finally {
            setBusy(null);
        }
    }, [root, client, load]);
    const deleteAccount = React.useCallback(async (account) => {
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
        }
        catch (e) {
            const message = describeError(e);
            setError(message);
            return { ok: false, error: message };
        }
        finally {
            setBusy(null);
        }
    }, [root, client, load]);
    const signin = React.useCallback(async (username) => {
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
        }
        catch (e) {
            setError(describeError(e));
        }
        finally {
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
const GithubStatusLine = ({ account, status }) => {
    const state = githubStateFor(account, status);
    return (React.createElement("span", { className: `wa-gh-status wa-gh-status-${state.tone}` },
        React.createElement("span", { className: "wa-dot", "aria-hidden": "true" }),
        React.createElement("span", null, state.label),
        account.githubUsername && state.tone !== 'muted' && (React.createElement("span", { className: "wa-gh-handle" },
            "@",
            account.githubUsername)),
        account.githubUsername && state.tone === 'muted' && (React.createElement("span", { className: "wa-gh-handle" },
            "@",
            account.githubUsername))));
};
const AccountMenu = ({ account, anchor, busy, onClose, onSetDefault, onDetails, onRemove }) => {
    const menuRef = React.useRef(null);
    const [position, setPosition] = React.useState({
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
        const firstItem = menu.querySelector('button:not([disabled])');
        firstItem === null || firstItem === void 0 ? void 0 : firstItem.focus();
    }, [anchor]);
    React.useEffect(() => {
        const onPointerDown = (event) => {
            var _a;
            const target = event.target;
            if (!target) {
                return;
            }
            if ((_a = menuRef.current) === null || _a === void 0 ? void 0 : _a.contains(target)) {
                return;
            }
            if (target.closest(`[data-account-menu="${account.id}"]`)) {
                return;
            }
            onClose();
        };
        const onKeyDown = (event) => {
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
    const onMenuKeyDown = (event) => {
        var _a, _b;
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
            return;
        }
        const items = Array.from((_b = (_a = menuRef.current) === null || _a === void 0 ? void 0 : _a.querySelectorAll('button:not([disabled])')) !== null && _b !== void 0 ? _b : []);
        if (items.length === 0) {
            return;
        }
        event.preventDefault();
        const index = items.indexOf(document.activeElement);
        let next = 0;
        if (event.key === 'ArrowDown') {
            next = (index + 1 + items.length) % items.length;
        }
        else if (event.key === 'ArrowUp') {
            next = (index - 1 + items.length) % items.length;
        }
        else if (event.key === 'End') {
            next = items.length - 1;
        }
        items[next].focus();
    };
    const choose = (action) => {
        onClose();
        action();
    };
    return createPortal(React.createElement("div", { ref: menuRef, className: "wa-menu", role: "menu", "aria-label": `Actions for ${account.name}`, style: { left: position.left, top: position.top }, onKeyDown: onMenuKeyDown },
        React.createElement("button", { type: "button", role: "menuitem", className: "wa-menu-item", disabled: busy || account.isDefault, onClick: () => choose(onSetDefault) },
            React.createElement(WaIcon, { name: "star-full" }),
            React.createElement("span", null, account.isDefault ? 'Default account' : 'Set as Default'),
            account.isDefault && React.createElement(WaIcon, { name: "check", className: "wa-menu-check" })),
        React.createElement("button", { type: "button", role: "menuitem", className: "wa-menu-item", disabled: busy, onClick: () => choose(onDetails) },
            React.createElement(WaIcon, { name: "info" }),
            React.createElement("span", null, "Account Details")),
        React.createElement("div", { className: "wa-menu-divider", role: "separator" }),
        React.createElement("button", { type: "button", role: "menuitem", className: "wa-menu-item wa-menu-item-danger", disabled: busy, onClick: () => choose(onRemove) },
            React.createElement(WaIcon, { name: "trash" }),
            React.createElement("span", null, "Remove Account"))), document.body);
};
/* -------------------------------------------------------------------------- */
/* Add account dialog                                                          */
/* -------------------------------------------------------------------------- */
const AddAccountDialog = ({ controller, onClose }) => {
    const [name, setName] = React.useState('');
    const [gitName, setGitName] = React.useState('');
    const [gitEmail, setGitEmail] = React.useState('');
    const [githubUsername, setGithubUsername] = React.useState('');
    const [isDefault, setIsDefault] = React.useState(false);
    const [formError, setFormError] = React.useState(null);
    const adding = controller.busy === 'add';
    const canSubmit = !adding && name.trim().length > 0 && gitName.trim().length > 0 && gitEmail.trim().length > 0;
    const onSubmit = async (event) => {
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
        }
        else {
            setFormError(result.error);
        }
    };
    return (React.createElement(WaModal, { title: "Add Account", subtitle: "Save a Git identity and optional GitHub login for switching.", icon: "account", onClose: onClose, busy: adding },
        React.createElement("form", { className: "wa-form wonder-accounts-form", onSubmit: event => void onSubmit(event) },
            formError && React.createElement(WaAlert, { tone: "error" }, formError),
            React.createElement("label", { className: "wa-field" },
                React.createElement("span", { className: "wa-field-label" }, "Account name"),
                React.createElement("input", { className: "wa-input", value: name, onChange: event => setName(event.target.value), placeholder: "e.g. Work", disabled: adding, autoComplete: "off" })),
            React.createElement("div", { className: "wa-field-row" },
                React.createElement("label", { className: "wa-field" },
                    React.createElement("span", { className: "wa-field-label" }, "Git user name"),
                    React.createElement("input", { className: "wa-input", value: gitName, onChange: event => setGitName(event.target.value), placeholder: "e.g. Haider", disabled: adding, autoComplete: "off" })),
                React.createElement("label", { className: "wa-field" },
                    React.createElement("span", { className: "wa-field-label" }, "Git email"),
                    React.createElement("input", { className: "wa-input", value: gitEmail, onChange: event => setGitEmail(event.target.value), placeholder: "you@example.com", disabled: adding, autoComplete: "off" }))),
            React.createElement("label", { className: "wa-field" },
                React.createElement("span", { className: "wa-field-label" },
                    "GitHub username ",
                    React.createElement("span", { className: "wa-optional" }, "optional")),
                React.createElement("input", { className: "wa-input", value: githubUsername, onChange: event => setGithubUsername(event.target.value), placeholder: "e.g. Haider328462", disabled: adding, autoComplete: "off" })),
            React.createElement(WaSwitch, { checked: isDefault, onChange: setIsDefault, disabled: adding, label: "Make default account", description: "New workspaces and the default scope will start with this account." }),
            React.createElement("div", { className: "wa-form-actions" },
                React.createElement("button", { type: "button", className: "wa-btn wa-btn-ghost", onClick: onClose, disabled: adding }, "Cancel"),
                React.createElement("button", { type: "submit", className: "wa-btn wa-btn-primary", disabled: !canSubmit }, adding ? 'Adding…' : 'Add Account')))));
};
const AccountDetailsDialog = ({ account, onClose }) => (React.createElement(WaModal, { title: "Account Details", subtitle: account.name, icon: "account", onClose: onClose },
    React.createElement("dl", { className: "wa-kv-list" },
        React.createElement("div", { className: "wa-kv-row" },
            React.createElement("dt", null, "Name"),
            React.createElement("dd", null, account.name)),
        React.createElement("div", { className: "wa-kv-row" },
            React.createElement("dt", null, "Git identity"),
            React.createElement("dd", { className: "wa-mono" },
                account.gitName,
                " <",
                account.gitEmail,
                ">")),
        React.createElement("div", { className: "wa-kv-row" },
            React.createElement("dt", null, "GitHub"),
            React.createElement("dd", null, account.githubUsername ? `@${account.githubUsername}` : 'Not linked')),
        React.createElement("div", { className: "wa-kv-row" },
            React.createElement("dt", null, "Default"),
            React.createElement("dd", null, account.isDefault ? 'Yes' : 'No')),
        React.createElement("div", { className: "wa-kv-row" },
            React.createElement("dt", null, "Created"),
            React.createElement("dd", null, formatAccountDate(account.createdAt)))),
    React.createElement("div", { className: "wa-form-actions" },
        React.createElement("button", { type: "button", className: "wa-btn wa-btn-primary", onClick: onClose }, "Done"))));
const RemoveAccountDialog = ({ account, isActive, controller, onClose }) => {
    const [dialogError, setDialogError] = React.useState(null);
    const deleting = controller.busy === `delete:${account.id}`;
    const confirm = async () => {
        setDialogError(null);
        const result = await controller.deleteAccount(account);
        if (result.ok) {
            onClose();
        }
        else {
            setDialogError(result.error);
        }
    };
    return (React.createElement(WaModal, { title: "Remove Account", subtitle: "This only removes the saved account from Wonder Dev.", icon: "trash", onClose: onClose, busy: deleting, footer: (React.createElement(React.Fragment, null,
            React.createElement("button", { type: "button", className: "wa-btn wa-btn-ghost", onClick: onClose, disabled: deleting }, "Cancel"),
            React.createElement("button", { type: "button", className: "wa-btn wa-btn-danger", onClick: () => void confirm(), disabled: deleting }, deleting ? 'Removing…' : 'Remove Account'))) },
        React.createElement("div", { className: "wa-remove-target" },
            React.createElement(WaAvatar, { name: account.name, size: "md" }),
            React.createElement("div", { className: "wa-remove-target-text" },
                React.createElement("strong", null, account.name),
                React.createElement("span", { className: "wa-meta" },
                    account.gitName,
                    " <",
                    account.gitEmail,
                    ">"),
                account.githubUsername && React.createElement("span", { className: "wa-meta" },
                    "GitHub @",
                    account.githubUsername)),
            React.createElement("div", { className: "wa-badge-stack" },
                isActive && React.createElement("span", { className: "wa-badge wa-badge-accent" }, "Active"),
                account.isDefault && React.createElement("span", { className: "wa-badge" }, "Default"))),
        React.createElement("p", { className: "wa-dialog-copy" },
            "Remove ",
            React.createElement("strong", null, account.name),
            "? GitHub credentials stay in ",
            React.createElement("span", { className: "wa-mono" }, "gh"),
            ", and existing Git configuration in this project is not changed."),
        isActive && (React.createElement(WaAlert, { tone: "warning" }, "This is the currently active account. After removal, Wonder Dev falls back to the default (or first remaining) account.")),
        dialogError && React.createElement(WaAlert, { tone: "error" }, dialogError)));
};
export const AccountsView = ({ controller, options, onOpenGitConfig }) => {
    var _a, _b, _c, _d, _e, _f, _g;
    const { accounts, current, status, loading, loaded, error, notice, warnings, needsSignin, signinFeedback, busy } = controller;
    const [addOpen, setAddOpen] = React.useState(false);
    const [detailsId, setDetailsId] = React.useState(null);
    const [removeId, setRemoveId] = React.useState(null);
    const [menu, setMenu] = React.useState(null);
    const currentId = (_a = current === null || current === void 0 ? void 0 : current.id) !== null && _a !== void 0 ? _a : null;
    const activeAccount = (_b = accounts.find(account => account.id === currentId)) !== null && _b !== void 0 ? _b : (current && accounts.every(a => a.id !== current.id) ? current : undefined);
    const otherAccounts = accounts.filter(account => account.id !== (activeAccount === null || activeAccount === void 0 ? void 0 : activeAccount.id));
    const needsSigninList = signinUsers(accounts, status, needsSignin);
    const detailsAccount = detailsId ? (_c = accounts.find(account => account.id === detailsId)) !== null && _c !== void 0 ? _c : null : null;
    const removeAccount = removeId ? (_d = accounts.find(account => account.id === removeId)) !== null && _d !== void 0 ? _d : null : null;
    const anyBusy = busy !== null;
    const openMenu = (account, button) => {
        const anchor = button.getBoundingClientRect();
        setMenu(currentMenu => (currentMenu === null || currentMenu === void 0 ? void 0 : currentMenu.accountId) === account.id ? null : { accountId: account.id, anchor });
    };
    const menuAccount = menu ? (_e = accounts.find(account => account.id === menu.accountId)) !== null && _e !== void 0 ? _e : null : null;
    return (React.createElement("div", { className: "wa-view wa-accounts-view wonder-accounts-panel" },
        React.createElement("div", { className: "wa-view-head" },
            React.createElement("div", { className: "wa-view-title-wrap" },
                React.createElement("h2", { className: "wa-view-title" },
                    "Accounts",
                    React.createElement("span", { className: "wa-count-pill", title: `${accounts.length} saved accounts` }, accounts.length)),
                React.createElement("p", { className: "wa-view-sub" }, "Git & GitHub identities")),
            React.createElement("button", { type: "button", className: "wa-btn wa-btn-primary wa-add-account-btn", onClick: () => setAddOpen(true), disabled: !loaded && loading },
                React.createElement(WaIcon, { name: "add" }),
                React.createElement("span", null, "Add Account"))),
        error && (React.createElement(WaAlert, { tone: "error" },
            React.createElement("div", null, error),
            React.createElement("button", { type: "button", className: "wa-link-btn", onClick: () => void controller.load(true), disabled: loading }, loading ? 'Retrying…' : 'Retry'))),
        warnings.length > 0 && (React.createElement(WaAlert, { tone: "warning" }, warnings.map(warning => React.createElement("div", { key: warning }, warning)))),
        notice && !signinFeedback && React.createElement(WaAlert, { tone: "success" }, notice),
        signinFeedback && React.createElement(WaAlert, { tone: "info" }, signinFeedback),
        loading && !loaded ? (React.createElement("div", { className: "wa-loading-list", "aria-live": "polite" },
            React.createElement("div", { className: "wa-skeleton wa-skeleton-card" }),
            React.createElement("div", { className: "wa-skeleton wa-skeleton-row" }),
            React.createElement("div", { className: "wa-skeleton wa-skeleton-row" }),
            React.createElement("span", { className: "wa-sr" }, "Loading accounts\u2026"))) : loaded && accounts.length === 0 ? (React.createElement("div", { className: "wa-empty-card" },
            React.createElement("span", { className: "wa-empty-icon" },
                React.createElement(WaIcon, { name: "account" })),
            React.createElement("strong", null, "No accounts yet"),
            React.createElement("p", null, "Add a Git identity to switch commit identity and GitHub login per project."),
            React.createElement("button", { type: "button", className: "wa-btn wa-btn-primary", onClick: () => setAddOpen(true) },
                React.createElement(WaIcon, { name: "add" }),
                React.createElement("span", null, "Add Account")))) : (React.createElement(React.Fragment, null,
            activeAccount && (React.createElement("section", { className: "wa-section", "aria-label": "Active account" },
                React.createElement("div", { className: "wa-section-label" }, "Active account"),
                React.createElement("div", { className: "wa-active-card wonder-accounts-entry wonder-accounts-entry--active" },
                    React.createElement("div", { className: "wa-active-top" },
                        React.createElement(WaAvatar, { name: activeAccount.name, size: "lg" }),
                        React.createElement("div", { className: "wa-active-copy" },
                            React.createElement("div", { className: "wa-name-line" },
                                React.createElement("strong", { className: "wa-account-name" }, activeAccount.name),
                                React.createElement("span", { className: "wa-badge wa-badge-accent" }, "Active"),
                                activeAccount.isDefault && React.createElement("span", { className: "wa-badge" }, "Default")),
                            React.createElement("div", { className: "wa-meta wa-email", title: activeAccount.gitEmail }, activeAccount.gitEmail),
                            React.createElement(GithubStatusLine, { account: activeAccount, status: status })),
                        React.createElement("button", { type: "button", className: "wa-icon-btn wa-kebab", "data-account-menu": activeAccount.id, "aria-label": `More actions for ${activeAccount.name}`, "aria-haspopup": "menu", "aria-expanded": (menu === null || menu === void 0 ? void 0 : menu.accountId) === activeAccount.id, title: "More actions", disabled: anyBusy, onClick: event => openMenu(activeAccount, event.currentTarget) },
                            React.createElement(WaIcon, { name: "ellipsis" }))),
                    React.createElement("div", { className: "wa-active-meta" },
                        React.createElement("div", { className: "wa-mini-row" },
                            React.createElement("span", { className: "wa-mini-key" }, "Git identity"),
                            React.createElement("span", { className: "wa-mini-val", title: `${activeAccount.gitName} <${activeAccount.gitEmail}>` }, activeAccount.gitName)),
                        React.createElement("div", { className: "wa-mini-row" },
                            React.createElement("span", { className: "wa-mini-key" }, "Project commit"),
                            React.createElement("span", { className: "wa-mini-val", title: commitLabel(status) }, commitLabel(status))))))),
            needsSigninList.length > 0 && (React.createElement(WaAlert, { tone: "warning", icon: "github" },
                React.createElement("div", { className: "wa-signin-title" }, "GitHub sign-in needed"),
                needsSigninList.map(username => (React.createElement("div", { className: "wa-signin-row", key: username },
                    React.createElement("span", null,
                        "Not signed in as ",
                        React.createElement("strong", null, username)),
                    React.createElement("button", { type: "button", className: "wa-btn wa-btn-sm", onClick: () => void controller.signin(username), disabled: anyBusy }, busy === `signin:${username}` ? 'Opening…' : 'Sign in')))))),
            otherAccounts.length > 0 && (React.createElement("section", { className: "wa-section", "aria-label": "Other accounts" },
                React.createElement("div", { className: "wa-section-label" }, activeAccount ? 'Other accounts' : 'Saved accounts'),
                React.createElement("div", { className: "wa-account-list" }, otherAccounts.map(account => {
                    const switching = busy === `switch:${account.id}` || busy === `default:${account.id}`;
                    return (React.createElement("div", { key: account.id, className: "wa-account-row wonder-accounts-entry" },
                        React.createElement("div", { className: "wa-account-main" },
                            React.createElement(WaAvatar, { name: account.name, size: "sm" }),
                            React.createElement("div", { className: "wa-account-text" },
                                React.createElement("div", { className: "wa-name-line" },
                                    React.createElement("span", { className: "wa-account-name" }, account.name),
                                    account.isDefault && React.createElement("span", { className: "wa-badge" }, "Default")),
                                React.createElement("div", { className: "wa-meta wa-email", title: account.gitEmail }, account.gitEmail),
                                React.createElement(GithubStatusLine, { account: account, status: status }))),
                        React.createElement("div", { className: "wa-account-actions" },
                            React.createElement("button", { type: "button", className: "wa-btn wa-btn-sm wa-switch-btn", onClick: () => {
                                    setMenu(null);
                                    void controller.switchAccount(account, options);
                                }, disabled: anyBusy, title: `Switch to ${account.name}` }, switching ? 'Switching…' : 'Switch'),
                            React.createElement("button", { type: "button", className: "wa-icon-btn wa-kebab", "data-account-menu": account.id, "aria-label": `More actions for ${account.name}`, "aria-haspopup": "menu", "aria-expanded": (menu === null || menu === void 0 ? void 0 : menu.accountId) === account.id, title: "More actions", disabled: anyBusy, onClick: event => openMenu(account, event.currentTarget) },
                                React.createElement(WaIcon, { name: "ellipsis" })))));
                })))),
            React.createElement("div", { className: "wa-view-foot" },
                (status === null || status === void 0 ? void 0 : status.mismatch) && (React.createElement(WaAlert, { tone: "warning" },
                    "Commits as ", (_f = status.expectedAccount) !== null && _f !== void 0 ? _f : commitLabel(status),
                    ", pushes as ", (_g = status.pushAccount) !== null && _g !== void 0 ? _g : 'unknown',
                    ".")),
                React.createElement("button", { type: "button", className: "wa-link-btn", onClick: onOpenGitConfig },
                    React.createElement(WaIcon, { name: "settings-gear" }),
                    React.createElement("span", null, "Configure identity, GitHub login & push preferences"))))),
        menu && menuAccount && (React.createElement(AccountMenu, { account: menuAccount, anchor: menu.anchor, busy: anyBusy, onClose: () => setMenu(null), onSetDefault: () => void controller.setDefaultAccount(menuAccount, options), onDetails: () => setDetailsId(menuAccount.id), onRemove: () => setRemoveId(menuAccount.id) })),
        addOpen && React.createElement(AddAccountDialog, { controller: controller, onClose: () => setAddOpen(false) }),
        detailsAccount && React.createElement(AccountDetailsDialog, { account: detailsAccount, onClose: () => setDetailsId(null) }),
        removeAccount && (React.createElement(RemoveAccountDialog, { account: removeAccount, isActive: removeAccount.id === currentId, controller: controller, onClose: () => setRemoveId(null) }))));
};
AccountsView.displayName = 'AccountsView';
export const GitConfigView = ({ controller, options, onOptionsChange, onOpenAccounts }) => {
    var _a, _b, _c, _d, _e;
    const { accounts, current, status, busy, needsSignin, error, notice, warnings, signinFeedback } = controller;
    const anyBusy = busy !== null;
    const needsSigninList = signinUsers(accounts, status, needsSignin);
    const activeAccount = (_a = current !== null && current !== void 0 ? current : accounts.find(account => account.isDefault)) !== null && _a !== void 0 ? _a : null;
    const signedIn = (_b = status === null || status === void 0 ? void 0 : status.ghSignedInAccounts) !== null && _b !== void 0 ? _b : [];
    const applying = activeAccount ? busy === `switch:${activeAccount.id}` : false;
    const pushMode = (status === null || status === void 0 ? void 0 : status.repoPushAccount)
        ? 'Per-project credentials'
        : (status === null || status === void 0 ? void 0 : status.pushAccount)
            ? 'Active gh account'
            : (status === null || status === void 0 ? void 0 : status.ghAvailable) === false
                ? 'gh CLI unavailable'
                : 'Not configured';
    const setOption = (key, value) => {
        onOptionsChange(Object.assign(Object.assign({}, options), { [key]: value }));
    };
    return (React.createElement("div", { className: "wa-view wa-git-view" },
        React.createElement("div", { className: "wa-view-head" },
            React.createElement("div", { className: "wa-view-title-wrap" },
                React.createElement("h2", { className: "wa-view-title" }, "Git configuration"),
                React.createElement("p", { className: "wa-view-sub" }, "Identity, GitHub authentication and push behavior for this project"))),
        error && (React.createElement(WaAlert, { tone: "error" },
            React.createElement("div", null, error),
            React.createElement("button", { type: "button", className: "wa-link-btn", onClick: () => void controller.load(true) }, "Retry"))),
        warnings.length > 0 && (React.createElement(WaAlert, { tone: "warning" }, warnings.map(warning => React.createElement("div", { key: warning }, warning)))),
        notice && !signinFeedback && React.createElement(WaAlert, { tone: "success" }, notice),
        React.createElement("section", { className: "wa-group", "aria-labelledby": "wa-git-identity-title" },
            React.createElement("div", { className: "wa-group-head" },
                React.createElement("span", { className: "wa-group-index" }, "1"),
                React.createElement("div", null,
                    React.createElement("h3", { id: "wa-git-identity-title", className: "wa-group-title" }, "Account Identity"),
                    React.createElement("p", { className: "wa-group-sub" }, "Who commits in this repository"))),
            React.createElement("div", { className: "wa-card" },
                React.createElement("div", { className: "wa-state-card" },
                    React.createElement("div", { className: "wa-kv-row" },
                        React.createElement("span", { className: "wa-kv-key" }, "Project commits as"),
                        React.createElement("span", { className: "wa-kv-val", title: commitLabel(status) }, commitLabel(status))),
                    React.createElement("div", { className: "wa-kv-row" },
                        React.createElement("span", { className: "wa-kv-key" }, "Account"),
                        React.createElement("span", { className: "wa-kv-val" },
                            activeAccount ? activeAccount.name : 'No active account',
                            (activeAccount === null || activeAccount === void 0 ? void 0 : activeAccount.isDefault) && React.createElement("span", { className: "wa-badge wa-badge-inline" }, "Default")))),
                React.createElement(WaSwitch, { checked: options.applyGitLocal, onChange: checked => setOption('applyGitLocal', checked), label: "Commit as this account in this project", description: "Writes user.name and user.email to this repository's local .git/config." }),
                React.createElement(WaSwitch, { checked: options.applyGitGlobal, onChange: checked => setOption('applyGitGlobal', checked), tone: "warning", label: "Also change my global Git identity", description: "Updates ~/.gitconfig for every Git repository on this computer." }),
                options.applyGitGlobal && (React.createElement(WaAlert, { tone: "warning", className: "wa-inline-alert" }, "Global identity affects all repositories on this machine, not just this project.")))),
        React.createElement("section", { className: "wa-group", "aria-labelledby": "wa-git-auth-title" },
            React.createElement("div", { className: "wa-group-head" },
                React.createElement("span", { className: "wa-group-index" }, "2"),
                React.createElement("div", null,
                    React.createElement("h3", { id: "wa-git-auth-title", className: "wa-group-title" }, "GitHub Authentication"),
                    React.createElement("p", { className: "wa-group-sub" }, "gh CLI login used for pushes and GitHub commands"))),
            React.createElement("div", { className: "wa-card" },
                React.createElement("div", { className: "wa-state-card" },
                    React.createElement("div", { className: "wa-kv-row" },
                        React.createElement("span", { className: "wa-kv-key" }, "gh active account"),
                        React.createElement("span", { className: `wa-kv-val ${status && !status.ghAvailable ? 'wa-tone-warn' : ''}` }, ghActiveLabel(status))),
                    React.createElement("div", { className: "wa-kv-row" },
                        React.createElement("span", { className: "wa-kv-key" }, "Signed in"),
                        React.createElement("span", { className: "wa-kv-val" }, signedIn.length > 0
                            ? signedIn.map(user => React.createElement("span", { key: user, className: "wa-chip wa-chip-ok" }, user))
                            : React.createElement("span", { className: "wa-muted" }, (status === null || status === void 0 ? void 0 : status.ghAvailable) === false ? 'gh unavailable' : 'None detected')))),
                React.createElement(WaSwitch, { checked: options.applyGithubLogin, onChange: checked => setOption('applyGithubLogin', checked), label: "Switch my GitHub login", description: "Runs gh auth switch so pushes and gh commands use the selected account." }),
                signinFeedback && React.createElement(WaAlert, { tone: "info", className: "wa-inline-alert" }, signinFeedback),
                needsSigninList.length > 0 && (React.createElement("div", { className: "wa-signin-box" }, needsSigninList.map(username => (React.createElement("div", { className: "wa-signin-row", key: username },
                    React.createElement("span", null,
                        "Not signed in as ",
                        React.createElement("strong", null, username)),
                    React.createElement("button", { type: "button", className: "wa-btn wa-btn-sm", onClick: () => void controller.signin(username), disabled: anyBusy }, busy === `signin:${username}` ? 'Opening…' : 'Sign in')))))))),
        React.createElement("section", { className: "wa-group", "aria-labelledby": "wa-git-push-title" },
            React.createElement("div", { className: "wa-group-head" },
                React.createElement("span", { className: "wa-group-index" }, "3"),
                React.createElement("div", null,
                    React.createElement("h3", { id: "wa-git-push-title", className: "wa-group-title" }, "Push Preferences"),
                    React.createElement("p", { className: "wa-group-sub" }, "Which credentials Git uses when pushing"))),
            React.createElement("div", { className: "wa-card" },
                React.createElement("div", { className: "wa-state-card" },
                    React.createElement("div", { className: "wa-kv-row" },
                        React.createElement("span", { className: "wa-kv-key" }, "Pushes as"),
                        React.createElement("span", { className: "wa-kv-val" }, (_c = status === null || status === void 0 ? void 0 : status.pushAccount) !== null && _c !== void 0 ? _c : 'Unknown',
                            (status === null || status === void 0 ? void 0 : status.repoPushAccount) && React.createElement("span", { className: "wa-badge wa-badge-inline" }, "This project"))),
                    React.createElement("div", { className: "wa-kv-row" },
                        React.createElement("span", { className: "wa-kv-key" }, "Current mode"),
                        React.createElement("span", { className: "wa-kv-val" }, pushMode))),
                (status === null || status === void 0 ? void 0 : status.mismatch) && (React.createElement(WaAlert, { tone: "warning", className: "wa-inline-alert" },
                    "Commits as ", (_d = status.expectedAccount) !== null && _d !== void 0 ? _d : commitLabel(status),
                    ", pushes as ", (_e = status.pushAccount) !== null && _e !== void 0 ? _e : 'unknown',
                    ".")),
                React.createElement(WaSwitch, { checked: options.applyRepoCredentials, onChange: checked => setOption('applyRepoCredentials', checked), label: "Use per-project push credentials", description: options.applyRepoCredentials
                        ? 'On next switch: writes a repo-local credential helper that reads gh auth token for the selected account; other projects keep using the active gh login.'
                        : 'Off: pushes use the active gh account; other projects and gh commands share that login.' }))),
        React.createElement("div", { className: "wa-git-actions" },
            React.createElement("button", { type: "button", className: "wa-btn wa-btn-primary", onClick: () => {
                    if (activeAccount) {
                        void controller.switchAccount(activeAccount, options);
                    }
                }, disabled: !activeAccount || anyBusy }, applying ? 'Applying…' : activeAccount ? `Apply ${activeAccount.name} with these settings` : 'No account to apply'),
            React.createElement("p", { className: "wa-hint" }, activeAccount
                ? 'Applies the active account to this project using the options above.'
                : 'Add an account before applying Git settings.'),
            accounts.length === 0 && (React.createElement("button", { type: "button", className: "wa-link-btn", onClick: onOpenAccounts },
                React.createElement(WaIcon, { name: "account" }),
                React.createElement("span", null, "Go to Accounts"))))));
};
GitConfigView.displayName = 'GitConfigView';
//# sourceMappingURL=wonder-accounts-ui.js.map