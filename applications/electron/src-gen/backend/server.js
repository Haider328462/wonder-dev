// @ts-check
import 'reflect-metadata';
import path from 'path';
import { performance } from 'perf_hooks';
const startupLog = (milestone) => console.debug(`Backend server: ${milestone} [${(performance.now() / 1000).toFixed(3)} s since backend process start]`);
startupLog('loading modules...');

// Patch electron version if missing, see https://github.com/eclipse-theia/theia/pull/7361#pullrequestreview-377065146
if (typeof process.versions.electron === 'undefined' && typeof process.env.THEIA_ELECTRON_VERSION === 'string') {
    process.versions.electron = process.env.THEIA_ELECTRON_VERSION;
}

// Erase the ELECTRON_RUN_AS_NODE variable from the environment, else Electron apps started using Theia will pick it up.
if ('ELECTRON_RUN_AS_NODE' in process.env) {
    delete process.env.ELECTRON_RUN_AS_NODE;
}

process.env.THEIA_APP_PROJECT_PATH = path.resolve(import.meta.dirname, '..', '..')

// The modules are imported dynamically, so that they are loaded after the environment above has been set up.
// This module must not use top-level `await`, so that Electron can load the backend with `require`.
export default async (port, host, argv = process.argv) => {
    try {
        const { default: express } = await import('@theia/core/shared/express');
        const { Container } = await import('@theia/core/shared/inversify');
        const { BackendApplication, BackendApplicationServer, CliManager } = await import('@theia/core/lib/node');
        const { backendApplicationModule } = await import('@theia/core/lib/node/backend-application-module');
        const { messagingBackendModule } = await import('@theia/core/lib/node/messaging/messaging-backend-module');
        const { loggerBackendModule } = await import('@theia/core/lib/node/logger-backend-module');

        const container = new Container();
        container.load(backendApplicationModule);
        container.load(messagingBackendModule);
        container.load(loggerBackendModule);
        startupLog('container created');

        function defaultServeStatic(app) {
            app.use(express.static(path.resolve(import.meta.dirname, '../../lib/frontend')))
        }

        function load(raw) {
            return Promise.resolve(raw).then(
                module => container.load(module.default)
            );
        }

        async function start() {
            if (!container.isBound(BackendApplicationServer)) {
                container.bind(BackendApplicationServer).toConstantValue({ configure: defaultServeStatic });
            }
            let result = undefined;
            await container.get(CliManager).initializeCli(argv.slice(2),
                () => {
                    startupLog('resolving application');
                    const application = container.get(BackendApplication);
                    startupLog('application resolved');
                    return application.configured;
                },
                async () => {
                    result = container.get(BackendApplication).start(port, host);
                });
            if (result) {
                return result;
            } else {
                return Promise.reject(0);
            }
        }

        await load(import('@theia/core/lib/node/i18n/i18n-backend-module'));
        await load(import('@theia/core/lib/electron-node/window/electron-window-module'));
        await load(import('@theia/core/lib/electron-node/cli/electron-backend-cli-module'));
        await load(import('@theia/core/lib/electron-node/keyboard/electron-backend-keyboard-module'));
        await load(import('@theia/core/lib/electron-node/token/electron-token-backend-module'));
        await load(import('@theia/core/lib/electron-node/hosting/electron-backend-hosting-module'));
        await load(import('@theia/core/lib/electron-node/request/electron-backend-request-module'));
        await load(import('@theia/editor/lib/node/editor-backend-module'));
        await load(import('@theia/filesystem/lib/node/filesystem-backend-module'));
        await load(import('@theia/filesystem/lib/node/download/file-download-backend-module'));
        await load(import('@theia/workspace/lib/node/workspace-backend-module'));
        await load(import('@theia/markers/lib/node/problem-backend-module'));
        await load(import('@theia/collaboration/lib/node/collaboration-backend-module'));
        await load(import('@theia/output/lib/node/output-backend-module'));
        await load(import('@theia/process/lib/common/process-common-module'));
        await load(import('@theia/process/lib/node/process-backend-module'));
        await load(import('@theia/file-search/lib/node/file-search-backend-module'));
        await load(import('@theia/terminal/lib/node/terminal-backend-module'));
        await load(import('@theia/task/lib/node/task-backend-module'));
        await load(import('@theia/navigator/lib/node/navigator-backend-module'));
        await load(import('@theia/test/lib/node/test-backend-module'));
        await load(import('@theia/debug/lib/node/debug-backend-module'));
        await load(import('@theia/remote/lib/electron-node/remote-backend-module'));
        await load(import('@theia/dev-container/lib/electron-node/dev-container-backend-module'));
        await load(import('@theia/editor-preview/lib/node/editor-preview-backend-module'));
        await load(import('@theia/external-api/lib/node/external-api-backend-module'));
        await load(import('@theia/external-terminal/lib/electron-node/external-terminal-backend-module'));
        await load(import('@theia/ai-core/lib/node/ai-core-backend-module'));
        await load(import('@theia/preferences/lib/node/preference-backend-module'));
        await load(import('@theia/ai-mcp/lib/node/mcp-backend-module'));
        await load(import('@theia/ai-mcp/lib/electron-node/mcp-electron-node-module'));
        await load(import('@theia/messages/lib/node/messages-backend-module'));
        await load(import('@theia/notebook/lib/node/notebook-backend-module'));
        await load(import('@theia/scm/lib/node/scm-backend-module'));
        await load(import('@theia/search-in-workspace/lib/node/search-in-workspace-backend-module'));
        await load(import('@theia/telemetry/lib/node/telemetry-backend-module'));
        await load(import('@theia/plugin-ext/lib/plugin-ext-backend-electron-module'));
        await load(import('@theia/getting-started/lib/node/getting-started-backend-module'));
        await load(import('@theia/mini-browser/lib/node/mini-browser-backend-module'));
        await load(import('@theia/plugin-dev/lib/node-electron/plugin-dev-electron-backend-module'));
        await load(import('@theia/plugin-ext-vscode/lib/node/plugin-vscode-backend-module'));
        await load(import('@theia/remote-wsl/lib/electron-node/remote-wsl-backend-module'));
        await load(import('@theia/toolbar/lib/node/toolbar-backend-module'));
        await load(import('@theia/vsx-registry/lib/common/vsx-registry-common-module'));
        await load(import('@theia/vsx-registry/lib/node/vsx-registry-backend-module'));
        await load(import('wonder-dev-ext/lib/node/wonder-backend-module'));
        startupLog('modules loaded');
        return await start();
    } catch (error) {
        if (typeof error !== 'number') {
            console.error('Failed to start the backend application:');
            console.error(error);
            process.exitCode = 1;
        }
        throw error;
    }
}
