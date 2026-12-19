#!/usr/bin/env node
/********************************************************************************
 * Wonder Dev end-to-end runtime verification (CDP-driven).
 *
 * Drives a *running* Wonder Dev instance through the Chrome DevTools Protocol.
 * It does not launch the app itself — start Wonder Dev first with a debug port:
 *
 *   cd applications/electron
 *   ../../node_modules/.bin/electron scripts/theia-electron-main.js \
 *       --no-sandbox --remote-debugging-port=9333 /path/to/workspace
 *
 *   node scripts/wonder-e2e.mjs --port 9333 --workspace /path/to/workspace \
 *       --shots /tmp/wonder-e2e-shots
 *
 * For a single-root run with a writable Git repository fixture (see
 * docs/wonder-dev.md). Multi-root workspaces have their own lifecycle script:
 * scripts/wonder-e2e-multiroot.mjs.
 *
 * Covered: engine attach, graph open/canvas, text tree, search + selection,
 * editor open, Code info (Used by/Exports/Symbols), symbol usages, symbol
 * impact, file impact, Git status/changed files/changed symbols/Refresh Git/
 * change impact, canvas changed-file highlighting, code-link edges, radial/tree
 * layouts, Reload, live modify/create, .mapignore + rescan, semantic queries
 * (definition/references/hover/calls via language server), language-server
 * crash + restart, SIGKILL -> error/Retry recovery, graph close/reopen,
 * Restart Engine.
 *
 * Manual-only steps (native save dialog for export, full app close/relaunch)
 * are noted in docs/wonder-dev.md.
 ********************************************************************************/

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
}, []));
const PORT = Number(args.port ?? 9333);
const WORKSPACE = args.workspace ?? '';
const SHOTS = args.shots ?? '/tmp/wonder-e2e-shots';
const DAEMON_PATTERN = args['daemon-pattern'];

fs.mkdirSync(SHOTS, { recursive: true });

// ---------------------------------------------------------------------------
// Minimal CDP client (no dependencies)
// ---------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
let page;
for (let attempt = 0; attempt < 120; attempt++) {
    try {
        const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
        page = targets.find(t => t.type === 'page' && /\/frontend\/index\.html/.test(t.url || '') && /Wonder Dev/.test(t.title || ''));
        if (page) break;
    } catch { /* app still starting */ }
    await sleep(500);
}
if (!page) {
    console.error(`No Wonder Dev page target on port ${PORT} — is Wonder Dev running with --remote-debugging-port?`);
    process.exit(2);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let nextId = 1;
const pending = new Map();
ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
});
await send('Runtime.enable');
await send('Page.enable');
// Surface page errors and console errors — a silent React/render failure is
// otherwise invisible to the checks below.
ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        console.log(`PAGEERROR ${d.text} ${d.exception?.description ?? ''}`.slice(0, 500));
    } else if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
        const text = (msg.params.args ?? []).map(a => a.value ?? a.description ?? '').join(' ');
        if (/wonder|semantic|react|error/i.test(text)) {
            console.log(`CONSOLE.${msg.params.type} ${text}`.slice(0, 500));
        }
    }
});

