#!/usr/bin/env node
/********************************************************************************
 * Wonder Dev multi-root / lifecycle runtime verification (CDP-driven).
 *
 * Drives a *running* Wonder Dev instance opened on a 3-root .code-workspace
 * fixture (two Git repositories + one non-Git folder, the non-Git folder last):
 *
 *   cd applications/electron
 *   ../../node_modules/.bin/electron scripts/theia-electron-main.js \
 *       --no-sandbox --remote-debugging-port=9333 /path/to/multi.code-workspace
 *
 *   node scripts/wonder-e2e-multiroot.mjs --port 9333 \
 *       --workspace /path/to/multi.code-workspace --shots /tmp/multi-shots
 *
 * Covered: three per-root daemons (cwd mapping), three-project status, root
 * pickers in both widgets, independent root selection, search isolation,
 * Code info + symbol usages + code-link legend per root, Git status/changed
 * symbols/change-impact per root, non-Git error, independent daemon restart,
 * daemon SIGKILL isolation + Retry recovery, root removal/reattachment through
 * WorkspaceService (picklist, daemon detach/attach, fallback), and graph
 * close/reopen in a multi-root workspace.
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
const SHOTS = args.shots ?? '/tmp/wonder-multiroot-shots';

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

const evaluate = async expression => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
};
const waitFor = async (expr, timeout = 20000, interval = 200) => {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
        try { last = await evaluate(expr); if (last) return last; } catch { /* retry */ }
        await sleep(interval);
    }
    throw new Error(`waitFor timeout: ${expr} (last=${JSON.stringify(last)})`);
};
const shot = async name => {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
    return file;
};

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
const setPicker = async (selector, value) => {
    const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value === ${JSON.stringify(value)};
    })()`);
    await waitFor(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`, 10000);
    await sleep(700);
    return ok;
};
const activateGraph = async () => {
    await clickText('.wonder-sidebar-root button', 'Open Wonder Graph');
    await waitFor(`(() => {
        const root = document.querySelector('.wonder-graph-root');
        const canvas = root?.querySelector('.wonder-canvas');
        return !!root && !!canvas && canvas.width > 2 && canvas.getBoundingClientRect().width > 100;
    })()`, 20000, 200);
};

const SIDEBAR_NODES_EXPR = `(() => {
    const stat = [...document.querySelectorAll('.wonder-sidebar-root .wonder-stat')]
        .find(s => [...s.querySelectorAll('.wonder-small, .wonder-muted')].some(l => l.textContent.trim() === 'Nodes'));
    const v = stat?.querySelector('.wonder-stat-value')?.textContent ?? '';
    const n = Number(v.replace(/[^0-9]/g, ''));
    return Number.isFinite(n) && v !== '' ? n : null;
})()`;
const sidebarNodes = async () => (await evaluate(SIDEBAR_NODES_EXPR)) ?? NaN;
const sidebarText = () => evaluate(`document.querySelector('.wonder-sidebar-root')?.innerText || ''`);
const graphSideText = () => evaluate(`document.querySelector('.wonder-side')?.innerText || ''`);
const sideTitle = () => evaluate(`document.querySelector('.wonder-side-title')?.textContent || ''`);
const graphSectionText = () => evaluate(`[...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n')`);
const statusBarHas = regexpSource => evaluate(`[...document.querySelectorAll('#theia-statusBar .element, .theia-statusBar .element')]
    .some(e => new RegExp(${JSON.stringify(regexpSource)}).test(e.textContent || ''))`);

