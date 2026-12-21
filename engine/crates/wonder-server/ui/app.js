'use strict';
/* Wonder Dev UI. All project-derived text is inserted with textContent, never innerHTML. */

// ---------- session + API ----------
const params = new URLSearchParams(location.search);
if (params.get('t')) {
  try { sessionStorage.setItem('wd.token', params.get('t')); } catch (_) {}
  history.replaceState(null, '', location.pathname + location.hash);
}
const token = (() => { try { return sessionStorage.getItem('wd.token') || ''; } catch (_) { return ''; } })();

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'X-Wonder-Token': token, ...(opts.headers || {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(body.error || r.statusText); e.status = r.status; throw e; }
  return body;
}
const qs = (o) => new URLSearchParams(o).toString();

// ---------- tiny DOM helper ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of kids.flat()) el.append(c instanceof Node ? c : document.createTextNode(c ?? ''));
  return el;
}
const $ = (s) => document.querySelector(s);
const announce = (t) => { $('#live').textContent = t; };
const fmtBytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`;
const fmtTime = (ms) => ms ? new Date(ms).toLocaleTimeString() : '—';

// ---------- shared state ----------
const S = { status: null, focus: '', depth: 2, layout: 'tree', hidden: true, selected: null, graph: null, gen: -1, cache: {} };

// ---------- page registry ----------
// `nav` is the order shown in the header; `boot` is the order caches are warmed on start-up.
const PAGES = {
  atlas:       { title: 'Atlas',       nav: 0, boot: 2, render: renderAtlas,       warm: () => api('/api/graph?' + qs({ focus: '', depth: 2 })).then(v => S.cache.graph = v) },
  home:        { title: 'Home',        nav: 1, boot: 1, render: renderHome,        warm: () => api('/api/status').then(v => S.status = v) },
  inspector:   { title: 'Inspector',   nav: 2, boot: 3, render: renderInspector,   warm: () => api('/api/tree?path=').then(v => S.cache.tree = v) },
  exclusions:  { title: 'Exclusions',  nav: 4, boot: 5, render: renderExclusions,  warm: () => api('/api/exclusions').then(v => S.cache.excl = v) },
  diagnostics: { title: 'Diagnostics', nav: 3, boot: 4, render: renderDiagnostics, warm: () => api('/api/diagnostics').then(v => S.cache.diag = v) },
  reports:     { title: 'Reports',     nav: 5, boot: 6, render: renderReports,     warm: () => api('/api/export/preview').then(v => S.cache.exp = v) },
};

async function warmUp() {
  const order = Object.values(PAGES).sort((a, b) => a.boot - b.boot);
  for (const p of order) { try { await p.warm(); } catch (_) { /* pages surface their own errors */ } }
}

function buildNav() {
  const nav = $('#nav');
  nav.textContent = '';
  for (const [key, p] of Object.entries(PAGES).sort((a, b) => a[1].nav - b[1].nav)) {
    nav.append(h('a', { href: `#/${key}`, 'data-key': key }, p.title));
  }
}

