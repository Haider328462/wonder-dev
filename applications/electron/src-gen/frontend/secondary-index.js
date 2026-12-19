// @ts-check
import 'reflect-metadata';
import { Container } from '@theia/core/shared/inversify';

export default (async () => {
    const { frontendApplicationModule } = await import('@theia/core/lib/browser/frontend-application-module');
    const container = new Container();
    container.load(frontendApplicationModule);
    container.load((await import('@theia/editor/lib/browser/editor-frontend-module')).default);
    container.load((await import('@theia/filesystem/lib/browser/filesystem-frontend-module')).default);
    container.load((await import('@theia/monaco/lib/browser/monaco-frontend-module')).default);
    container.load((await import('@theia/terminal/lib/browser/terminal-frontend-module')).default);
    container.load((await import('@theia/debug/lib/browser/debug-frontend-module')).default);
    container.load((await import('@theia/terminal-manager/lib/browser/terminal-manager-frontend-module')).default);
})();