const search = async (query, timeoutMs = 20000) => {
    await evaluate(`(() => {
        const input = document.querySelector('.wonder-search');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    // Wait for the old result dropdown to unmount so a stale hits list from the
    // previous query is never mistaken for the new query's result.
    await waitFor(`!document.querySelector('.wonder-hits')`, 5000).catch(() => null);
    await sleep(80);
    await evaluate(`(() => {
        const input = document.querySelector('.wonder-search');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(query)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(`document.querySelectorAll('.wonder-hits button').length > 0 || /No matches/.test(document.querySelector('.wonder-hits')?.textContent || '')`, timeoutMs).catch(() => null);
    await sleep(150);
    return evaluate(`({
        hits: [...document.querySelectorAll('.wonder-hits button')].map(b => b.textContent),
        noMatches: /No matches/.test(document.querySelector('.wonder-hits')?.textContent || '')
    })`);
};
const selectHit = async needle => {
    const result = await search(needle);
    await evaluate(`(() => {
        const hit = [...document.querySelectorAll('.wonder-hits button')].find(b => b.textContent.includes(${JSON.stringify(needle)}))
            || document.querySelector('.wonder-hits button');
        if (!hit) return false;
        hit.click();
        return true;
    })()`);
    await waitFor(`document.querySelector('.wonder-side-title')?.textContent === ${JSON.stringify(needle)}`, 15000);
    await sleep(500);
    return result;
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
const codeLinksLegend = async () => {
    const clicked = await clickExact('.wonder-bar button', 'Code links');
    await sleep(700);
    const info = await waitFor(`(() => {
        const b = [...document.querySelectorAll('.wonder-bar button')].find(x => x.textContent.trim() === 'Code links');
        const t = document.querySelector('.wonder-legend')?.textContent || '';
        const m = t.match(/(\\d+)\\s+code links?\\s*·\\s*(\\d+) files analysed/);
        return b?.getAttribute('aria-pressed') === 'true' && m ? { edges: Number(m[1]), files: Number(m[2]), text: t } : null;
    })()`, 20000).catch(() => null);
    await sleep(400);
    const pixels = await canvasPixels();
    await clickExact('.wonder-bar button', 'Code links');
    await sleep(250);
    return { clicked, info, pixels };
};

const daemonInfo = () => {
    try {
        const pids = execSync('pgrep -x wonder-daemon', { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);
        return pids.map(pid => {
            let cwd = '';
            try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* exited */ }
            return { pid, cwd };
        });
    } catch { return []; }
};
const daemonByCwd = () => {
    const map = {};
    for (const d of daemonInfo()) {
        if (d.cwd) map[d.cwd] = d.pid;
    }
    return map;
};
const waitForDaemonMap = async (predicate, timeout = 45000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const map = daemonByCwd();
        if (predicate(map)) return map;
        await sleep(250);
    }
    return null;
};
const waitForNewDaemonAt = (cwd, oldPid, timeout = 45000) =>
    waitForDaemonMap(map => !!map[cwd] && map[cwd] !== oldPid, timeout);

const workspaceServiceCall = async body => evaluate(`(async () => {
    const container = window.theia.container;
    const key = [...container._bindingDictionary._map.keys()].find(k => k?.name === 'WorkspaceService');
    if (!key) return { ok: false, reason: 'WorkspaceService binding not found' };
    const svc = container.get(key);
    ${body}
})()`);

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------
const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const readWorkspaceFolders = () => {
    if (!WORKSPACE) return null;
    try {
        const data = JSON.parse(fs.readFileSync(WORKSPACE, 'utf8'));
        return (data.folders ?? []).map(f => String(f.path ?? ''));
    } catch { return null; }
};

try {
    // -- Three roots attached, one daemon per root ----------------------------
    await waitFor(`!!document.querySelector('.wonder-sidebar-root')`, 30000);
    await waitFor(`/Up to date|nodes/.test(document.querySelector('.wonder-sidebar-root')?.textContent || '')`, 60000);
    await waitFor(`[...document.querySelectorAll('.wonder-root-picker')].length === 2 && [...document.querySelectorAll('.wonder-root-picker')].every(s => s.options.length === 3)`, 30000);
    const pickerValues = await evaluate(`[...document.querySelectorAll('.wonder-root-picker')].map(s => ({
        cls: s.parentElement?.className,
        value: s.value,
        options: [...s.options].map(o => o.value)
    }))`);
    const rootOptions = pickerValues[0]?.options ?? [];
    const sidePicker = '.wonder-side-header .wonder-root-picker';
    const graphPicker = '.wonder-bar .wonder-root-picker';
    const plainPath = rootOptions.find(p => /\/plain$/.test(p)) ?? '';
    const repoAPath = rootOptions.find(p => /\/repo-a$/.test(p)) ?? '';
    const repoBPath = rootOptions.find(p => /\/repo-b$/.test(p)) ?? '';
    const rootsSprout = !!plainPath && !!repoAPath && !!repoBPath;
    check('workspace exposes three roots in both pickers', rootsSprout && pickerValues.length === 2 && pickerValues.every(p => p.options.length === 3),
        JSON.stringify(pickerValues.map(p => p.options.map(o => o.split('/').pop()))));
    const initialDaemons = daemonByCwd();
    const initialThree = daemonInfo().length === 3 && !!initialDaemons[repoAPath] && !!initialDaemons[repoBPath] && !!initialDaemons[plainPath]
        && new Set([initialDaemons[repoAPath], initialDaemons[repoBPath], initialDaemons[plainPath]]).size === 3;
    check('one daemon per root with matching cwd', initialThree,
        JSON.stringify({ 'repo-a': initialDaemons[repoAPath], 'repo-b': initialDaemons[repoBPath], plain: initialDaemons[plainPath] }));
    const threeProjects = await waitFor(`[...document.querySelectorAll('#theia-statusBar .element, .theia-statusBar .element')].some(e => /Wonder:.*3 projects/.test(e.textContent || ''))`, 15000).catch(() => false);
    check('status bar reports 3 projects', !!threeProjects);
    await shot('01-initial-three-roots');

    // -- Independent root selection in sidebar vs graph -----------------------
    await setPicker(graphPicker, repoBPath);
    const graphB = await search('useB.ts');
    const graphBNoA = await search('a.ts');
    const graphBNoPlain = await search('plain.ts');
    const graphBUseB = graphB.hits.some(h => /\/src\/useB\.ts$/.test(h));
    const graphBIsolated = graphBUseB && graphBNoA.hits.length === 0 && graphBNoA.noMatches
        && graphBNoPlain.hits.length === 0 && graphBNoPlain.noMatches;
    const sideStillA = await evaluate(`document.querySelector(${JSON.stringify(sidePicker)})?.value`) === repoAPath;
    const sideNodesA = await sidebarNodes();
    check('graph root picker selects repo-b independently of sidebar', graphBIsolated && sideStillA && sideNodesA === 5,
        `graph hits=${JSON.stringify(graphB.hits)}; no a.ts=${graphBNoA.noMatches}; no plain=${graphBNoPlain.noMatches}; sidebar=${sideStillA ? 'repo-a' : 'changed'} nodes=${sideNodesA}`);
    await shot('02-graph-repo-b');

    await setPicker(sidePicker, plainPath);
    const sidePlainNodes = await sidebarNodes();
    const sidePlainOk = await waitFor(`(() => {
        const t = document.querySelector('.wonder-sidebar-root')?.innerText || '';
        return /Up to date/.test(t);
    })()`, 15000).then(() => true).catch(() => false);
    const graphStillB = await evaluate(`document.querySelector(${JSON.stringify(graphPicker)})?.value`) === repoBPath;
    check('sidebar root picker selects non-Git plain root independently', sidePlainNodes === 4 && sidePlainOk && graphStillB,
        `sidebar nodes=${sidePlainNodes} healthy=${sidePlainOk}; graph still repo-b=${graphStillB}`);
    await shot('03-sidebar-plain-graph-b');

    // -- repo-a: Code info, symbol usages, Git, change impact, code links ----
    await setPicker(graphPicker, repoAPath);
    await selectHit('a.ts');
    const repoACode = await waitFor(`(() => {
        const t = document.querySelector('.wonder-side')?.innerText || '';
        return /Used by \\(1\\)/i.test(t) && /src\\/useA\\.ts/.test(t) && /Exports \\(3\\)/i.test(t)
            && /alpha/.test(t) && /sharedA/.test(t) && /changedA/.test(t)
            && !/beta|sharedB|changedB|plainSym|plainAdded/.test(t);
    })()`, 20000).catch(() => false);
    check('repo-a Code info isolated (Used by/Exports)', !!repoACode);
    await evaluate(`(() => {
        const b = [...document.querySelectorAll('.wonder-code-sym-btn')].find(x => /alpha/.test(x.textContent));
        b?.click();
    })()`);
    const repoAUsage = await waitFor(`(() => {
        const btn = [...document.querySelectorAll('.wonder-code-sym-btn')].find(b => /alpha/.test(b.textContent));
        const li = btn?.closest('li')?.innerText || '';
        return /USAGES/i.test(li) && /useA\\.ts:3/.test(li) && !/plain\\.ts|useB\\.ts/.test(li) ? li : null;
    })()`, 20000).catch(() => false);
    check('repo-a symbol usages isolated', !!repoAUsage, typeof repoAUsage === 'string' ? repoAUsage.replace(/\s+/g, ' ').slice(0, 120) : '');

    // Semantic query on repo-a: per-root language server, results stay in root.
    await evaluate(`document.querySelector('button[data-sem-toggle="alpha"]')?.click()`);
    await waitFor(`!!document.querySelector('.wonder-sem-panel')`, 10000);
    await evaluate(`document.querySelector('button[data-sem-query="references"]')?.click()`);
    const repoASem = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-result[data-sem-kind="references"]');
        if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
        return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
    })()`, 90000, 500).catch(() => null);
    check('repo-a semantic references isolated via language server',
        !!repoASem && repoASem.status === 'resolved' && /^lsp-/.test(repoASem.backend)
            && /useA\.ts/.test(repoASem.text) && !/useB\.ts|plain\.ts|b\.ts/.test(repoASem.text),
        repoASem ? `${repoASem.backend} ${repoASem.status} :: ${repoASem.text.replace(/\\s+/g, ' ').trim().slice(0, 140)}` : 'no result');
    await shot('04-repo-a-code');

    const repoAGit = await waitFor(`(() => {
        const sec = [...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n');
        return /1 change/.test(sec) && /src\\/a\\.ts/.test(sec) && /defines alpha, sharedA, changedA/.test(sec)
            && !/src\\/b\\.ts|no Git repository/.test(sec) ? sec : null;
    })()`, 20000).catch(() => false);
    check('repo-a Git status/changed symbols isolated', !!repoAGit);
    await clickExact('.wonder-side button', 'Analyze change impact');
    const repoAImpact = await waitFor(`(() => {
        const sec = [...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n');
        return /2 files, 1 symbol reference/.test(sec) && /src\\/useA\\.ts/.test(sec) && /alpha · via Import/.test(sec)
            && !/src\\/b\\.ts/.test(sec) ? sec : null;
    })()`, 20000).catch(() => false);
    check('repo-a Git change impact isolated', !!repoAImpact, typeof repoAImpact === 'string' ? (repoAImpact.match(/2 files, 1 symbol reference/) || [''])[0] : '');
    const linksA = await codeLinksLegend();
    check('repo-a code-link edges drawn', !!linksA.clicked && linksA.info?.edges === 1 && linksA.info?.files === 2
        && (linksA.pixels?.codeLink ?? 0) > 0,
        linksA.info ? `${linksA.info.edges} link/${linksA.info.files} files, pixels=${linksA.pixels?.codeLink}` : 'no legend');
    await shot('05-repo-a-links');

    // -- repo-b: Code info, symbol usages, Git, change impact, code links ----
    await setPicker(graphPicker, repoBPath);
    await selectHit('b.ts');
    const repoBCode = await waitFor(`(() => {
        const t = document.querySelector('.wonder-side')?.innerText || '';
        return /Used by \\(1\\)/i.test(t) && /src\\/useB\\.ts/.test(t) && /Exports \\(3\\)/i.test(t)
            && /beta/.test(t) && /sharedB/.test(t) && /changedB/.test(t)
            && !/alpha|sharedA|changedA|plainSym|plainAdded/.test(t);
    })()`, 20000).catch(() => false);
    check('repo-b Code info isolated (Used by/Exports)', !!repoBCode);
    await evaluate(`(() => {
        const b = [...document.querySelectorAll('.wonder-code-sym-btn')].find(x => /beta/.test(x.textContent));
        b?.click();
    })()`);
    const repoBUsage = await waitFor(`(() => {
        const btn = [...document.querySelectorAll('.wonder-code-sym-btn')].find(b => /beta/.test(b.textContent));
        const li = btn?.closest('li')?.innerText || '';
        return /USAGES/i.test(li) && /useB\\.ts:3/.test(li) && !/plain\\.ts|useA\\.ts/.test(li) ? li : null;
    })()`, 20000).catch(() => false);
    check('repo-b symbol usages isolated', !!repoBUsage, typeof repoBUsage === 'string' ? repoBUsage.replace(/\s+/g, ' ').slice(0, 120) : '');
    await shot('06-repo-b-code');

    const repoBGit = await waitFor(`(() => {
        const sec = [...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n');
        return /1 change/.test(sec) && /src\\/b\\.ts/.test(sec) && /defines beta, sharedB, changedB/.test(sec)
            && !/src\\/a\\.ts|no Git repository/.test(sec) ? sec : null;
    })()`, 20000).catch(() => false);
    check('repo-b Git status/changed symbols isolated', !!repoBGit);
    await clickExact('.wonder-side button', 'Analyze change impact');
    const repoBImpact = await waitFor(`(() => {
        const sec = [...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n');
        return /2 files, 1 symbol reference/.test(sec) && /src\\/useB\\.ts/.test(sec) && /beta · via Import/.test(sec)
            && !/src\\/a\\.ts/.test(sec) ? sec : null;
    })()`, 20000).catch(() => false);
    check('repo-b Git change impact isolated', !!repoBImpact, typeof repoBImpact === 'string' ? (repoBImpact.match(/2 files, 1 symbol reference/) || [''])[0] : '');
    const linksB = await codeLinksLegend();
    check('repo-b code-link edges drawn', !!linksB.clicked && linksB.info?.edges === 1 && linksB.info?.files === 2
        && (linksB.pixels?.codeLink ?? 0) > 0,
        linksB.info ? `${linksB.info.edges} link/${linksB.info.files} files, pixels=${linksB.pixels?.codeLink}` : 'no legend');
    await shot('07-repo-b-links');

    // -- plain root: Code info, Git error, no cross-root leak ----------------
    await setPicker(graphPicker, plainPath);
    await selectHit('plain.ts');
    const plainCode = await waitFor(`(() => {
        const t = document.querySelector('.wonder-side')?.innerText || '';
        return /Exports \\(2\\)/i.test(t) && /plainSym/.test(t) && /plainAdded/.test(t)
            && !/alpha|beta|sharedA|sharedB|changedA|changedB/.test(t) && !/Used by/i.test(t);
    })()`, 20000).catch(() => false);
    check('plain root Code info isolated (Exports)', !!plainCode);
    await evaluate(`(() => {
        const b = [...document.querySelectorAll('.wonder-code-sym-btn')].find(x => /plainSym/.test(x.textContent));
        b?.click();
    })()`);
    const plainUsage = await waitFor(`(() => {
        const btn = [...document.querySelectorAll('.wonder-code-sym-btn')].find(b => /plainSym/.test(b.textContent));
        const li = btn?.closest('li')?.innerText || '';
        return /USAGES/i.test(li) && /No usages found/i.test(li) && !/useA\\.ts|useB\\.ts/.test(li) ? li : null;
    })()`, 20000).catch(() => false);
    check('plain root symbol usages show no cross-root matches', !!plainUsage);

    // Semantic query on the non-Git plain root: its own language-server
    // session answers without leaking repo-a/repo-b symbols.
    await evaluate(`document.querySelector('button[data-sem-toggle="plainSym"]')?.click()`);
    await waitFor(`!!document.querySelector('.wonder-sem-panel')`, 10000);
    await evaluate(`document.querySelector('button[data-sem-query="references"]')?.click()`);
    const plainSem = await waitFor(`(() => {
        const el = document.querySelector('.wonder-sem-result[data-sem-kind="references"]');
        if (!el || el.getAttribute('data-sem-status') === 'loading') return null;
        return { status: el.getAttribute('data-sem-status'), backend: el.getAttribute('data-sem-backend'), text: el.textContent || '' };
    })()`, 90000, 500).catch(() => null);
    check('plain root semantic query isolated (no cross-root targets)',
        !!plainSem && /^lsp-/.test(plainSem.backend) && ['resolved', 'unresolved', 'ambiguous'].includes(plainSem.status)
            && !/useA\.ts|useB\.ts|a\.ts:|b\.ts:/.test(plainSem.text),
        plainSem ? `${plainSem.backend} ${plainSem.status} :: ${plainSem.text.replace(/\\s+/g, ' ').trim().slice(0, 140)}` : 'no result');
    const plainGit = await waitFor(`(() => {
        const sec = [...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n');
        return /no Git repository found for this workspace root/.test(sec)
            && !/src\\/a\\.ts|src\\/b\\.ts|1 change/.test(sec) ? sec : null;
    })()`, 20000).catch(() => false);
    check('non-Git root reports no Git repository without leaking', !!plainGit);
    const linksPlain = await codeLinksLegend();
    check('plain root has zero code-link edges', !!linksPlain.clicked && linksPlain.info?.edges === 0 && linksPlain.info?.files === 1
        && (linksPlain.pixels?.codeLink ?? 0) === 0,
        linksPlain.info ? `${linksPlain.info.edges} links/${linksPlain.info.files} files, pixels=${linksPlain.pixels?.codeLink}` : 'no legend');
    await shot('08-plain-root-git-error');

    // -- Independent daemon restart (Restart Engine targets first root) -------
    await setPicker(sidePicker, repoAPath);
    await setPicker(graphPicker, repoAPath);
    await waitFor(`(() => {
        const t = document.querySelector('.wonder-sidebar-root')?.innerText || '';
        return /Up to date/.test(t) && !/Unavailable/.test(t);
    })()`, 15000).catch(() => null);
    const beforeRestart = daemonByCwd();
    const restartClicked = await clickExact('.wonder-sidebar-root button', 'Restart Engine');
    const afterRestart = await waitForNewDaemonAt(repoAPath, beforeRestart[repoAPath]);
    const othersUnchanged = !!afterRestart
        && afterRestart[repoBPath] === beforeRestart[repoBPath]
        && afterRestart[plainPath] === beforeRestart[plainPath];
    const sidebarRecovered = await waitFor(`(() => {
        const t = document.querySelector('.wonder-sidebar-root')?.innerText || '';
        return /Up to date/.test(t) && !/Unavailable|Restarting|Starting/i.test(t);
    })()`, 45000, 250).catch(() => false);
    check('Restart Engine restarts only repo-a daemon', !!restartClicked && !!afterRestart && othersUnchanged && !!sidebarRecovered,
        `repo-a ${beforeRestart[repoAPath]} -> ${afterRestart?.[repoAPath] ?? 'none'}; repo-b=${afterRestart?.[repoBPath] === beforeRestart[repoBPath]}; plain=${afterRestart?.[plainPath] === beforeRestart[plainPath]}`);
    const postRestartSearch = await search('a.ts');
    check('repo-a healthy after restart and other roots searchable', postRestartSearch.hits.some(h => /\/src\/a\.ts$/.test(h))
        && !!afterRestart && daemonInfo().length === 3);
    await shot('09-after-independent-restart');

    // -- Daemon SIGKILL isolation on plain + Retry recovery -------------------
    await activateGraph();
    await setPicker(graphPicker, plainPath);
    await selectHit('plain.ts');
    const beforeKill = daemonByCwd();
    const plainVictim = beforeKill[plainPath];
    let killError = null;
    try { process.kill(plainVictim, 'SIGKILL'); } catch (e) { killError = e.message; }
    let errorShown = false;
    for (let attempt = 0; attempt < 30 && !errorShown; attempt++) {
        await clickExact('.wonder-bar button', 'Reload');
        await sleep(200);
        errorShown = await evaluate(`(() => {
            const msg = document.querySelector('.wonder-stage-message');
            if (!msg || !/Could not load the graph/.test(msg.textContent || '')) return false;
            const hasRetry = [...msg.querySelectorAll('button')].some(b => b.textContent.trim() === 'Retry');
            const hasRestart = [...msg.querySelectorAll('button')].some(b => b.textContent.trim() === 'Restart engine');
            return hasRetry && hasRestart;
        })()`);
    }
    const healthyOthers = (() => {
        const map = daemonByCwd();
        return map[repoAPath] === beforeKill[repoAPath] && map[repoBPath] === beforeKill[repoBPath];
    })();
    const sideHealthy = await evaluate(`/Up to date/.test(document.querySelector('.wonder-sidebar-root')?.innerText || '')`);
    check('plain daemon kill surfaces Retry and leaves other roots healthy', errorShown && healthyOthers && sideHealthy,
        `victim=${plainVictim}${killError ? ` (${killError})` : ''} retryError=${errorShown} repo-a/b unchanged=${healthyOthers}`);
    if (errorShown) await shot('10-plain-daemon-error');

    let retryClicked = false;
    const retryDeadline = Date.now() + 45000;
    while (Date.now() < retryDeadline && !retryClicked) {
        retryClicked = await evaluate(`(() => {
            const msg = document.querySelector('.wonder-stage-message');
            if (!msg || !/Could not load the graph/.test(msg.textContent || '')) return false;
            const btn = [...msg.querySelectorAll('button')].find(b => b.textContent.trim() === 'Retry');
            if (!btn || btn.disabled) return false;
            btn.click();
            return true;
        })()`);
        await sleep(200);
    }
    const afterKill = await waitForNewDaemonAt(plainPath, plainVictim, 45000);
    const recoveredPlain = await waitFor(`(() => {
        const err = document.querySelector('.wonder-stage-message')?.textContent || '';
        const c = document.querySelector('.wonder-canvas');
        return !/Could not load the graph/.test(err) && !!c && c.width > 2;
    })()`, 45000, 250).catch(() => false);
    const othersStillHealthy = !!afterKill
        && afterKill[repoAPath] === beforeKill[repoAPath]
        && afterKill[repoBPath] === beforeKill[repoBPath];
    const plainSearchAfter = await search('plain.ts');
    check('plain daemon recovered via Retry without disturbing other roots', !!retryClicked && !!afterKill && !!recoveredPlain && othersStillHealthy
        && plainSearchAfter.hits.some(h => /\/src\/plain\.ts$/.test(h)),
        `plain ${plainVictim} -> ${afterKill?.[plainPath] ?? 'none'}; repo-a/b unchanged=${othersStillHealthy}`);
    await shot('11-plain-recovered');

    // -- Remove plain root while selected in both widgets ---------------------
    await setPicker(sidePicker, plainPath);
    await setPicker(graphPicker, plainPath);
    await selectHit('plain.ts');
    const beforeRemove = daemonByCwd();
    const removeResult = await workspaceServiceCall(`
        const stat = svc.tryGetRoots().find(r => r.resource.path.fsPath() === ${JSON.stringify(plainPath)});
        if (!stat) return { ok: false, reason: 'plain root not found' };
        await svc.removeRoots([stat.resource]);
        return { ok: true, roots: svc.tryGetRoots().map(r => r.resource.path.fsPath()) };
    `);
    const rootsAfterRemove = await waitFor(`[...document.querySelectorAll('.wonder-root-picker')].every(s => s.options.length === 2)`, 20000).catch(() => false);
    const daemonsAfterRemove = await waitForDaemonMap(map => Object.keys(map).length === 2 && !map[plainPath], 30000) ?? daemonByCwd();
    const fallbackPickers = await evaluate(`[...document.querySelectorAll('.wonder-root-picker')].map(s => s.value)`);
    const fallbackSidebar = await waitFor(`(() => {
        const t = document.querySelector('.wonder-sidebar-root')?.innerText || '';
        const n = ${SIDEBAR_NODES_EXPR};
        return n === 5 && /Up to date/.test(t) ? n : null;
    })()`, 20000).catch(() => null);
    const twoProjects = await waitFor(`[...document.querySelectorAll('#theia-statusBar .element, .theia-statusBar .element')].some(e => /Wonder:.*2 projects/.test(e.textContent || ''))`, 15000).catch(() => false);
    const foldersAfterRemove = readWorkspaceFolders();
    const removeFileOk = foldersAfterRemove ? foldersAfterRemove.length === 2 && !foldersAfterRemove.some(p => /plain/.test(p)) : true;
    const removeDaemonsOk = Object.keys(daemonsAfterRemove).length === 2
        && daemonsAfterRemove[repoAPath] === beforeRemove[repoAPath]
        && daemonsAfterRemove[repoBPath] === beforeRemove[repoBPath]
        && !daemonsAfterRemove[plainPath];
    check('removing selected plain root detaches its daemon and falls back to repo-a',
        !!removeResult?.ok && !!rootsAfterRemove && removeDaemonsOk && fallbackSidebar === 5
            && fallbackPickers.length === 2 && fallbackPickers.every(v => v === repoAPath)
            && !!twoProjects && removeFileOk,
        `roots=${JSON.stringify(removeResult?.roots)} daemons=${JSON.stringify(daemonsAfterRemove)} pickers=${JSON.stringify(fallbackPickers.map(v => v.split('/').pop()))} projects2=${!!twoProjects}`);
    const noLeakRemoved = await (async () => {
        await selectHit('a.ts');
        const code = await waitFor(`(() => {
            const t = document.querySelector('.wonder-side')?.innerText || '';
            return /Used by \\(1\\)/i.test(t) && /alpha/.test(t) && !/plainSym|plainAdded/.test(t) ? t : null;
        })()`, 20000).catch(() => null);
        const hitsPlain = await search('plain.ts');
        return !!code && hitsPlain.hits.length === 0 && hitsPlain.noMatches;
    })();
    check('removed root leaves no search or Code info leak', noLeakRemoved);
    await shot('12-after-remove-root');

    // -- Reattach plain root via WorkspaceService -----------------------------
    const addResult = await workspaceServiceCall(`
        const roots = svc.tryGetRoots();
        if (roots.length === 0) return { ok: false, reason: 'no remaining roots' };
        const UriCtor = roots[0].resource.constructor;
        const uri = new UriCtor('file://' + ${JSON.stringify(plainPath)});
        await svc.addRoot([uri]);
        return { ok: true, roots: svc.tryGetRoots().map(r => r.resource.path.fsPath()) };
    `);
    const rootsAfterAdd = await waitFor(`[...document.querySelectorAll('.wonder-root-picker')].every(s => s.options.length === 3)`, 25000).catch(() => false);
    const daemonsAfterAdd = await waitForDaemonMap(map => Object.keys(map).length === 3 && !!map[plainPath] && !!map[repoAPath] && !!map[repoBPath], 45000) ?? daemonByCwd();
    const newPlainPid = daemonsAfterAdd[plainPath];
    const threeProjectsAgain = await waitFor(`[...document.querySelectorAll('#theia-statusBar .element, .theia-statusBar .element')].some(e => /Wonder:.*3 projects/.test(e.textContent || ''))`, 15000).catch(() => false);
    const foldersAfterAdd = readWorkspaceFolders();
    const addFileOk = foldersAfterAdd
        ? foldersAfterAdd.length === 3 && /repo-a/.test(foldersAfterAdd[0]) && /repo-b/.test(foldersAfterAdd[1]) && /plain/.test(foldersAfterAdd[2])
        : true;
    const addDaemonsOk = newPlainPid && newPlainPid !== beforeRemove[plainPath]
        && daemonsAfterAdd[repoAPath] === beforeRemove[repoAPath]
        && daemonsAfterAdd[repoBPath] === beforeRemove[repoBPath];
    check('reattaching plain root spawns its daemon and restores picklists/status bar',
        !!addResult?.ok && !!rootsAfterAdd && !!addDaemonsOk && !!threeProjectsAgain && addFileOk,
        `roots=${JSON.stringify(addResult?.roots)} plainDaemon=${beforeRemove[plainPath]} -> ${newPlainPid}; folders=${JSON.stringify(foldersAfterAdd)}`);
    await setPicker(sidePicker, plainPath);
    await setPicker(graphPicker, plainPath);
    await selectHit('plain.ts');
    const reattachNodes = await waitFor(`(() => {
        const n = ${SIDEBAR_NODES_EXPR};
        const t = document.querySelector('.wonder-sidebar-root')?.innerText || '';
        return n === 4 && /Up to date/.test(t) ? n : null;
    })()`, 30000).catch(() => null);
    const reattachCode = await waitFor(`(() => {
        const t = document.querySelector('.wonder-side')?.innerText || '';
        return /Exports \\(2\\)/i.test(t) && /plainSym/.test(t) && /plainAdded/.test(t)
            && !/alpha|beta|sharedA/.test(t) ? t : null;
    })()`, 20000).catch(() => false);
    const reattachGit = await waitFor(`/no Git repository found for this workspace root/.test([...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n'))`, 20000).catch(() => false);
    const reattachPlainHits = await search('plain.ts');
    const reattachNoAlpha = await search('a.ts');
    check('reattached plain root works in isolation (nodes/Code info/Git error)',
        reattachNodes === 4 && !!reattachCode && !!reattachGit
            && reattachPlainHits.hits.some(h => /\/src\/plain\.ts$/.test(h))
            && reattachNoAlpha.hits.length === 0 && reattachNoAlpha.noMatches,
        `nodes=${reattachNodes} plainHits=${JSON.stringify(reattachPlainHits.hits)} noAlpha=${reattachNoAlpha.noMatches}`);
    await shot('13-after-reattach-plain');

    // Re-verify repo-a after root lifecycle round-trip.
    await setPicker(graphPicker, repoAPath);
    await selectHit('a.ts');
    const repoAAfter = await waitFor(`(() => {
        const t = document.querySelector('.wonder-side')?.innerText || '';
        return /Used by \\(1\\)/i.test(t) && /alpha/.test(t) && /changedA/.test(t) && !/plainSym|plainAdded/.test(t);
    })()`, 20000).catch(() => false);
    const repoAGitAfter = await waitFor(`(() => {
        const sec = [...document.querySelectorAll('.wonder-side .wonder-section')].map(s => s.innerText).join('\\n');
        return /1 change/.test(sec) && /src\\/a\\.ts/.test(sec) && !/src\\/b\\.ts|src\\/plain\\.ts/.test(sec);
    })()`, 20000).catch(() => false);
    check('repo-a remains isolated after root lifecycle round-trip', !!repoAAfter && !!repoAGitAfter);
    await shot('14-repo-a-after-reattach');

    // -- Close and reopen Wonder Graph in multi-root workspace ----------------
    await setPicker(sidePicker, repoAPath);
    await setPicker(graphPicker, repoAPath);
    await activateGraph();
    const closeClicked = await evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.lm-TabBar-tab')].filter(t => t.getClientRects().length > 0 && /Wonder Graph/.test(t.textContent || ''));
        const tab = tabs[tabs.length - 1];
        const icon = tab?.querySelector('.lm-TabBar-tabCloseIcon');
        if (!icon) return false;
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
        return tabs.length === 0 && !document.querySelector('.wonder-graph-root');
    })()`, 10000).catch(() => false);
    await activateGraph();
    const reopened = await waitFor(`(() => {
        const tabs = [...document.querySelectorAll('.lm-TabBar-tab')].filter(t => t.getClientRects().length > 0 && /Wonder Graph/.test(t.textContent || ''));
        const picker = document.querySelector('.wonder-bar .wonder-root-picker');
        const c = document.querySelector('.wonder-canvas');
        return tabs.length > 0 && !!document.querySelector('.wonder-graph-root .wonder-bar') && !!c && c.width > 2
            && !!picker && picker.options.length === 3 ? { value: picker.value } : null;
    })()`, 20000).catch(() => null);
    const reopenHits = await search('a.ts');
    check('Wonder Graph closes and reopens with all three roots', !!closeClicked && !!closed && !!reopened
        && reopenHits.hits.some(h => /\/src\/a\.ts$/.test(h)),
        reopened ? `picker=${String(reopened.value).split('/').pop()}` : 'not reopened');
    await shot('15-reopened-multiroot');

    // Final daemon cardinality and fixture workspace sanity.
    const finalDaemons = daemonInfo();
    const finalMap = daemonByCwd();
    check('final state keeps exactly three root daemons', finalDaemons.length === 3
        && !!finalMap[repoAPath] && !!finalMap[repoBPath] && !!finalMap[plainPath]);
} catch (error) {
    check('multi-root e2e run completed', false, String(error));
    await shot('99-error').catch(() => undefined);
} finally {
    ws.close();
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
