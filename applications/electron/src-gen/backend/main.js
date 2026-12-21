// @ts-check
import { performance } from 'perf_hooks';
const startupLog = (milestone) => console.debug(`Backend main: ${milestone} [${(performance.now() / 1000).toFixed(3)} s since backend process start]`);
startupLog('entry point loaded');
import { BackendApplicationConfigProvider } from '@theia/core/lib/node/backend-application-config-provider';
import * as main from '@theia/core/lib/node/main';

BackendApplicationConfigProvider.set({
    "singleInstance": true,
    "frontendConnectionTimeout": -1,
    "configurationFolder": ".wonder-dev",
    "configureProxyFromPreferences": false,
    "startupTimeout": -1,
    "resolveSystemPlugins": false
});

globalThis.extensionInfo = [
    {
        "name": "@theia/electron",
        "version": "1.78.0"
    },
    {
        "name": "@theia/core",
        "version": "1.78.0"
    },
    {
        "name": "@theia/variable-resolver",
        "version": "1.78.0"
    },
    {
        "name": "@theia/editor",
        "version": "1.78.0"
    },
    {
        "name": "@theia/filesystem",
        "version": "1.78.0"
    },
    {
        "name": "@theia/workspace",
        "version": "1.78.0"
    },
    {
        "name": "@theia/markers",
        "version": "1.78.0"
    },
    {
        "name": "@theia/outline-view",
        "version": "1.78.0"
    },
    {
        "name": "@theia/monaco",
        "version": "1.78.0"
    },
    {
        "name": "@theia/bulk-edit",
        "version": "1.78.0"
    },
    {
        "name": "@theia/callhierarchy",
        "version": "1.78.0"
    },
    {
        "name": "@theia/collaboration",
        "version": "1.78.0"
    },
    {
        "name": "@theia/console",
        "version": "1.78.0"
    },
    {
        "name": "@theia/output",
        "version": "1.78.0"
    },
    {
        "name": "@theia/process",
        "version": "1.78.0"
    },
    {
        "name": "@theia/file-search",
        "version": "1.78.0"
    },
    {
        "name": "@theia/terminal",
        "version": "1.78.0"
    },
    {
        "name": "@theia/userstorage",
        "version": "1.78.0"
    },
    {
        "name": "@theia/task",
        "version": "1.78.0"
    },
    {
        "name": "@theia/navigator",
        "version": "1.78.0"
    },
    {
        "name": "@theia/test",
        "version": "1.78.0"
    },
    {
        "name": "@theia/debug",
        "version": "1.78.0"
    },
    {
        "name": "@theia/remote",
        "version": "1.78.0"
    },
    {
        "name": "@theia/dev-container",
        "version": "1.78.0"
    },
    {
        "name": "@theia/editor-preview",
        "version": "1.78.0"
    },
    {
        "name": "@theia/external-api",
        "version": "1.78.0"
    },
    {
        "name": "@theia/external-terminal",
        "version": "1.78.0"
    },
    {
        "name": "@theia/keymaps",
        "version": "1.78.0"
    },
    {
        "name": "@theia/ai-core",
        "version": "1.78.0"
    },
    {
        "name": "@theia/preferences",
        "version": "1.78.0"
    },
    {
        "name": "@theia/ai-core-ui",
        "version": "1.78.0"
    },
    {
        "name": "@theia/ai-mcp",
        "version": "1.78.0"
    },
    {
        "name": "@theia/messages",
        "version": "1.78.0"
    },
    {
        "name": "@theia/notebook",
        "version": "1.78.0"
    },
    {
        "name": "@theia/scm",
        "version": "1.78.0"
    },
    {
        "name": "@theia/search-in-workspace",
        "version": "1.78.0"
    },
    {
        "name": "@theia/telemetry",
        "version": "1.78.0"
    },
    {
        "name": "@theia/timeline",
        "version": "1.78.0"
    },
    {
        "name": "@theia/typehierarchy",
        "version": "1.78.0"
    },
    {
        "name": "@theia/plugin-ext",
        "version": "1.78.0"
    },
    {
        "name": "@theia/getting-started",
        "version": "1.78.0"
    },
    {
        "name": "@theia/memory-inspector",
        "version": "1.78.0"
    },
    {
        "name": "@theia/mini-browser",
        "version": "1.78.0"
    },
    {
        "name": "@theia/plugin-dev",
        "version": "1.78.0"
    },
    {
        "name": "@theia/plugin-ext-vscode",
        "version": "1.78.0"
    },
    {
        "name": "@theia/property-view",
        "version": "1.78.0"
    },
    {
        "name": "@theia/remote-wsl",
        "version": "1.78.0"
    },
    {
        "name": "@theia/secondary-window",
        "version": "1.78.0"
    },
    {
        "name": "@theia/terminal-manager",
        "version": "1.78.0"
    },
    {
        "name": "@theia/toolbar",
        "version": "1.78.0"
    },
    {
        "name": "@theia/vsx-registry",
        "version": "1.78.0"
    },
    {
        "name": "wonder-dev-ext",
        "version": "0.3.0"
    }
];

// Loaded after the configuration has been set, as imports are evaluated first.
// No top-level `await`, so that Electron can load the backend with `require`.
const serverAddress = import('./server.js').then(({ default: serverModule }) => main.start(serverModule()));

serverAddress.then((addressInfo) => {
    if (process && process.send && addressInfo) {
        process.send(addressInfo);
    }
});

globalThis.serverAddress = serverAddress;