function route() {
  const raw = location.hash.replace(/^#\/?/, '') || 'atlas';
  const [key, query] = raw.split('?');
  const page = PAGES[key] || PAGES.atlas;
  const k = PAGES[key] ? key : 'atlas';
  document.querySelectorAll('#nav a').forEach(a => a.removeAttribute('aria-current'));
  document.querySelectorAll('#nav a').forEach(a => { if (a.dataset.key === k) a.setAttribute('aria-current', 'page'); });
  const main = $('#view');
  main.className = k === 'atlas' ? 'fill' : '';
  main.textContent = '';
  S.teardown && S.teardown();
  S.teardown = null;
  document.title = `${page.title} · Wonder Dev`;
  page.render(main, new URLSearchParams(query || ''));
}

// ---------- status pill + polling ----------
const FRESH = {
  indexing:                { glyph: '◌', text: 'Indexing…', cls: 'warn' },
  up_to_date:              { glyph: '●', text: 'Up to date', cls: 'ok' },
  updating:                { glyph: '↻', text: 'Updating…', cls: 'warn' },
  reconciliation_required: { glyph: '⚠', text: 'Reconciliation required', cls: 'warn' },
  watcher_degraded:        { glyph: '▲', text: 'Watcher degraded — periodic rescans only', cls: 'warn' },
  error:                   { glyph: '✕', text: 'Error', cls: 'bad' },
};

function paintStatus() {
  const s = S.status; if (!s) return;
  const f = FRESH[s.freshness] || FRESH.error;
  const pill = $('#pill');
  pill.className = 'pill ' + f.cls;
  pill.textContent = `${f.glyph} ${f.text} · ${s.nodes.toLocaleString()} nodes`;
  $('#project').textContent = s.root_name;
}

async function poll() {
  try {
    S.status = await api('/api/status');
    paintStatus();
    if (S.status.generation !== S.gen) {
      S.gen = S.status.generation;
      S.onGeneration && S.onGeneration();
    }
    S.onStatus && S.onStatus();
  } catch (e) {
    const pill = $('#pill'); pill.className = 'pill bad';
    pill.textContent = e.status === 401 ? '✕ Session ended — restart wonder for a new link' : '✕ Service unreachable';
  }
}

// ---------- Home ----------
function renderHome(main) {
  const grid = h('div', { class: 'grid' });
  const recent = h('div');
  const draw = () => {
    const s = S.status; if (!s) return;
    grid.textContent = '';
    for (const [label, val] of [['Nodes', s.nodes.toLocaleString()], ['Excluded (last scan)', s.excluded_seen.toLocaleString()], ['Watched folders', s.watched_dirs.toLocaleString()], ['Generation', s.generation]]) {
      grid.append(h('div', { class: 'card' }, h('div', { class: 'muted' }, label), h('div', { class: 'n' }, val)));
    }
  };
  const loadRecent = async () => {
    try {
      const { changes } = await api('/api/changes');
      recent.textContent = '';
      if (!changes.length) { recent.append(h('p', { class: 'muted' }, 'No changes since the first scan.')); return; }
      const t = h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'Change'))));
      const tb = h('tbody');
      for (const c of changes.slice(0, 12)) {
        const parts = [];
        if (c.added.length) parts.push(`+${c.added.length} added`);
        if (c.removed.length) parts.push(`−${c.removed.length} removed`);
        if (c.renamed.length) parts.push(`↔${c.renamed.length} moved`);
        const sample = [...c.added, ...c.removed, ...c.renamed.map(r => r[1])][0] || '';
        tb.append(h('tr', {}, h('td', {}, fmtTime(c.at_ms)), h('td', {}, parts.join(', '), ' ', h('code', {}, sample))));
      }
      t.append(tb); recent.append(t);
    } catch (e) { recent.textContent = e.message; }
  };
  main.append(
    h('h1', {}, 'Your project, as a living map'),
    h('p', { class: 'muted' }, 'The folder on disk is the source of truth. This map is derived from it, kept in a local cache outside your repository, and never written into the project.'),
    grid,
    h('div', { class: 'row' }, h('a', { class: 'btn', href: '#/atlas' }, 'Open the Atlas'), h('button', { class: 'ghost', onclick: () => api('/api/rescan', { method: 'POST' }).then(() => announce('Rescan started')) }, 'Rescan now')),
    h('h2', { class: 'mt22' }, 'Recent changes'),
    recent,
  );
  draw(); loadRecent();
  S.onStatus = draw; S.onGeneration = loadRecent;
  S.teardown = () => { S.onStatus = S.onGeneration = null; };
}

// ---------- Atlas ----------
const THEME = {};
function readTheme() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ['--ink', '--muted', '--edge', '--sel', '--dir', '--canvas', '--panel', '--line']) THEME[k] = cs.getPropertyValue(k).trim();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { readTheme(); S.redraw && S.redraw(); });