const evaluate = async expression => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (expr, timeout = 20000, interval = 200) => {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
        try { last = await evaluate(expr); if (last) return last; } catch { /* retry */ }
        await wait(interval);
    }
    throw new Error(`waitFor timeout: ${expr} (last=${JSON.stringify(last)})`);
};
const shot = async name => {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
    return file;
};
const setSelect = (selector, value) => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
})()`);
const clickText = async (selector, text) => evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
        e.textContent.trim() === ${JSON.stringify(text)} || e.textContent.includes(${JSON.stringify(text)}));
    if (!el) return false;
    el.click();
    return true;
})()`);
const clickExact = async (selector, text) => evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.trim() === ${JSON.stringify(text)});
    if (!el) return false;
    el.click();
    return true;
})()`);
const graphCanvasVisible = `(() => {
    const root = document.querySelector('.wonder-graph-root');
    const canvas = root?.querySelector('.wonder-canvas');
    return !!root && !!canvas && canvas.width > 2 && canvas.getBoundingClientRect().width > 100;
})()`;
const activateGraph = async () => {
    if (await evaluate(graphCanvasVisible).catch(() => false)) return;
    await clickText('.wonder-sidebar-root button', 'Open Wonder Graph');
    try {
        await waitFor(graphCanvasVisible, 15000, 200);
        return;
    } catch { /* fall through to tab-click fallback */ }
    await evaluate(`(() => {
        const tab = [...document.querySelectorAll('.lm-TabBar-tab')].find(e => /Wonder Graph/.test(e.textContent));
        if (tab) { tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); tab.click(); }
        return !!tab;
    })()`);
    // Nudge layout: the canvas only re-measures its bitmap when the widget
    // becomes visible, which can lag the tab activation.
    await evaluate(`window.dispatchEvent(new Event('resize'))`);
    await wait(500);
    await waitFor(graphCanvasVisible, 20000, 300);
};

const daemonInfo = () => {
    try {
        const cmd = DAEMON_PATTERN
            ? `pgrep -f '${DAEMON_PATTERN}'`
            : 'pgrep -x wonder-daemon';
        const pids = execSync(cmd, { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);
        return pids.map(pid => {
            let cwd = '';
            try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* exited */ }
            return { pid, cwd };
        });
    } catch { return []; }
};
const daemonPids = () => daemonInfo().map(d => d.pid);
const waitForNewDaemon = async (beforePids, timeout = 45000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const after = daemonPids();
        const added = after.filter(p => !beforePids.includes(p));
        if (added.length > 0) return { added, all: after };
        await wait(250);
    }
    return null;
};

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------
const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const sideStatus = () => evaluate(`document.querySelector('.wonder-side-status')?.textContent ?? ''`);
// Browser-side expressions returning sidebar stat values (or null). Rendered
// whenever status is loaded, unlike the graph widget's side status which
// depends on panel layout.
const GEN_EXPR = `(() => {
    const stat = [...document.querySelectorAll('.wonder-sidebar-root .wonder-stat, .wonder-stats .wonder-stat')]
        .find(s => [...s.querySelectorAll('.wonder-small, .wonder-muted')].some(l => l.textContent.trim() === 'Generation'));
    const v = stat?.querySelector('.wonder-stat-value')?.textContent ?? '';
    const n = Number(v.replace(/[^0-9]/g, ''));
    return Number.isFinite(n) && v !== '' ? n : null;
})()`;
const NODES_EXPR = `(() => {
    const stat = [...document.querySelectorAll('.wonder-sidebar-root .wonder-stat, .wonder-stats .wonder-stat')]
        .find(s => [...s.querySelectorAll('.wonder-small, .wonder-muted')].some(l => l.textContent.trim() === 'Nodes'));
    const v = stat?.querySelector('.wonder-stat-value')?.textContent ?? '';
    const n = Number(v.replace(/[^0-9]/g, ''));
    return Number.isFinite(n) && v !== '' ? n : null;
})()`;
const sidebarGen = async () => (await evaluate(GEN_EXPR)) ?? NaN;
const sidebarNodes = async () => (await evaluate(NODES_EXPR)) ?? NaN;
const graphGen = async () => {
    const g = await sidebarGen();
    if (Number.isFinite(g)) {
        return g;
    }
    const text = await sideStatus();
    return Number((text.match(/gen (\\d+)/) || [])[1] ?? -1);
};
const waitGenAbove = (gen, timeoutMs = 30000) =>
    waitFor(`(() => { const g = ${GEN_EXPR}; return g !== null && g > ${gen} ? g : null; })()`, timeoutMs, 500).catch(() => null);
// Type into the graph search box and return hit labels once they render.
const searchHits = async (query, timeoutMs = 20000) => {
    await evaluate(`(() => {
        const input = document.querySelector('.wonder-search');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(150);
    await evaluate(`(() => {
        const input = document.querySelector('.wonder-search');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(query)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(`document.querySelectorAll('.wonder-hits button').length > 0 || /No matches/.test(document.querySelector('.wonder-hits')?.textContent || '')`, timeoutMs).catch(() => null);
    return evaluate(`[...document.querySelectorAll('.wonder-hits button')].map(b => b.textContent)`);
};
const canvasPixels = () => evaluate(`(() => {
    const c = document.querySelector('.wonder-canvas');
    if (!c || c.width < 2 || c.height < 2) return null;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let amber = 0, codeLink = 0, opaque = 0;
    for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
        if (!a) continue;
        opaque++;
        if (r >= 180 && g >= 125 && g <= 215 && b <= 120 && r - b > 80) amber++;
        if (Math.abs(r - 99) <= 30 && Math.abs(g - 102) <= 30 && Math.abs(b - 241) <= 40 && a > 20) codeLink++;
    }
    return { w: c.width, h: c.height, opaque, amber, codeLink };
})()`);

try {
    // -- Engine attached --------------------------------------------------------
    await waitFor(`!!document.querySelector('.wonder-sidebar-root')`, 30000);
    await waitFor(`/Up to date|nodes/.test(document.querySelector('.wonder-sidebar-root')?.textContent || '')`, 60000);
    const roots = await evaluate(`[...document.querySelectorAll('.wonder-root-picker')].map(s => s.options.length)`);
    check('engine attached (sidebar reports status)', true, `roots=${JSON.stringify(roots)}`);
    await shot('01-sidebar');

    // -- Wonder Graph open/mount -----------------------------------------------
    await clickText('.wonder-sidebar-root button', 'Open Wonder Graph');
    await waitFor(`!!document.querySelector('.wonder-graph-root .wonder-bar')`, 15000);
    await waitFor(`!!document.querySelector('.wonder-canvas')`, 15000);
    await waitFor(`(() => { const c = document.querySelector('.wonder-canvas'); return !!c && c.width > 2 && c.getBoundingClientRect().width > 100; })()`, 15000);
    check('Wonder Graph opened', true);
    await shot('02-graph');

    // -- Canvas rendered + text tree -------------------------------------------
    const focusBefore = await evaluate(`document.querySelector('.wonder-crumb')?.textContent`);
    const canvas0 = await canvasPixels();
    check('graph canvas rendered', !!canvas0 && canvas0.opaque > 0, `focus=${focusBefore} opaque=${canvas0?.opaque}`);
    const treeOn = await clickExact('.wonder-bar button', 'Text tree');
    const treeNodes = await waitFor(`(() => {
        const n = document.querySelectorAll('.wonder-tree-overlay .wonder-tree-node').length;
        return n > 0 ? n : null;
    })()`, 10000).catch(() => 0);
    const treePressed = await evaluate(`[...document.querySelectorAll('.wonder-bar button')].find(b => b.textContent.trim() === 'Text tree')?.getAttribute('aria-pressed')`);
    await clickExact('.wonder-bar button', 'Text tree');
    await waitFor(`!document.querySelector('.wonder-tree-overlay')`, 5000).catch(() => null);
    check('text tree renders and toggles', !!treeOn && treeNodes > 0 && treePressed === 'true', `nodes=${treeNodes}`);
    await shot('03-text-tree');

    // -- Search + selection + editor -------------------------------------------
    const readmeHits = await searchHits('README', 15000);
    check('search returns hits', readmeHits.length > 0, JSON.stringify(readmeHits.slice(0, 3)));
    await evaluate(`document.querySelector('.wonder-hits button')?.click()`);
    await waitFor(`!!document.querySelector('.wonder-side-title')`, 10000);
    const sideTitle = await evaluate(`document.querySelector('.wonder-side-title')?.textContent`);
    check('search hit selected in graph', !!sideTitle, `selected=${sideTitle}`);
    await evaluate(`(() => {
        const btn = [...document.querySelectorAll('.wonder-side button')].find(b => /Open in editor|Focus/.test(b.textContent));
        btn?.click();
    })()`);
    await wait(1200);
    const editorTabs = await evaluate(`[...document.querySelectorAll('#theia-main-content-panel .lm-TabBar-tabLabel')].map(e => e.textContent)`);
    check('file opened in editor', editorTabs.some(t => /README/i.test(t)), JSON.stringify(editorTabs.slice(-4)));
    await shot('04-editor-open');

    // The graph tab is still mounted but hidden; reactivate it for canvas checks.
    await activateGraph();
    check('graph reactivated after editor open', true);

    // -- Code intelligence on src/util.ts --------------------------------------
    const utilHits = await searchHits('util.ts', 15000);
    await evaluate(`(() => {
        const hit = [...document.querySelectorAll('.wonder-hits button')].find(b => /util\\.ts/.test(b.textContent));
        (hit ?? document.querySelector('.wonder-hits button'))?.click();
    })()`);
    await waitFor(`document.querySelector('.wonder-side-title')?.textContent === 'util.ts'`, 15000);
    const codeOk = await waitFor(`(() => {
        const t = document.querySelector('.wonder-side')?.textContent || '';
        return /Used by \\(2\\)/i.test(t) && /Exports \\(3\\)/i.test(t) && /Symbols/i.test(t)
            && /src\\/reexport\\.ts/.test(t) && /src\\/service\\.ts/.test(t) && /helper/.test(t) && /added/.test(t);
    })()`, 20000).catch(() => false);
    check('Code info shown (Used by/Exports/Symbols)', !!codeOk, `hits=${JSON.stringify(utilHits)}`);
    await shot('05-code-info');

    // -- Symbol usages ---------------------------------------------------------
    await evaluate(`(() => {
        const b = [...document.querySelectorAll('.wonder-code-sym-btn')].find(x => /helper/.test(x.textContent));
        b?.click();
    })()`);
    const usagesText = await waitFor(`(() => {
        const btn = [...document.querySelectorAll('.wonder-code-sym-btn')].find(b => /helper/.test(b.textContent));
        const li = btn?.closest('li');
        if (!li) return null;
        const h = [...li.querySelectorAll('h4')].find(x => x.textContent.trim() === 'Usages');
        const ul = h?.parentElement?.querySelector('.wonder-code-usages');
        if (!ul) return null;
        const t = ul.textContent || '';
        return /consumer\\.ts:2/.test(t) && /service\\.ts:3/.test(t) ? t : null;
    })()`, 20000).catch(() => false);
    check('symbol usages listed', !!usagesText, typeof usagesText === 'string' ? usagesText.replace(/\s+/g, ' ').trim() : '');
    await shot('06-symbol-usages');

    // -- Symbol impact ---------------------------------------------------------
    await evaluate(`document.querySelector('button[title="Analyze impact of helper"]')?.click()`);
    const symImpact = await waitFor(`(() => {
        const btn = [...document.querySelectorAll('.wonder-code-sym-btn')].find(b => /helper/.test(b.textContent));
        const li = btn?.closest('li');
        if (!li) return null;
        const h = [...li.querySelectorAll('h4')].find(x => /Symbol impact/.test(x.textContent));
        const ul = h?.parentElement?.querySelector('.wonder-code-usages');
        if (!ul) return null;
        const t = ul.textContent || '';
        return /service\\.ts:3/.test(t) && /app\\.ts:3/.test(t) ? t : null;
    })()`, 20000).catch(() => false);
    check('symbol impact listed', !!symImpact, typeof symImpact === 'string' ? symImpact.replace(/\s+/g, ' ').trim().slice(0, 180) : '');
    await shot('07-symbol-impact');

    // -- File impact -----------------------------------------------------------
    await clickExact('.wonder-side button', 'Analyze impact');
    const fileImpact = await waitFor(`(() => {
        const b = [...document.querySelectorAll('.wonder-side button')].find(x => x.textContent.trim() === 'Analyze impact');
        const ul = b?.closest('.wonder-side-actions')?.parentElement?.querySelector(':scope > .wonder-code-usages');
        if (!ul) return null;
        const t = ul.textContent || '';
        return /reexport\\.ts/.test(t) && /service\\.ts/.test(t) && /consumer\\.ts/.test(t) && /app\\.ts/.test(t) ? t : null;
    })()`, 20000).catch(() => false);
    check('file impact listed', !!fileImpact, typeof fileImpact === 'string' ? fileImpact.replace(/\s+/g, ' ').trim().slice(0, 180) : '');
    await shot('08-file-impact');

    // -- Semantic intelligence (language server) -------------------------------
    // Backend status chips render under the Code heading for the selected file.
    const semStatusOk = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-status');
        return !!(el && (el.querySelector('[data-sem-backend-lang]') || el.getAttribute('data-sem-error')));
    })()`, 30000, 500).catch(() => false);
    const semChips = await evaluate(`[...document.querySelectorAll('[data-sem-backend-lang]')].map(e => ({ lang: e.getAttribute('data-sem-backend-lang'), state: e.getAttribute('data-sem-backend-state') }))`);
    const semErr = await evaluate(`document.querySelector('.wonder-sem-status')?.getAttribute('data-sem-error') || ''`);
    check('semantic backend status shown', !!semStatusOk && semChips.length > 0, JSON.stringify(semChips) + (semErr ? ` err=${semErr}` : ''));
    const rustChip = semChips.find(c => c.lang === 'rust');
    check('rust backend reported honestly (not ready)', !rustChip || rustChip.state !== 'ready',
        rustChip ? `rust=${rustChip.state}` : 'no rust chip');

    // Expand the semantic panel for `helper` and run real LSP queries. The
    // first query may include a cold language-server start — allow generous
    // timeouts.
    await evaluate(`document.querySelector('button[data-sem-toggle="helper"]')?.click()`);
    await waitFor(`!!document.querySelector('.wonder-sem-panel')`, 10000);
    check('semantic panel expands per symbol', true);

    await evaluate(`document.querySelector('button[data-sem-query="references"]')?.click()`);
    const semRefs = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-result[data-sem-kind="references"]');
        if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
        return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
    })()`, 90000, 500).catch(() => null);
    check('semantic references resolved via language server',
        !!semRefs && semRefs.status === 'resolved' && /^lsp-/.test(semRefs.backend) && /service\.ts/.test(semRefs.text),
        semRefs ? `${semRefs.backend} ${semRefs.status} :: ${semRefs.text.replace(/\\s+/g, ' ').trim().slice(0, 160)}` : 'no result');
    await shot('08b-sem-references');

    await evaluate(`document.querySelector('button[data-sem-query="definition"]')?.click()`);
    const semDef = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-result[data-sem-kind="definition"]');
        if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
        return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
    })()`, 60000, 500).catch(() => null);
    check('semantic definition resolved via language server',
        !!semDef && semDef.status === 'resolved' && /^lsp-/.test(semDef.backend) && /util\.ts/.test(semDef.text),
        semDef ? `${semDef.backend} ${semDef.status}` : 'no result');

    await evaluate(`document.querySelector('button[data-sem-query="hover"]')?.click()`);
    const semHover = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-result[data-sem-kind="hover"]');
        if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
        return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
    })()`, 60000, 500).catch(() => null);
    check('semantic hover/type returned by language server',
        !!semHover && /^lsp-/.test(semHover.backend) && !['error', 'unavailable'].includes(semHover.status),
        semHover ? `${semHover.backend} ${semHover.status} :: ${semHover.text.replace(/\\s+/g, ' ').trim().slice(0, 120)}` : 'no result');

    await evaluate(`document.querySelector('button[data-sem-query="calls"]')?.click()`);
    const semCalls = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-result[data-sem-kind="calls"]');
        if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
        return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
    })()`, 60000, 500).catch(() => null);
    check('semantic calls answered honestly (resolved or unresolved)',
        !!semCalls && /^lsp-/.test(semCalls.backend) && ['resolved', 'unresolved', 'ambiguous'].includes(semCalls.status),
        semCalls ? `${semCalls.backend} ${semCalls.status}` : 'no result');
    await shot('08c-sem-queries');

    // Semantic reference target navigates to the editor at the right file.
    await evaluate(`document.querySelector('.wonder-sem-result[data-sem-kind="references"] .wonder-code-link')?.click()`);
    const semNav = await waitFor(`[...document.querySelectorAll('#theia-main-content-panel .lm-TabBar-tabLabel')].some(e => /service\\.ts|consumer\\.ts|reexport\\.ts/.test(e.textContent))`, 15000).catch(() => false);
    check('semantic reference navigates to editor', !!semNav);
    // The navigation opened an editor tab; reactivate the graph widget so the
    // canvas is visible for the remaining checks. Non-fatal: the language-server
    // crash test below only needs the side panel.
    const graphBack = await activateGraph().then(() => true).catch(() => false);
    check('graph reactivated after semantic nav', graphBack);

    // Language-server crash recovery: kill the typescript-language-server
    // process spawned by *this* workspace's daemon, then re-run a query — the
    // session must restart it. Only kill servers whose parent chain includes a
    // wonder-daemon pid so unrelated editor language servers are untouched.
    const daemonPidSet = new Set(daemonPids());
    const isDaemonDescendant = pid => {
        let cur = pid;
        for (let depth = 0; depth < 8 && cur > 1; depth++) {
            if (daemonPidSet.has(cur)) return true;
            try {
                const status = fs.readFileSync(`/proc/${cur}/status`, 'utf8');
                cur = Number((status.match(/^PPid:\s*(\d+)/m) || [])[1] ?? 0);
            } catch { return false; }
        }
        return false;
    };
    const tlsPidsBefore = (() => {
        try {
            return execSync(`pgrep -f 'typescript-language-server'`, { encoding: 'utf8' })
                .trim().split('\n').filter(Boolean).map(Number)
                .filter(isDaemonDescendant);
        } catch { return []; }
    })();
    for (const pid of tlsPidsBefore) {
        try { execSync(`kill -9 ${pid}`); } catch { /* already gone */ }
    }
    if (tlsPidsBefore.length === 0) {
        check('language-server process found for restart test', false, 'no typescript-language-server process');
    } else {
        await wait(1500);
        // A cold restart (spawn + initialize + tsserver project load) can
        // legitimately take a while; the first query may report `unavailable`
        // while the server is still warming. Retry the query a bounded number
        // of times — recovery means *eventual* success, not instant success.
        let semAfterKill = null;
        for (let attempt = 0; attempt < 4 && !(semAfterKill && semAfterKill.status === 'resolved'); attempt++) {
            await evaluate(`document.querySelector('button[data-sem-query="references"]')?.click()`);
            await waitFor(`document.querySelector('.wonder-sem-result[data-sem-kind="references"]')?.getAttribute('data-sem-status') === 'loading'`, 10000).catch(() => null);
            semAfterKill = await waitFor(`(() => {
                const el = document.querySelector('.wonder-sem-result[data-sem-kind="references"]');
                if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
                return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
            })()`, 90000, 500).catch(() => null);
            if (semAfterKill && semAfterKill.status !== 'resolved') {
                await wait(3000);
            }
        }
        const tlsPidsAfter = (() => {
            try {
                return execSync(`pgrep -f 'typescript-language-server'`, { encoding: 'utf8' })
                    .trim().split('\n').filter(Boolean).map(Number)
                    .filter(isDaemonDescendant);
            } catch { return []; }
        })();
        const newPid = tlsPidsAfter.find(p => !tlsPidsBefore.includes(p));
        check('language-server restart after kill',
            !!semAfterKill && semAfterKill.status === 'resolved' && !!newPid,
            `before=${JSON.stringify(tlsPidsBefore)} after=${JSON.stringify(tlsPidsAfter)} result=${semAfterKill ? semAfterKill.status : 'none'}`);
    }
    await shot('08d-sem-restart');

    // -- Git status / changed files / changed symbols ---------------------------
    const gitOk = await waitFor(`(() => {
        const sec = document.querySelector('.wonder-side .wonder-section');
        const t = sec?.textContent || '';
        return /Git changes/i.test(t) && /2 changes/.test(t) && /src\\/app\\.ts/.test(t) && /src\\/util\\.ts/.test(t) && /modified/.test(t);
    })()`, 20000).catch(() => false);
    check('Git status and changed files shown', !!gitOk);
    const changedSym = await waitFor(`(() => {
        const sec = document.querySelector('.wonder-side .wonder-section');
        const t = sec?.textContent || '';
        return /Changed symbols/i.test(t) && /defines helper, pool, added/.test(t) && /defines main, appFlag/.test(t) && /referenced by helper/.test(t);
    })()`, 20000).catch(() => false);
    check('Git changed symbols shown', !!changedSym);
    await shot('09-git');

    // -- Refresh Git -----------------------------------------------------------
    const refreshGitClicked = await clickExact('.wonder-side button', 'Refresh Git');
    await wait(600);
    const gitAfterRefresh = await waitFor(`(() => {
        const b = [...document.querySelectorAll('.wonder-side button')].find(x => x.textContent.trim() === 'Refresh Git');
        const sec = document.querySelector('.wonder-side .wonder-section');
        const t = sec?.textContent || '';
        return !!b && !b.disabled && /2 changes/.test(t) && /Changed symbols/i.test(t) ? t : null;
    })()`, 15000).catch(() => false);
    check('Refresh Git reloads status', !!refreshGitClicked && !!gitAfterRefresh);

    // -- Git change impact -----------------------------------------------------
    await clickExact('.wonder-side button', 'Analyze change impact');
    const gitImpact = await waitFor(`(() => {
        const sec = document.querySelector('.wonder-side .wonder-section');
        const t = sec?.textContent || '';
        return /5 files, 3 symbol references/.test(t) && /consumer\\.ts/.test(t) && /reexport\\.ts/.test(t) ? t : null;
    })()`, 20000).catch(() => false);
    check('Git change impact listed', !!gitImpact, typeof gitImpact === 'string' ? (gitImpact.match(/5 files, 3 symbol references/) || [''])[0] : '');
    await shot('10-git-change-impact');

    // -- Canvas highlighting of changed files -----------------------------------
    await wait(600);
    const pixelsWithChanges = await canvasPixels();
    check('changed files highlighted on canvas', !!pixelsWithChanges && pixelsWithChanges.amber > 0,
        `amber=${pixelsWithChanges?.amber} opaque=${pixelsWithChanges?.opaque}`);

    // -- Layout switch ---------------------------------------------------------
    const layoutSwitched = await setSelect('.wonder-select[aria-label="Layout"]', 'radial');
    await wait(800);
    const layoutNow = await evaluate(`document.querySelector('.wonder-select[aria-label="Layout"]')?.value`);
    await setSelect('.wonder-select[aria-label="Layout"]', 'tree');
    await wait(500);
    const layoutBack = await evaluate(`document.querySelector('.wonder-select[aria-label="Layout"]')?.value`);
    check('layout switched tree <-> radial', layoutSwitched && layoutNow === 'radial' && layoutBack === 'tree', `radial=${layoutNow} tree=${layoutBack}`);
    await shot('11-layouts');

    // -- Code-link edges -------------------------------------------------------
    const pixelsBeforeLinks = await canvasPixels();
    const codeLinksClicked = await clickExact('.wonder-bar button', 'Code links');
    const legend = await waitFor(`(() => {
        const b = [...document.querySelectorAll('.wonder-bar button')].find(x => x.textContent.trim() === 'Code links');
        const t = document.querySelector('.wonder-legend')?.textContent || '';
        const m = t.match(/(\\d+)\\s+code links?\\s*·\\s*(\\d+) files analysed/);
        return b?.getAttribute('aria-pressed') === 'true' && m ? { edges: Number(m[1]), files: Number(m[2]), text: t } : null;
    })()`, 20000).catch(() => null);
    await wait(500);
    const pixelsAfterLinks = await canvasPixels();
    check('code links drawn on canvas', !!codeLinksClicked && !!legend && legend.edges > 0 && legend.files > 0
        && !!pixelsAfterLinks && pixelsAfterLinks.codeLink > (pixelsBeforeLinks?.codeLink ?? 0),
        legend ? `${legend.edges} links/${legend.files} files, code-link pixels ${pixelsBeforeLinks?.codeLink ?? 0} -> ${pixelsAfterLinks?.codeLink ?? 0}` : 'no legend');
    await shot('12-code-links');
    await clickExact('.wonder-bar button', 'Code links');
    await wait(300);

    // -- Toolbar Reload --------------------------------------------------------
    const reloadClicked = await clickExact('.wonder-bar button', 'Reload');
    await wait(900);
    const reloadedOk = await evaluate(`(() => {
        const c = document.querySelector('.wonder-canvas');
        const err = document.querySelector('.wonder-stage-message')?.textContent || '';
        return !!c && c.width > 2 && !/Could not load the graph/.test(err);
    })()`);
    check('Reload refreshes graph without error', !!reloadClicked && reloadedOk);

    // -- Live modify: graph generation bumps ------------------------------------
    const gen0 = await graphGen();
    // Write into the first workspace root discovered via picker value or project title.
    const rootPath = await evaluate(`document.querySelector('.wonder-bar .wonder-root-picker, .wonder-side-header .wonder-root-picker')?.value ?? document.querySelector('.wonder-side-project')?.title`);
    const probeFile = path.join(rootPath, 'e2e-probe.txt');
    fs.writeFileSync(probeFile, `probe ${Date.now()}\n`);
    // The engine debounces watch events (~300ms) then reconciles; poll the
    // sidebar generation until it advances past gen0.
    const gen1 = await waitGenAbove(gen0);
    check('graph updated after file modify', gen1 !== null, `gen ${gen0} -> ${gen1}`);
    await shot('13-after-modify');

    // -- Create folder + file ---------------------------------------------------
    const newDir = path.join(rootPath, 'e2e-newdir');
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, 'nested.txt'), 'nested\n');
    const genBefore = await graphGen();
    const gen2 = await waitGenAbove(genBefore);
    check('graph updated after create', gen2 !== null, `gen ${genBefore} -> ${gen2}`);
    await shot('14-after-create');

    // -- Search finds created file --------------------------------------------
    const probeHits = await searchHits('e2e-probe', 30000);
    check('search finds created file', probeHits.some(h => /e2e-probe/.test(h)), JSON.stringify(probeHits.slice(0, 3)));
    await shot('15-search');

    // -- Ignore rules + rescan -------------------------------------------------
    const nodesBefore = await sidebarNodes();
    fs.writeFileSync(path.join(rootPath, '.mapignore'), 'e2e-newdir/\ne2e-probe.txt\n');
    await wait(500);
    const genBeforeIgnore = await graphGen();
    await clickText('.wonder-sidebar-root button', 'Rescan');
    await waitGenAbove(Number.isFinite(genBeforeIgnore) ? genBeforeIgnore : 0, 45000);
    await wait(2500);
    const nodesAfter = await sidebarNodes();
    // verify via search that excluded file is gone
    const hitsAfter = await searchHits('e2e-probe', 15000);
    check('ignore rules applied after rescan', hitsAfter.length === 0 || (Number.isFinite(nodesAfter) && Number.isFinite(nodesBefore) && nodesAfter < nodesBefore), `nodes ${nodesBefore} -> ${nodesAfter}, hits=${hitsAfter.length}`);
    await shot('16-ignore');
    // cleanup probe artifacts
    fs.rmSync(probeFile, { force: true });
    fs.rmSync(newDir, { recursive: true, force: true });
    fs.rmSync(path.join(rootPath, '.mapignore'), { force: true });
    await wait(800);

    // -- SIGKILL daemon -> graph loading error with Retry -> recovery ----------
    await activateGraph();
    const before = daemonPids();
    if (before.length === 0) {
        check('daemon kill surfaces Retry error', false, 'no wonder-daemon process found');
    } else {
        const victim = before[before.length - 1];
        let killError = null;
        try { process.kill(victim, 'SIGKILL'); } catch (e) { killError = e.message; }
        let errorShown = false;
        for (let attempt = 0; attempt < 12 && !errorShown; attempt++) {
            await clickExact('.wonder-bar button', 'Reload');
            await wait(60);
            errorShown = await evaluate(`(() => {
                const msg = document.querySelector('.wonder-stage-message');
                if (!msg || !/Could not load the graph/.test(msg.textContent || '')) return false;
                const hasRetry = [...msg.querySelectorAll('button')].some(b => b.textContent.trim() === 'Retry');
                const hasRestart = [...msg.querySelectorAll('button')].some(b => b.textContent.trim() === 'Restart engine');
                return hasRetry && hasRestart;
            })()`);
        }
        let retryClicked = false;
        if (errorShown) {
            await shot('17-engine-error-retry');
            // Keep pressing Retry while the backend finishes restarting; one of the
            // retries (or the engine-ready push) restores the graph.
            const deadline = Date.now() + 30000;
            while (Date.now() < deadline && !retryClicked) {
                retryClicked = await evaluate(`(() => {
                    const msg = document.querySelector('.wonder-stage-message');
                    if (!msg || !/Could not load the graph/.test(msg.textContent || '')) return false;
                    const btn = [...msg.querySelectorAll('button')].find(b => b.textContent.trim() === 'Retry');
                    if (!btn || btn.disabled) return false;
                    btn.click();
                    return true;
                })()`);
                await wait(150);
            }
        }
        const newDaemon = await waitForNewDaemon(before);
        const recovered = await waitFor(`(() => {
            const side = document.querySelector('.wonder-sidebar-root, .wonder-side-status')?.textContent || '';
            const c = document.querySelector('.wonder-canvas');
            const err = document.querySelector('.wonder-stage-message')?.textContent || '';
            return /Up to date|nodes/.test(side) && !/unavailable|starting|failed/i.test(side)
                && !!c && c.width > 2 && !/Could not load the graph/.test(err);
        })()`, 45000, 250).catch(() => null);
        check('daemon kill surfaces Retry error', errorShown && retryClicked, `victim=${victim}${killError ? ` (${killError})` : ''} retry=${retryClicked}`);
        check('daemon killed and graph recovered', !!recovered && !!newDaemon,
            `new=${newDaemon?.added?.[0] ?? 'none'} pids=${JSON.stringify(newDaemon?.all ?? daemonPids())}`);
        await shot('18-recovered');
    }

    // -- Close and reopen Wonder Graph tab ------------------------------------
    const closeClicked = await evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.lm-TabBar-tab')].filter(t => t.getClientRects().length > 0 && /Wonder Graph/.test(t.textContent || ''));
        const tab = tabs[tabs.length - 1];
        const icon = tab?.querySelector('.lm-TabBar-tabCloseIcon');
        if (!icon) return false;
        // Lumino closes tabs on pointerup over the close icon, not on click().
        const r = icon.getBoundingClientRect();
        const opts = {
            bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true,
            clientX: r.x + r.width / 2, clientY: r.y + r.height / 2
        };
        icon.dispatchEvent(new PointerEvent('pointerdown', opts));
        icon.dispatchEvent(new PointerEvent('pointerup', opts));
        return true;
    })()`);
    const closed = await waitFor(`(() => {
        const tabs = [...document.querySelectorAll('.lm-TabBar-tab')].filter(t => t.getClientRects().length > 0 && /Wonder Graph/.test(t.textContent || ''));
        return tabs.length === 0;
    })()`, 10000).catch(() => false);
    await activateGraph();
    const reopened = await evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.lm-TabBar-tab')].filter(t => t.getClientRects().length > 0 && /Wonder Graph/.test(t.textContent || ''));
        const c = document.querySelector('.wonder-canvas');
        return tabs.length > 0 && !!document.querySelector('.wonder-graph-root .wonder-bar') && !!c && c.width > 2;
    })()`);
    check('Wonder Graph closes and reopens', !!closeClicked && !!closed && !!reopened);
    await shot('19-reopened');

    // -- Restart Engine button -------------------------------------------------
    const beforeRestart = daemonPids();
    const restartClicked = await clickExact('.wonder-sidebar-root button', 'Restart Engine');
    const newAfterRestart = await waitForNewDaemon(beforeRestart);
    const restartRecovered = await waitFor(`(() => {
        const side = document.querySelector('.wonder-sidebar-root')?.textContent || '';
        const c = document.querySelector('.wonder-canvas');
        const err = document.querySelector('.wonder-stage-message')?.textContent || '';
        return /Up to date|nodes/.test(side) && !/unavailable|starting|failed/i.test(side)
            && !!c && c.width > 2 && !/Could not load the graph/.test(err);
    })()`, 45000, 250).catch(() => null);
    check('Restart Engine button restarts daemon', !!restartClicked && !!newAfterRestart && !!restartRecovered,
        `pid ${beforeRestart.join(',')} -> ${newAfterRestart?.added?.join(',') ?? 'none'}`);
    await shot('20-final');
} catch (error) {
    check('e2e run completed', false, String(error));
    await shot('99-error').catch(() => undefined);
} finally {
    ws.close();
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
