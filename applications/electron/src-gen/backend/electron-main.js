// @ts-check

import '@theia/core/shared/reflect-metadata';
import { resolve } from 'path';
import { app } from 'electron';
import { performance } from 'perf_hooks';
const startupLog = (milestone) => console.debug(`Electron main: ${milestone} [${(performance.now() / 1000).toFixed(3)} s since electron main start]`);
startupLog('loading modules...');

// Workaround for https://github.com/electron/electron/issues/9225. Chrome has an issue where
// in certain locales (e.g. PL), image metrics are wrongly computed. We explicitly set the
// LC_NUMERIC to prevent this from happening (selects the numeric formatting category of the
// C locale, http://en.cppreference.com/w/cpp/locale/LC_categories).
if (process.env.LC_ALL) {
    process.env.LC_ALL = 'C';
}
process.env.LC_NUMERIC = 'C';

(async () => {
    // A GUI app on macOS and Linux does not inherit the `$PATH` defined in the user's
    // dotfiles (.bashrc/.bash_profile/.zshrc/etc). The backend resolves it from the user's login shell once it
    // has started, see `ShellEnvironmentServer` in `@theia/core`, so that the start-up does not wait for the shell.
    // https://github.com/electron/electron/issues/550#issuecomment-162037357

    const theiaAppProjectPath = resolve(import.meta.dirname, '..', '..');
    process.env.THEIA_APP_PROJECT_PATH = theiaAppProjectPath;
    const { default: electronMainApplicationModule } = await import('@theia/core/lib/electron-main/electron-main-application-module');
    const { ElectronMainApplication, ElectronMainApplicationGlobals } = await import('@theia/core/lib/electron-main/electron-main-application');
    const { Container } = await import('@theia/core/shared/inversify');

    const config = {
    "applicationName": "Wonder Dev",
    "defaultTheme": {
        "light": "light",
        "dark": "dark"
    },
    "defaultIconTheme": "theia-file-icons",
    "electron": {
        "windowOptions": {},
        "showWindowEarly": false,
        "splashScreenOptions": {
            "content": "resources/wonder-splash.svg",
            "height": 300,
            "width": 480
        },
        "appUserModelId": "dev.wonder.ide",
        "uriScheme": "theia"
    },
    "defaultLocale": "",
    "validatePreferencesSchema": true,
    "reloadOnReconnect": true,
    "uriScheme": "theia",
    "preferences": {
        "toolbar.showToolbar": true
    }
};
    const isSingleInstance = true;

    if (isSingleInstance && !app.requestSingleInstanceLock(process.argv)) {
        // There is another instance running, exit now. The other instance will request focus.
        app.quit();
        return;
    }

    const container = new Container();
    container.load(electronMainApplicationModule);
    container.bind(ElectronMainApplicationGlobals).toConstantValue({
        THEIA_APP_PROJECT_PATH: theiaAppProjectPath,
        THEIA_BACKEND_MAIN_PATH: resolve(import.meta.dirname, 'main.js'),
        THEIA_FRONTEND_HTML_PATH: resolve(import.meta.dirname, '..', '..', 'lib', 'frontend', 'index.html'),
        THEIA_SECONDARY_WINDOW_HTML_PATH: resolve(import.meta.dirname, '..', '..', 'lib', 'frontend', 'secondary-window.html')
    });
    startupLog('container created');

    function load(raw) {
        return Promise.resolve(raw.default).then(module =>
            container.load(module)
        );
    }

    async function start() {
        startupLog('resolving application');
        const application = container.get(ElectronMainApplication);
        startupLog('application resolved');
        await application.start(config);
    }

    try {
        await load(await import('@theia/filesystem/lib/electron-main/electron-main-module'));
        await load(await import('@theia/dev-container/lib/electron-main/dev-container-electron-main-module'));
        await load(await import('wonder-dev-ext/lib/electron-main/wonder-main-module'));
        startupLog('modules loaded');
        await start();
    } catch (reason) {
        if (typeof reason !== 'number') {
            console.error('Failed to start the electron application.');
            if (reason) {
                console.error(reason);
            }
        }
        app.quit();
    };
})();