function hueFor(ext) { let x = 7; for (const c of ext || '') x = (x * 31 + c.charCodeAt(0)) % 360; return x; }

function buildLayout(view, mode) {
  const byId = new Map(view.nodes.map(n => [n.id, { ...n, kids: [], parentNode: null }]));
  for (const e of view.edges) { const p = byId.get(e.from), c = byId.get(e.to); if (p && c) { p.kids.push(c); c.parentNode = p; } }
  const root = byId.get(view.focus);
  const weigh = (n) => (n.w = n.kids.length ? n.kids.reduce((a, k) => a + weigh(k), 0) : 1);
  weigh(root);
  const COLW = 230, ROWH = 26, RING = 150;
  if (mode === 'radial') {
    const place = (n, depth, a0, a1) => {
      const a = (a0 + a1) / 2; n.x = Math.cos(a) * depth * RING; n.y = Math.sin(a) * depth * RING;
      let cur = a0; for (const k of n.kids) { const span = (a1 - a0) * (k.w / n.w); place(k, depth + 1, cur, cur + span); cur += span; }
    };
    place(root, 0, -Math.PI / 2, Math.PI * 1.5 - 0.0001);
  } else {
    const place = (n, depth, start) => {
      n.x = depth * COLW; n.y = (start + n.w / 2) * ROWH;
      let cur = start; for (const k of n.kids) { place(k, depth + 1, cur); cur += k.w; }
    };
    place(root, 0, 0);
  }
  return { byId, root, nodes: [...byId.values()] };
}

