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
import { codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { WonderClientService } from './wonder-client-service.js';
import { describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';
/**
 * Sidebar panel for switching between Git/GitHub accounts. Lists stored
 * accounts, lets the user add new ones, switch the active account (applying
 * git config and optionally rewriting the GitHub remote), and delete accounts.
 */
let WonderAccountsWidget = WonderAccountsWidget_1 = class WonderAccountsWidget extends ReactWidget {
    constructor(client, workspaceService, commandService) {
        super();
        this.client = client;
        this.workspaceService = workspaceService;
        this.commandService = commandService;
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
    __param(2, inject(CommandService))
], WonderAccountsWidget);
export { WonderAccountsWidget };
const WonderAccountsHost = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root, pick } = usePickedRoot(roots);
    return (React.createElement(WonderAccountsPanel, { key: root !== null && root !== void 0 ? root : '__no_workspace__', widget: widget, root: root, roots: roots, onSelectRoot: pick }));
};
WonderAccountsHost.displayName = 'WonderAccountsHost';
const WonderAccountsPanel = ({ widget, root, roots, onSelectRoot }) => {
    var _a;
    const { client } = widget;
    const [accounts, setAccounts] = React.useState([]);
    const [current, setCurrent] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState(null);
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
        if (!root)
            return;
        setLoading(true);
        setError(null);
        try {
            const [list, cur] = await Promise.all([
                client.accountsList(root),
                client.accountsCurrent(root),
            ]);
            setAccounts(list);
            setCurrent(cur !== null && cur !== void 0 ? cur : null);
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
        const request = {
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
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    const handleSetDefault = async (id) => {
        if (!root)
            return;
        setError(null);
        try {
            await client.accountsSetDefault(root, { accountId: id });
            await load();
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    const handleDelete = async (id) => {
        if (!root)
            return;
        if (!window.confirm('Delete this account? Its stored GitHub token will be removed.'))
            return;
        setError(null);
        try {
            await client.accountsDelete(root, { accountId: id });
            await load();
        }
        catch (e) {
            setError(describeError(e));
        }
    };
    if (!root) {
        return (React.createElement("div", { className: "wonder-accounts-empty" }, "No workspace root selected. Open a folder to manage accounts."));
    }
    const currentId = (_a = current === null || current === void 0 ? void 0 : current.id) !== null && _a !== void 0 ? _a : null;
    return (React.createElement("div", { className: "wonder-accounts-panel" },
        React.createElement("div", { className: "wonder-accounts-header" },
            React.createElement("h3", null, "Accounts"),
            current && (React.createElement("span", { className: "wonder-accounts-current" },
                "Current: ",
                current.name,
                " (",
                current.gitEmail,
                ")"))),
        error && React.createElement("div", { className: "wonder-accounts-error" }, error),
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
                    !account.isDefault && (React.createElement("button", { className: "wonder-accounts-btn wonder-accounts-btn--default", onClick: () => void handleSetDefault(account.id) }, "Set default")),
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
                React.createElement("label", null, "GitHub token (PAT)"),
                React.createElement("input", { type: "password", value: githubToken, onChange: e => setGithubToken(e.target.value), placeholder: "personal access token", disabled: adding })),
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
                    "Write Git name/email to local repo config")),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: applyGitGlobal, onChange: e => setApplyGitGlobal(e.target.checked) }),
                    "Write Git name/email to global config (~/.gitconfig)")),
            React.createElement("div", { className: "wonder-accounts-field" },
                React.createElement("label", null,
                    React.createElement("input", { type: "checkbox", checked: applyGithubRemote, onChange: e => setApplyGithubRemote(e.target.checked) }),
                    "Rewrite GitHub origin remote to this account"))),
        loading && React.createElement("div", { className: "wonder-accounts-loading" }, "Loading\u2026")));
};
//# sourceMappingURL=wonder-accounts-widget.js.map