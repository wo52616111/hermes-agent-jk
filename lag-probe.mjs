// How wide is the live-delivery window the reviewer is worried about?
// For every layout-shift entry delivered through the LIVE callback (not the buffered
// replay), measure callbackTime - entry.startTime. That gap is the only interval in
// which a soft navigation can retag a shift with the wrong route.
import http from 'node:http';
import WebSocket from 'ws';

const PORT = 9333;
const WANT = process.argv[2];
const get = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(JSON.parse(b)));
  }).on('error', rej);
});

const targets = await get('/json/list');
const page = targets.find((t) => t.type === 'page' && t.id === WANT);
if (!page) { console.log('target not found'); process.exit(1); }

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

await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
await new Promise((r) => setTimeout(r, 2000));

const ARM = `(() => {
  window.__lag = { live: [], replay: 0 };
  const o = new PerformanceObserver((list) => {
    const now = performance.now();
    for (const e of list.getEntries()) {
      window.__lag.live.push({ start: Math.round(e.startTime), at: Math.round(now), gap: Math.round(now - e.startTime), v: Number(e.value.toFixed(4)) });
    }
  });
  o.observe({ type: 'layout-shift', buffered: true });
  window.__lag.replay = o.takeRecords().length;
  return 'armed, replay drained: ' + window.__lag.replay;
})()`;

// Force shifts the same way a real banner would: insert, then remove.
const SHIFT = `(() => {
  const host = document.querySelector('[class*="pkgtemplate_container"]') || document.body;
  const mk = (h, tag) => { const d = document.createElement('div'); d.style.height = h + 'px'; d.setAttribute('data-probe', tag); return d; };
  const a = mk(120, 'a'), b = mk(60, 'b');
  host.insertBefore(a, host.firstChild);
  setTimeout(() => host.insertBefore(b, host.firstChild), 400);
  setTimeout(() => a.remove(), 800);
  return 'scheduled';
})()`;

for (const sid of sessions) {
  const probe = await send('Runtime.evaluate', { expression: 'location.href.includes("aftership") ? 1 : 0', returnByValue: true }, sid);
  if (probe?.result?.result?.value !== 1) continue;

  console.log((await send('Runtime.evaluate', { expression: ARM, returnByValue: true }, sid)).result.result.value);
  await send('Runtime.evaluate', { expression: SHIFT, returnByValue: true }, sid);
  await new Promise((r) => setTimeout(r, 3000));

  const out = await send('Runtime.evaluate', {
    expression: 'JSON.stringify(window.__lag, null, 1)', returnByValue: true,
  }, sid);
  console.log(out.result.result.value);
  break;
}
ws.close();