function renderAtlas(main) {
  readTheme();
  let L = null, view = { k: 1, tx: 0, ty: 0 }, hits = [];
  const canvas = h('canvas', { tabindex: '0', role: 'application', 'aria-label': 'Project graph. Arrow keys move between nodes, Enter opens, F fits to screen.' });
  const ctx = canvas.getContext('2d');
  const side = h('aside', { class: 'side', 'aria-label': 'Selection details' });
  const crumb = h('span', { class: 'mono' });
  const search = h('input', { type: 'search', placeholder: 'Find file or folder  ( / )', 'aria-label': 'Search the map', class: 'w240' });
  const hitsBox = h('div', { class: 'hits', hidden: true });
  const depthSel = h('select', { 'aria-label': 'Depth' }, ...[1, 2, 3, 4, 8, 64].map(d => h('option', { value: d, selected: d === S.depth }, d === 64 ? 'All levels' : `${d} level${d > 1 ? 's' : ''}`)));
  const layoutSel = h('select', { 'aria-label': 'Layout' }, h('option', { value: 'tree', selected: S.layout === 'tree' }, 'Tree layout'), h('option', { value: 'radial', selected: S.layout === 'radial' }, 'Radial layout'));
  const hiddenCb = h('input', { type: 'checkbox', checked: S.hidden });
  const treeBox = h('div', { class: 'tree overlay', hidden: true });
  const stage = h('div', { class: 'stage' }, canvas, treeBox, h('div', { class: 'legend', 'aria-hidden': 'true' }, h('span', {}, '● folder'), h('span', {}, '■ file'), h('span', {}, '◆ symlink'), h('span', {}, '┄ aggregated')));
  let treeMode = false;
  const viewBtn = h('button', { class: 'ghost', onclick: () => { treeMode = !treeMode; treeBox.hidden = !treeMode; viewBtn.textContent = treeMode ? 'Graph view' : 'Text tree'; if (treeMode) paintTree(); } }, 'Text tree');
  const bar = h('div', { class: 'bar' },
    h('button', { class: 'ghost', onclick: () => focusOn(S.focus.includes('/') ? S.focus.slice(0, S.focus.lastIndexOf('/')) : '') , 'aria-label': 'Up one folder' }, '↑ Up'),
    crumb, search, depthSel, layoutSel, h('label', { class: 'row' }, hiddenCb, 'Hidden files'),
    h('button', { class: 'ghost', onclick: () => fit() }, 'Fit'), viewBtn);
  main.append(bar, h('div', { class: 'atlas' }, stage, side));
  stage.append(hitsBox);

  async function load() {
    try {
      const v = await api('/api/graph?' + qs({ focus: S.focus, depth: S.depth, hidden: S.hidden ? 1 : 0 }));
      S.graph = v; L = buildLayout(v, S.layout);
      if (S.selected && !L.byId.has(S.selected)) S.selected = null;
      crumb.textContent = '/' + S.focus;
      paintSide(); if (treeMode) paintTree();
      if (!view.fitted) fit(); else draw();
    } catch (e) {
      if (S.focus) { S.focus = ''; load(); return; }
      side.textContent = e.message;
    }
  }
  function focusOn(rel) { S.focus = rel; view.fitted = false; S.selected = null; load(); }

  // --- drawing ---
  function resize() {
    const r = stage.getBoundingClientRect(), d = devicePixelRatio || 1;
    canvas.width = Math.max(1, r.width * d); canvas.height = Math.max(1, r.height * d);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    draw();
  }
  function fit() {
    if (!L) return;
    const r = stage.getBoundingClientRect();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of L.nodes) { x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y); }
    const pad = 80, w = Math.max(1, x1 - x0), hh = Math.max(1, y1 - y0);
    const k = Math.min(1.4, (r.width - pad * 2) / w, (r.height - pad * 2) / hh);
    view = { k, tx: r.width / 2 - ((x0 + x1) / 2) * k, ty: r.height / 2 - ((y0 + y1) / 2) * k, fitted: true };
    draw();
  }
  const sx = (n) => n.x * view.k + view.tx, sy = (n) => n.y * view.k + view.ty;
  function shape(n, x, y, r) {
    ctx.beginPath();
    if (n.kind === 'directory' || n.kind === 'workspace') ctx.arc(x, y, r, 0, Math.PI * 2);
    else if (n.kind === 'symlink') { ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath(); }
    else ctx.roundRect(x - r * .85, y - r * .85, r * 1.7, r * 1.7, 2);
  }
  function draw() {
    const w = canvas.clientWidth, hh = canvas.clientHeight;
    ctx.clearRect(0, 0, w, hh);
    if (!L) return;
    ctx.lineWidth = 1; ctx.strokeStyle = THEME['--edge'];
    ctx.globalAlpha = .8;
    for (const n of L.nodes) {
      if (!n.parentNode) continue;
      const x0 = sx(n.parentNode), y0 = sy(n.parentNode), x1 = sx(n), y1 = sy(n);
      if ((x0 < -50 && x1 < -50) || (x0 > w + 50 && x1 > w + 50) || (y0 < -50 && y1 < -50) || (y0 > hh + 50 && y1 > hh + 50)) continue;
      ctx.beginPath(); ctx.moveTo(x0, y0);
      if (S.layout === 'tree') { const mx = (x0 + x1) / 2; ctx.bezierCurveTo(mx, y0, mx, y1, x1, y1); } else ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    hits = [];
    const showLabels = view.k > .35;
    ctx.font = '12px system-ui, sans-serif'; ctx.textBaseline = 'middle';
    for (const n of L.nodes) {
      const x = sx(n), y = sy(n);
      if (x < -120 || x > w + 120 || y < -20 || y > hh + 20) continue; // viewport culling
      const isDir = n.kind === 'directory' || n.kind === 'workspace';
      const r = isDir ? 7 : 5.5, sel = n.id === S.selected;
      shape(n, x, y, r);
      ctx.fillStyle = isDir ? THEME['--dir'] : n.kind === 'virtual' ? 'transparent' : `hsl(${hueFor(n.ext)} 55% 55%)`;
      ctx.fill();
      if (n.kind === 'virtual') { ctx.setLineDash([3, 3]); ctx.strokeStyle = THEME['--muted']; ctx.stroke(); ctx.setLineDash([]); }
      if (sel) { shape(n, x, y, r + 4); ctx.strokeStyle = THEME['--sel']; ctx.lineWidth = 2.5; ctx.stroke(); ctx.lineWidth = 1; }
      hits.push([x, y, r + 4, n]);
      const cc = S.graph.child_counts[n.id];
      if (showLabels || sel || isDir) {
        ctx.fillStyle = sel ? THEME['--sel'] : THEME['--ink'];
        const label = n.name + (isDir && cc && !n.kids.length ? ` (${cc})` : '');
        if (S.layout === 'tree') ctx.fillText(label, x + r + 6, y); else ctx.fillText(label, x + r + 5, y - r - 2);
      }
    }
  }
  S.redraw = draw;
  function pick(px, py) { for (let i = hits.length - 1; i >= 0; i--) { const [x, y, r, n] = hits[i]; if ((px - x) ** 2 + (py - y) ** 2 <= r * r) return n; } return null; }

  function select(n, say = true) {
    S.selected = n ? n.id : null; paintSide(); draw();
    if (n && say) announce(`${n.name}, ${n.kind}${n.kind === 'directory' ? ', ' + (S.graph.child_counts[n.id] || 0) + ' items' : ''}`);
  }
  function openNode(n) {
    if (!n || n.kind === 'virtual') { if (n) focusOn(n.rel_path); return; }
    if (n.kind === 'directory' || n.kind === 'workspace') focusOn(n.rel_path);
    else location.hash = `#/inspector?${qs({ path: n.rel_path })}`;
  }
  function paintSide() {
    side.textContent = '';
    const n = S.selected && L && L.byId.get(S.selected);
    if (!n) { side.append(h('p', { class: 'muted' }, 'Select a node. Double-click a folder to focus it, a file to inspect it.')); return; }
    side.append(h('h2', {}, n.name), h('p', { class: 'mono' }, '/' + n.rel_path),
      h('table', {}, h('tbody', {},
        h('tr', {}, h('th', {}, 'Kind'), h('td', {}, n.kind)),
        n.kind === 'file' ? h('tr', {}, h('th', {}, 'Size'), h('td', {}, fmtBytes(n.size))) : null,
        n.modified ? h('tr', {}, h('th', {}, 'Modified'), h('td', {}, new Date(n.modified * 1000).toLocaleString())) : null,
        S.graph.child_counts[n.id] != null ? h('tr', {}, h('th', {}, 'Items'), h('td', {}, S.graph.child_counts[n.id])) : null)),
      h('div', { class: 'row mt12' },
        h('button', { onclick: () => openNode(n) }, n.kind === 'file' ? 'Inspect' : 'Focus'),
        h('button', { class: 'ghost', onclick: () => navigator.clipboard && navigator.clipboard.writeText(n.rel_path) }, 'Copy path')));
  }
  function paintTree() {
    treeBox.textContent = '';
    if (!L) return;
    const build = (n) => {
      const li = h('li', {}, h('button', { class: 'n', 'aria-current': n.id === S.selected ? 'true' : 'false', onclick: () => select(n), ondblclick: () => openNode(n) },
        (n.kind === 'directory' || n.kind === 'workspace' ? '▸ ' : '· ') + n.name));
      if (n.kids.length) li.append(h('ul', {}, n.kids.map(build)));
      return li;
    };
    treeBox.append(h('ul', {}, build(L.root)));
  }

  // --- interaction ---
  let drag = null;
  canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false }; canvas.classList.add('drag'); });
  canvas.addEventListener('pointermove', e => { if (!drag) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true; view.tx = drag.tx + dx; view.ty = drag.ty + dy; draw(); });
  canvas.addEventListener('pointerup', e => {
    canvas.classList.remove('drag');
    const moved = drag && drag.moved; drag = null;
    if (!moved) { const r = canvas.getBoundingClientRect(); select(pick(e.clientX - r.left, e.clientY - r.top)); }
  });
  canvas.addEventListener('dblclick', e => { const r = canvas.getBoundingClientRect(); openNode(pick(e.clientX - r.left, e.clientY - r.top)); });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    const f = Math.exp(-e.deltaY * 0.0015), k = Math.min(6, Math.max(0.05, view.k * f));
    view.tx = px - (px - view.tx) * (k / view.k); view.ty = py - (py - view.ty) * (k / view.k); view.k = k; draw();
  }, { passive: false });
  canvas.addEventListener('keydown', e => {
    const cur = S.selected && L.byId.get(S.selected);
    const go = (n) => { if (n) { e.preventDefault(); select(n); } };
    const sibs = cur && cur.parentNode ? cur.parentNode.kids : [];
    const i = cur ? sibs.indexOf(cur) : -1;
    switch (e.key) {
      case 'ArrowDown': go(cur ? sibs[i + 1] || cur : L.root); break;
      case 'ArrowUp': go(cur ? sibs[i - 1] || cur : L.root); break;
      case 'ArrowLeft': go(cur && cur.parentNode); break;
      case 'ArrowRight': go(cur && cur.kids[0]); break;
      case 'Enter': e.preventDefault(); openNode(cur); break;
      case 'Backspace': e.preventDefault(); focusOn(S.focus.includes('/') ? S.focus.slice(0, S.focus.lastIndexOf('/')) : ''); break;
      case 'f': case 'F': fit(); break;
      case '+': case '=': view.k = Math.min(6, view.k * 1.2); draw(); break;
      case '-': view.k = Math.max(.05, view.k / 1.2); draw(); break;
    }
  });
  depthSel.addEventListener('change', () => { S.depth = +depthSel.value; view.fitted = false; load(); });
  layoutSel.addEventListener('change', () => { S.layout = layoutSel.value; view.fitted = false; load(); });
  hiddenCb.addEventListener('change', () => { S.hidden = hiddenCb.checked; view.fitted = false; load(); });

  let st;
  search.addEventListener('input', () => {
    clearTimeout(st);
    st = setTimeout(async () => {
      const q = search.value.trim();
      if (!q) { hitsBox.hidden = true; return; }
      try {
        const { hits } = await api('/api/search?' + qs({ q }));
        hitsBox.textContent = '';
        for (const hit of hits.slice(0, 40)) {
          hitsBox.append(h('button', { onclick: () => { hitsBox.hidden = true; search.value = ''; const dir = hit.kind === 'directory' ? hit.rel : hit.rel.slice(0, Math.max(0, hit.rel.lastIndexOf('/'))); S.focus = dir; S.selected = hit.id; view.fitted = false; load(); } }, (hit.kind === 'directory' ? '● ' : '■ ') + hit.rel));
        }
        if (!hits.length) hitsBox.append(h('div', { class: 'muted pad' }, 'No matches in the map. Excluded paths are not searchable — see Exclusions.'));
        const r = search.getBoundingClientRect(), sr = stage.getBoundingClientRect();
        hitsBox.style.left = Math.max(8, r.left - sr.left) + 'px'; hitsBox.style.top = '8px';
        hitsBox.hidden = false;
      } catch (_) { /* status pill shows connectivity problems */ }
    }, 120);
  });
  const key = (e) => { if (e.key === '/' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); search.focus(); } if (e.key === 'Escape') hitsBox.hidden = true; };
  document.addEventListener('keydown', key);
  const ro = new ResizeObserver(resize); ro.observe(stage);
  let reload; S.onGeneration = () => { clearTimeout(reload); reload = setTimeout(load, 150); };
  S.teardown = () => { ro.disconnect(); document.removeEventListener('keydown', key); S.onGeneration = S.redraw = null; };
  load();
}

