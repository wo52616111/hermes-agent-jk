// AC16: re-confirm the collision on a real logged-in /tracking.
// Runs BOTH describe implementations over the same live DOM: the shipped one
// (no index) and the new one (with index), and counts distinct identities.
import http from 'node:http';
import WebSocket from 'ws';

const PORT = 9333;
const get = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(JSON.parse(b)));
  }).on('error', rej);
});

const WANT = process.argv[2];   // explicit targetId — never fan out across "all matching"
const targets = await get('/json/list');
const page = targets.find((t) => t.type === 'page' && t.id === WANT);
if (!page) { console.log('target not found:', WANT); process.exit(1); }
console.log('page:', page.url.slice(0, 90));

const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
await new Promise((r) => ws.on('open', r));
let id = 0;
const pending = new Map();
const sessions = new Set();
ws.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Target.attachedToTarget') sessions.add(m.params.sessionId);
});
const send = (method, params = {}, sessionId) => new Promise((res) => {
  const n = ++id;
  pending.set(n, res);
  ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
});

// The app lives in a cross-origin OOPIF, which needs its own CDP session.
await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
await new Promise((r) => setTimeout(r, 2000));

// The probe: both implementations, applied to every ShadowBevel on the page.
const EXPR = String.raw`(() => {
  const MAX_DESCRIPTION = 120, MAX_CLASSES = 3, MAX_ANCESTORS = 2;
  const SAFE = ['data-banner-id', 'data-pixel-tag', 'data-testid'];
  const read = (el, n) => { try { return el.getAttribute(n); } catch { return null; } };

  // --- shipped: blind slice, no index ---
  const oldDescribe = (el) => {
    if (!el || typeof el.tagName !== 'string') return undefined;
    let out = el.tagName.toLowerCase();
    if (typeof el.className === 'string' && el.className.trim())
      out += '.' + el.className.trim().split(/\s+/).slice(0, MAX_CLASSES).join('.');
    for (const n of SAFE) { const v = read(el, n); if (v) out += '[' + n + '=' + v + ']'; }
    return out.slice(0, MAX_DESCRIPTION);
  };

  // --- new: sibling index + unit-aligned truncation ---
  const siblingIndex = (el) => {
    try {
      const sibs = el.parentElement && el.parentElement.children;
      if (!sibs) return undefined;
      const i = Array.prototype.indexOf.call(sibs, el);
      return i < 0 ? undefined : i;
    } catch { return undefined; }
  };
  const newDescribe = (el) => {
    if (!el || typeof el.tagName !== 'string') return undefined;
    const tag = el.tagName.toLowerCase();
    const classes = (typeof el.className === 'string' && el.className.trim())
      ? el.className.trim().split(/\s+/).slice(0, MAX_CLASSES) : [];
    const attrs = [];
    for (const n of SAFE) { const v = read(el, n); if (v) attrs.push('[' + n + '=' + v + ']'); }
    const idx = siblingIndex(el);
    const suffix = idx === undefined ? '' : '#' + idx;
    const build = () => tag + (classes.length ? '.' + classes.join('.') : '') + attrs.join('');
    while (build().length + suffix.length > MAX_DESCRIPTION && classes.length) classes.pop();
    while (build().length + suffix.length > MAX_DESCRIPTION && attrs.length) attrs.pop();
    const out = build() + suffix;
    return out.length > MAX_DESCRIPTION ? build().slice(0, MAX_DESCRIPTION) : out;
  };

  const ancestry = (el, describe) => {
    const levels = [];
    let cur = el.parentElement;
    while (cur && levels.length < MAX_ANCESTORS) {
      const d = describe(cur); if (!d) break;
      levels.push(d); cur = cur.parentElement;
    }
    if (!levels.length) return undefined;
    while (levels.length > 1 && levels.join(' > ').length > MAX_DESCRIPTION) levels.pop();
    return levels.join(' > ');
  };

  const cards = Array.from(document.querySelectorAll('div.Polaris-ShadowBevel'));
  const identity = (el, d) => (d(el) || '') + ' || ' + (ancestry(el, d) || '');
  const oldIds = cards.map((c) => identity(c, oldDescribe));
  const newIds = cards.map((c) => identity(c, newDescribe));

  const dupes = {};
  oldIds.forEach((s, i) => { (dupes[s] = dupes[s] || []).push((cards[i].innerText || '').trim().slice(0, 42)); });

  return JSON.stringify({
    url: location.href.slice(0, 80),
    visibility: document.visibilityState,
    cards: cards.length,
    oldDistinct: new Set(oldIds).size,
    newDistinct: new Set(newIds).size,
    collisions: Object.entries(dupes).filter(([, v]) => v.length > 1)
      .map(([k, v]) => ({ identity: k.slice(0, 100), members: v })),
    sampleNew: newIds.slice(0, 6),
  }, null, 1);
})()`;

for (const sid of sessions) {
  const r = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true, awaitPromise: false }, sid);
  const v = r?.result?.result?.value;
  if (!v) continue;
  const parsed = JSON.parse(v);
  if (parsed.cards > 0) { console.log(v); break; }
}
ws.close();
