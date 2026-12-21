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
import { describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';
/**
 * Sidebar panel for switching between Git/GitHub accounts. Lists stored
 * accounts, shows the identity this project commits and pushes as, lets the
 * user add new ones, switch the active account (git config, gh login and
 * optional per-project push credentials) and delete accounts.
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
    const { root, pick } = usePickedRoot(roots);
    return (React.createElement(WonderAccountsPanel, { key: root !== null && root !== void 0 ? root : '__no_workspace__', widget: widget, root: root, roots: roots, onSelectRoot: pick }));
};
WonderAccountsHost.displayName = 'WonderAccountsHost';
function commitLabel(status) {
    var _a, _b;
    if (status.commitName && status.commitEmail) {
        return `${status.commitName} <${status.commitEmail}>`;
    }
    return (_b = (_a = status.commitEmail) !== null && _a !== void 0 ? _a : status.commitName) !== null && _b !== void 0 ? _b : 'not configured';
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
const WonderAccountsPanel = ({ widget, root }) => {
    var _a, _b, _c, _d, _e, _f;
    const { client } = widget;
    const [accounts, setAccounts] = React.useState([]);
    const [current, setCurrent] = React.useState(null);
    const [status, setStatus] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [notice, setNotice] = React.useState(null);
    const [needsSignin, setNeedsSignin] = React.useState(null);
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
        if (!root)
            return;
        setLoading(true);
        setError(null);
        try {
            const [list, cur, repoStatus] = await Promise.all([
                client.accountsList(root),
                client.accountsCurrent(root),
                client.accountsStatus(root),
            ]);
            setAccounts(list);
            setCurrent(cur !== null && cur !== void 0 ? cur : null);
            setStatus(repoStatus !== null && repoStatus !== void 0 ? repoStatus : null);
        }
        catch (e) {
            setError(describeError(e));
        }
        finally {
            setLoading(false);
        }
    }, [root, client]);
    React.useEffect(() => {
        void load();
    }, [load]);
    const buildSwitchRequest = (accountId) => ({
        accountId,
        applyGitLocal,
        applyGitGlobal,
        applyGithubLogin,
        applyRepoCredentials,
        workspaceRoot: root,
    });
    const handleAdd = async (e) => {
        e.preventDefault();
        if (!root)
            return;
        setError(null);
        setAdding(true);
        try {
            const request = {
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
        }
        catch (e) {
            setError(describeError(e));
        }
        finally {
            setAdding(false);
        }
    };
    const handleSwitch = async (account) => {
        if (!root)
            return;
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
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    const handleSetDefault = async (account) => {
        if (!root)
            return;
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
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    const handleDelete = async (id) => {
        if (!root)
            return;
        if (!window.confirm('Delete this account?'))
            return;
        setError(null);
        try {
            await client.accountsDelete(root, { accountId: id });
            await load();
            client.fireAccountsChanged();
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    const handleSignin = async (username) => {
        if (!root)
            return;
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
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    if (!root) {
        return (React.createElement("div", { className: "wonder-accounts-empty" }, "No workspace root selected. Open a folder to manage accounts."));
    }
    const currentId = (_a = current === null || current === void 0 ? void 0 : current.id) !== null && _a !== void 0 ? _a : null;
    const signedIn = new Set((_b = status === null || status === void 0 ? void 0 : status.ghSignedInAccounts) !== null && _b !== void 0 ? _b : []);
    const needsSigninUsers = new Set();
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
    return (React.createElement("div", { className: "wonder-accounts-panel" },
        React.createElement("div", { className: "wonder-accounts-header" },
            React.createElement("h3", null, "Accounts"),
            current && (React.createElement("span", { className: "wonder-accounts-current" },
                "Current: ",
                current.name,
                " (",
                current.gitEmail,
                ")"))),
        notice && React.createElement("div", { className: "wonder-accounts-notice" }, notice),
        error && React.createElement("div", { className: "wonder-accounts-error" }, error),
        status && (React.createElement("div", { className: `wonder-accounts-status ${status.mismatch ? 'wonder-accounts-status--mismatch' : ''}` },
            React.createElement("h4", null, "This project"),
            React.createElement("div", { className: "wonder-accounts-status-row" },
                React.createElement("span", null, "Commits as"),
                React.createElement("strong", null, commitLabel(status))),
            React.createElement("div", { className: "wonder-accounts-status-row" },
                React.createElement("span", null, "gh active"),
                React.createElement("strong", null, (_c = status.ghActiveAccount) !== null && _c !== void 0 ? _c : (status.ghAvailable ? 'no active account' : 'gh CLI unavailable'))),
            React.createElement("div", { className: "wonder-accounts-status-row" },
                React.createElement("span", null, "Pushes as"),
                React.createElement("strong", null, (_d = status.pushAccount) !== null && _d !== void 0 ? _d : 'unknown',
                    status.repoPushAccount
                        ? ' (this project)'
                        : status.pushAccount
                            ? ' (gh active account)'
                            : '')),
            status.mismatch && (React.createElement("div", { className: "wonder-accounts-status-warning" },
                "Commits as ", (_e = status.expectedAccount) !== null && _e !== void 0 ? _e : commitLabel(status),
                ", pushes as ", (_f = status.pushAccount) !== null && _f !== void 0 ? _f : 'unknown')),
            status.warnings
                .filter(warning => !warning.startsWith('Commits as '))
                .map(warning => (React.createElement("div", { key: warning, className: "wonder-accounts-status-warning" }, warning))))),
        needsSigninUsers.size > 0 && (React.createElement("div", { className: "wonder-accounts-signin" }, [...needsSigninUsers].map(username => (React.createElement("div", { key: username, className: "wonder-accounts-signin-row" },
            React.createElement("span", null,
                "Not signed in to gh as ",
                username),
            React.createElement("button", { className: "wonder-accounts-btn wonder-accounts-btn--signin", onClick: () => void handleSignin(username) }, "Sign in")))))),
        React.createElement("div", { className: "wonder-accounts-list" },
            accounts.length === 0 && (React.createElement("div", { className: "wonder-accounts-empty" }, "No accounts yet. Add one below.")),
            accounts.map(account => (React.createElement("div", { key: account.id, className: `wonder-accounts-entry ${currentId === account.id ? 'wonder-accounts-entry--active' : ''}` },
                React.createElement("div", { className: "wonder-accounts-entry-main" },
                    React.createElement("strong", null, account.name),
                    React.createElement("span", { className: "wonder-accounts-entry-meta" },
                        account.gitName,
                        " <",
                        account.gitEmail,
                        ">"),
                    account.githubUsername && (React.createElement("span", { className: "wonder-accounts-entry-meta" },
                        "GitHub: ",
                        account.githubUsername)),
                    account.isDefault && (React.createElement("span", { className: "wonder-accounts-entry-badge" }, "default")),
                    currentId === account.id && (React.createElement("span", { className: "wonder-accounts-entry-badge" }, "active"))),
                React.createElement("div", { className: "wonder-accounts-entry-actions" },
                    currentId !== account.id && (React.createElement("button", { className: "wonder-accounts-btn wonder-accounts-btn--switch", onClick: () => void handleSwitch(account) }, "Switch")),
                    !account.isDefault && (React.createElement("button", { className: "wonder-accounts-btn wonder-accounts-btn--default", onClick: () => void handleSetDefault(account) }, "Set default")),
                    React.createElement("button", { className: "wonder-accounts-btn wonder-accounts-btn--delete", onClick: () => void handleDelete(account.id) }, "Delete")))))),
        React.createElement("div", { className: "wonder-accounts-divider" }),
        React.createElement("form", { className: "wonder-accounts-form", onSubmit: handleAdd },
            React.createElement("h4", null, "Add account"),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null, "Name"),
                React.createElement("input", { value: name, onChange: e => setName(e.target.value), placeholder: "e.g. Work", disabled: adding })),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null, "Git user name"),
                React.createElement("input", { value: gitName, onChange: e => setGitName(e.target.value), placeholder: "e.g. Haider", disabled: adding })),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null, "Git email"),
                React.createElement("input", { value: gitEmail, onChange: e => setGitEmail(e.target.value), placeholder: "e.g. you@example.com", disabled: adding })),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null, "GitHub username"),
                React.createElement("input", { value: githubUsername, onChange: e => setGithubUsername(e.target.value), placeholder: "e.g. Haider328462", disabled: adding })),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: isDefault, onChange: e => setIsDefault(e.target.checked), disabled: adding }),
                    "Make default account")),
            React.createElement("button", { type: "submit", className: "wonder-accounts-btn wonder-accounts-btn--add", disabled: adding || !name || !gitName || !gitEmail }, adding ? 'Adding…' : 'Add account')),
        React.createElement("div", { className: "wonder-accounts-divider" }),
        React.createElement("div", { className: "wonder-accounts-switch-options" },
            React.createElement("h4", null, "Switch options"),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: applyGitLocal, onChange: e => setApplyGitLocal(e.target.checked) }),
                    "Commit as this account in this project only (local .git/config)")),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: applyGitGlobal, onChange: e => setApplyGitGlobal(e.target.checked) }),
                    "Also change my global git identity (~/.gitconfig)")),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: applyGithubLogin, onChange: e => setApplyGithubLogin(e.target.checked) }),
                    "Switch my GitHub login (gh auth switch)")),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: applyRepoCredentials, onChange: e => setApplyRepoCredentials(e.target.checked) }),
                    "Push from this project as this account (per-project credentials via gh)"))),
        loading && React.createElement("div", { className: "wonder-accounts-loading" }, "Loading\u2026")));
};
//# sourceMappingURL=wonder-accounts-widget.js.map