// ---------- Inspector ----------
function renderInspector(main, q) {
  const treeBox = h('div', { class: 'tree card scroll72' });
  const detail = h('div', { class: 'card' });
  main.append(h('h1', {}, 'Inspector'), h('div', { class: 'split' }, treeBox, detail));
  let current = q.get('path') || '';

  async function expand(li, rel) {
    if (li.dataset.open) { li.querySelector('ul')?.remove(); delete li.dataset.open; return; }
    const { children } = await api('/api/tree?' + qs({ path: rel }));
    const ul = h('ul');
    for (const c of children) ul.append(nodeItem(c));
    li.append(ul); li.dataset.open = '1';
  }
  function nodeItem(c) {
    const isDir = c.kind === 'directory';
    const li = h('li');
    li.append(h('button', { class: 'n', 'aria-current': c.rel === current ? 'true' : 'false', onclick: () => { show(c.rel); if (isDir && c.children) expand(li, c.rel); } }, (isDir ? '▸ ' : '· ') + c.name));
    return li;
  }
  async function show(rel) {
    current = rel; detail.textContent = '';
    try {
      const { node, children, decision } = await api('/api/node?' + qs({ path: rel }));
      detail.append(h('h2', {}, node.name || '(root)'), h('p', { class: 'mono' }, '/' + node.rel_path),
        h('p', {}, h('span', { class: 'tag' }, node.kind), ' ', node.kind === 'file' ? fmtBytes(node.size) : `${children} items`),
        h('p', { class: 'muted' }, `Why it's in the map: ${decision.layer} — ${decision.detail}`));
      if (node.kind === 'file') {
        const msg = h('span', { class: 'muted' });
        detail.append(h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: async () => { try { await api('/api/open', { method: 'POST', body: JSON.stringify({ path: rel }) }); msg.textContent = 'Sent to your editor.'; } catch (e) { msg.textContent = e.message; } } }, 'Open in editor'), msg));
        const box = h('div', { class: 'preview' });
        detail.append(h('h2', { class: 'mt14' }, 'Preview'), box);
        try {
          const f = await api('/api/file?' + qs({ path: rel }));
          if (f.binary) box.textContent = `Binary file, ${fmtBytes(f.size)}.`;
          else { box.append(h('pre', {}, f.text)); if (f.truncated) box.append(h('p', { class: 'muted' }, `Showing the first part of ${fmtBytes(f.size)}.`)); }
        } catch (e) { box.append(h('span', { class: 'err' }, e.message)); }
      }
    } catch (e) { detail.append(h('p', { class: 'err' }, e.message)); }
  }
  (async () => {
    const { children } = await api('/api/tree?path=');
    const ul = h('ul'); for (const c of children) ul.append(nodeItem(c));
    treeBox.append(ul);
    if (current) show(current); else detail.append(h('p', { class: 'muted' }, 'Pick a file or folder on the left.'));
  })().catch(e => treeBox.append(h('p', { class: 'err' }, e.message)));
}

// ---------- Diagnostics ----------
function renderDiagnostics(main) {
  const body = h('div');
  main.append(h('h1', {}, 'Diagnostics'), h('p', { class: 'muted' }, 'The map never claims to be current when the watcher is unhealthy or a scan is incomplete.'), body);
  const draw = async () => {
    try {
      const [d, st] = await Promise.all([api('/api/diagnostics'), api('/api/status')]);
      const f = FRESH[st.freshness] || FRESH.error;
      body.textContent = '';
      body.append(
        h('div', { class: 'grid' },
          h('div', { class: 'card' }, h('div', { class: 'muted' }, 'State'), h('div', { class: 'n' }, `${f.glyph} ${f.text}`)),
          h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Watched folders'), h('div', { class: 'n' }, st.watched_dirs)),
          h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Last reconcile'), h('div', { class: 'n' }, fmtTime(st.last_reconcile_ms))),
          h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Cache'), h('div', { class: 'n' }, st.restored_from_cache ? 'restored' : 'fresh'))),
        d.watcher_error ? h('p', { class: 'err' }, d.watcher_error) : null,
        h('div', { class: 'row' }, h('button', { onclick: () => { api('/api/rescan', { method: 'POST' }); announce('Rescan started'); } }, 'Full rescan')),
        h('h2', { class: 'mt18' }, 'Events'),
        d.diagnostics.length ? h('table', {}, h('tbody', {}, d.diagnostics.map(x => h('tr', {}, h('td', {}, fmtTime(x.at_ms)), h('td', {}, h('span', { class: 'tag' }, x.level)), h('td', {}, x.message))))) : h('p', { class: 'muted' }, 'Nothing to report.'));
    } catch (e) { body.textContent = e.message; }
  };
  draw(); S.onGeneration = draw; S.onStatus = null;
  const t = setInterval(draw, 4000);
  S.teardown = () => { clearInterval(t); S.onGeneration = null; };
}

// ---------- Exclusions ----------
function renderExclusions(main) {
  const out = h('div'), result = h('div', { class: 'card mt12' });
  const input = h('input', { placeholder: 'path/to/check', 'aria-label': 'Path to explain', class: 'w320' });
  const run = async () => {
    result.textContent = '';
    try {
      const { decision } = await api('/api/explain?' + qs({ path: input.value.replace(/^\/+/, '') }));
      result.append(h('p', {}, h('strong', {}, decision.included ? '✓ In the map' : '✕ Excluded'), ' — rule layer ', h('span', { class: 'tag' }, decision.layer)), h('p', { class: 'mono' }, decision.detail));
    } catch (e) { result.append(h('p', { class: 'err' }, e.message)); }
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
  main.append(h('h1', {}, 'Exclusions'), h('p', { class: 'muted' }, 'Explain why any path is in or out of the map. Order: pins → safety → .mapignore → built-in defaults → .gitignore → your patterns.'),
    h('div', { class: 'row' }, input, h('button', { onclick: run }, 'Explain')), result, out);
  api('/api/exclusions').then(x => {
    out.append(h('h2', { class: 'mt20' }, 'Defaults'),
      h('p', {}, 'Never indexed: ', x.hard.map(s => h('code', { class: 'tag' }, s + '/'))),
      h('p', {}, 'Excluded by default (re-include with ', h('code', {}, '!name/'), ' in .mapignore): ', x.soft.map(s => [h('code', { class: 'tag' }, s + '/'), ' '])),
      h('p', { class: 'muted' }, `.mapignore: ${x.mapignore ? 'found' : 'none'} · .gitignore: ${x.gitignore ? 'respected' : 'none'} · ${x.excluded_seen.toLocaleString()} paths skipped in the last scan · defaults revision ${x.builtin_rev}`));
  }).catch(e => out.append(h('p', { class: 'err' }, e.message)));
}

// ---------- Reports ----------
function renderReports(main) {
  const box = h('div', { class: 'card' });
  main.append(h('h1', {}, 'Reports'), h('p', { class: 'muted' }, 'Exports are explicit and previewed. Nothing here writes into your project; whether the file ever reaches Git is your decision.'), box);
  api('/api/export/preview').then(p => {
    const f = p.files[0];
    box.append(h('p', {}, h('code', {}, f.name), ` — ${f.nodes.toLocaleString()} nodes, ${fmtBytes(f.bytes)}`), h('p', { class: 'muted' }, p.note),
      h('button', { onclick: async () => {
        const r = await fetch('/api/export', { headers: { 'X-Wonder-Token': token } });
        const url = URL.createObjectURL(await r.blob());
        const a = h('a', { href: url, download: f.name }); document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      } }, 'Download JSON snapshot'));
  }).catch(e => box.append(h('p', { class: 'err' }, e.message)));
}

// ---------- boot ----------
buildNav();
addEventListener('hashchange', route);
if (!token) {
  $('#view').append(h('div', { class: 'card' }, h('h1', {}, 'Open Wonder Dev from the link it prints'), h('p', {}, 'Run '), h('code', {}, 'wonder /path/to/project'), h('p', {}, ' and open the URL shown in the terminal. The link carries a one-time access token that keeps other local users out.')));
} else {
  poll().then(() => { route(); warmUp(); });
  setInterval(poll, 2000);
}
