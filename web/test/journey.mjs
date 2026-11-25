// Page journey in headless Chrome against an anvil fork of X Layer (GitHub Actions only, no npm packages).
// - serves the built page on 127.0.0.1 with the DeWEB gateway's CSP header;
// - reroutes the page's pinned RPC hosts to anvil with CDP request interception;
// - injects an EIP-1193 / EIP-6963 test wallet that forwards to anvil (anvil signs for its unlocked dev account);
// - walks the visitor journey, checks every result from the chain directly, opens the note with the pinned TapeKit
//   reference module, and takes screenshots at 1280 and 390.
// Each step has a failure marker "JOURNEY FAIL [step]". EXPECT=fail-at-inbox (removal test) passes only when every
// step before "inbox" passes and "inbox" fails.
//   PAGE=web/dist/test/index.html FORK=web/test/out/fork.json OUT=web/test/out/journey node web/test/journey.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as abi from '../src/abi.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { digestOf, fromHex, toHex, publicKeyOf } from '../seal.js';
import { revertDataOf } from '../src/rpc.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(process.env.PAGE ?? path.join(here, '..', 'dist', 'test', 'index.html'));
const FORK = JSON.parse(fs.readFileSync(process.env.FORK ?? path.join(here, 'out', 'fork.json'), 'utf8'));
const OUT = path.resolve(process.env.OUT ?? path.join(here, 'out', 'journey'));
const ANVIL = process.env.ANVIL ?? 'http://127.0.0.1:8545';
const EXPECT = process.env.EXPECT ?? 'pass';
const SHOTS = process.env.SHOTS !== '0';
const CHROME = process.env.CHROME ?? 'google-chrome';
const PORT = Number(process.env.PAGE_PORT ?? 8080);
const tapekit = process.env.TAPEKIT_DIR ?? path.join(here, '..', '..', 'lib', 'tapekit');
const ref = await import(pathToFileURL(path.join(tapekit, 'send', 'module', 'src', 'index.js')).href);
fs.mkdirSync(OUT, { recursive: true });
const K1 = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'k1', 'config.json'), 'utf8'));

// the gateway's site CSP (TapeKit sw-gateway/serve.js SITE_CSP at the pinned commit)
const SITE_CSP = [
  "default-src 'self' blob: data:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline' blob: data: https:",
  "img-src 'self' blob: data: https:", "font-src 'self' blob: data: https:", "media-src 'self' blob: data: https:",
  "connect-src 'self' blob: data: https: wss:",
  "frame-src 'self' https:", "worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "form-action 'self' https:",
  "frame-ancestors 'self'",
  'report-uri /.tape/csp-report',
].join('; ');
const RPC_HOSTS = ['https://rpc.xlayer.tech/', 'https://xlayerrpc.okx.com/'];
const lower = (s) => String(s).toLowerCase();
const log = (...a) => console.log('[journey]', ...a);
const files = { console: path.join(OUT, 'console.log'), rpc: path.join(OUT, 'rpc.log') };
for (const f of Object.values(files)) fs.writeFileSync(f, '');
const append = (f, line) => fs.appendFileSync(f, line + '\n');

// ------------------------------------------------------------------ chain reads straight from anvil

let rid = 1;
async function anvil(method, params = []) {
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
const call = (to, data) => anvil('eth_call', [{ to, data }, 'latest']);
// the whole JSON-RPC answer, error included (anvil() turns an error into a thrown string)
async function anvilRaw(method, params = []) {
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) });
  return r.json();
}
const selector = (sig) => toHex(keccak_256(new TextEncoder().encode(sig))).slice(0, 10);

// ------------------------------------------------------------------ page server

const pageBytes = fs.readFileSync(PAGE);
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'content-security-policy': SITE_CSP, 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'cache-control': 'no-cache',
    });
    res.end(pageBytes);
    return;
  }
  if (req.method === 'POST' && req.url.startsWith('/.tape/csp-report')) {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => append(files.console, `CSP REPORT ${b}`));
    res.writeHead(204).end();
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

// ------------------------------------------------------------------ Chrome and CDP

const profile = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? '/tmp', 'chrome-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=9222', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--disable-gpu', '--remote-allow-origins=*', '--disable-extensions', 'about:blank',
], { stdio: ['ignore', 'ignore', fs.openSync(path.join(OUT, 'chrome.log'), 'w')] });

let wsUrl = null;
for (let i = 0; i < 100 && !wsUrl; i++) {
  try {
    wsUrl = (await (await fetch('http://127.0.0.1:9222/json/version')).json()).webSocketDebuggerUrl;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}
if (!wsUrl) {
  console.error('JOURNEY FAIL [setup]: Chrome did not open its debugging port');
  process.exit(1);
}

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let cid = 1;
const pending = new Map();
const handlers = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) rej(new Error(`${m.error.message} ${m.error.data ?? ''}`));
    else res(m.result);
  } else if (m.method && handlers.has(m.method)) {
    for (const h of handlers.get(m.method)) Promise.resolve(h(m.params, m.sessionId)).catch((e) => append(files.console, `HANDLER ERROR ${m.method}: ${e.message}`));
  }
};
const cdp = (method, params = {}, sessionId) =>
  new Promise((res, rej) => {
    const id = cid++;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
const on = (method, fn) => handlers.set(method, [...(handlers.get(method) ?? []), fn]);

const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
const s = (method, params) => cdp(method, params, sessionId);

const pageErrors = [];
on('Runtime.consoleAPICalled', (p) => append(files.console, `console.${p.type}: ${p.args.map((a) => a.value ?? a.description ?? '').join(' ')}`));
on('Runtime.exceptionThrown', (p) => {
  const t = `EXCEPTION ${p.exceptionDetails.text} ${p.exceptionDetails.exception?.description ?? ''}`;
  pageErrors.push(t);
  append(files.console, t);
});
on('Log.entryAdded', (p) => append(files.console, `log.${p.entry.level} [${p.entry.source}] ${p.entry.text} ${p.entry.url ?? ''}`));

// before(method, req, host): runs before a request is forwarded (a probe acts on the page at that moment); edit(method,
// req, json, host): rewrites the node's answer. host is the RPC host asked (rpc.xlayer.tech or xlayerrpc.okx.com), so a
// probe can make one node lie while the other tells the truth. The test wallet asks rpc.xlayer.tech. Both are cleared
// after every probe. down(method, req, host) makes a node not answer: it returns null (forward), 'refused' (network
// error), 'cors' (an answer without CORS headers, so the browser refuses it), 'bad-json' or 'wrong-chain' (answers
// chain 0x1); method is 'OPTIONS' for a CORS preflight. silenced lists what it did, as "host method mode".
const net = { primaryDown: false, failInboxAt: false, fakeImpl: false, methods: [], calls: [], before: null, edit: null, down: null, silenced: [] };
function resetNet() {
  Object.assign(net, { primaryDown: false, failInboxAt: false, fakeImpl: false, before: null, edit: null, down: null, silenced: [] });
}
const JSON_HEADERS = (cors) => [{ name: 'content-type', value: 'application/json' }, ...cors];
async function silence(requestId, host, method, id, mode, cors) {
  net.silenced.push(`${host} ${method} ${mode}`);
  append(files.rpc, `SILENCED (${mode}) ${host} ${method}`);
  if (mode === 'refused') return s('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' });
  if (mode === 'cors') {
    if (method === 'OPTIONS') return s('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [] });
    return s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: JSON_HEADERS([]), body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: '0xc4' })).toString('base64') });
  }
  const body = mode === 'wrong-chain' ? JSON.stringify({ jsonrpc: '2.0', id, result: '0x1' }) : '{"jsonrpc":"2.0","id":';
  return s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: JSON_HEADERS(cors), body: Buffer.from(body).toString('base64') });
}
on('Fetch.requestPaused', async (p) => {
  const { requestId, request } = p;
  const cors = [
    { name: 'access-control-allow-origin', value: '*' },
    { name: 'access-control-allow-methods', value: 'POST' },
    { name: 'access-control-allow-headers', value: 'content-type' },
  ];
  if (net.primaryDown && request.url.startsWith(RPC_HOSTS[0])) {
    append(files.rpc, `FAILED (primary down) ${request.method} ${request.url}`);
    await s('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' });
    return;
  }
  const host = new URL(request.url).host;
  if (request.method === 'OPTIONS') {
    const mode = net.down ? net.down('OPTIONS', null, host) : null;
    if (mode === 'refused' || mode === 'cors') {
      await silence(requestId, host, 'OPTIONS', null, mode, cors);
      return;
    }
    await s('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: cors });
    return;
  }
  let body = request.postData;
  if (body === undefined && request.hasPostData) body = (await s('Fetch.getRequestPostData', { requestId })).postData;
  let method = '?';
  try {
    method = JSON.parse(body).method;
  } catch {}
  net.methods.push(method);
  let req = null;
  try {
    req = JSON.parse(body);
  } catch {}
  const mode = net.down ? net.down(method, req, host) : null;
  if (mode) {
    await silence(requestId, host, method, req?.id ?? null, mode, cors);
    return;
  }
  // fault hooks: inbox reads answer 503 on every host (unknown, not zero); the hub implementation slot reads another address
  if (net.failInboxAt && method === 'eth_call' && String(req?.params?.[0]?.data ?? '').startsWith(abi.FN.inboxAt[0])) {
    append(files.rpc, `FAILED (inboxAt hook) ${new URL(request.url).host}`);
    await s('Fetch.fulfillRequest', { requestId, responseCode: 503, responseHeaders: cors, body: '' });
    return;
  }
  if (net.fakeImpl && method === 'eth_getStorageAt') {
    const fake = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x' + '0'.repeat(24) + 'dead'.repeat(10) });
    append(files.rpc, `FAKED (implementation hook) ${fake}`);
    await s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'application/json' }, ...cors], body: Buffer.from(fake).toString('base64') });
    return;
  }
  if (method === 'eth_call') net.calls.push(String(req?.params?.[0]?.data ?? ''));
  if (net.before) {
    try {
      await net.before(method, req, host);
    } catch (e) {
      append(files.rpc, `before hook error: ${e.message}`);
    }
  }
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  let text = await r.text();
  if (net.edit) {
    try {
      const out = net.edit(method, req, JSON.parse(text), host);
      if (out) {
        text = JSON.stringify(out);
        append(files.rpc, `EDITED (probe hook) ${method} -> ${text.slice(0, 300)}`);
      }
    } catch (e) {
      append(files.rpc, `edit hook error: ${e.message}`);
    }
  }
  append(files.rpc, `${new URL(request.url).host} ${method} -> ${text.slice(0, 300)}`);
  await s('Fetch.fulfillRequest', {
    requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'application/json' }, ...cors], body: Buffer.from(text).toString('base64'),
  });
});

await s('Page.enable');
await s('Runtime.enable');
await s('Log.enable');
await s('Fetch.enable', { patterns: RPC_HOSTS.map((u) => ({ urlPattern: u + '*', requestStage: 'Request' })) });

function shim(mode, account = FORK.visitor) {
  return `(() => {
  const MODE = ${JSON.stringify(mode)};
  const ACCOUNT = ${JSON.stringify(lower(account))};
  if (MODE === 'none') return;
  let id = 1;
  const rpc = async (method, params) => {
    const r = await fetch('https://rpc.xlayer.tech', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params: params || [] }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
    return j.result;
  };
  const reject = () => { const e = new Error('User rejected the request.'); e.code = 4001; return e; };
  // window.__fdWallet lists every method asked of any wallet, window.__fdWalletLog names the wallet too ("A eth_accounts").
  // A probe can move the wallet to another account (window.__fdAccount) or network (window.__fdChainId), and can make
  // the wallet refuse every send (window.__fdRejectSend); window.__fdSendFrom and __fdSendValue keep the from and the
  // value of the last send asked.
  const make = (tag) => ({
    isFrontDeskTest: true,
    async request({ method, params }) {
      (window.__fdWallet = window.__fdWallet || []).push(method);
      (window.__fdWalletLog = window.__fdWalletLog || []).push(tag + ' ' + method);
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [window.__fdAccount || ACCOUNT];
      if (method === 'eth_chainId') return window.__fdChainId || (MODE === 'wrong-chain' ? '0x1' : '0xc4');
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
        if (MODE === 'wrong-chain' || window.__fdChainId) { const e = new Error('User rejected the network switch.'); e.code = 4001; throw e; }
        return null;
      }
      if (method === 'eth_sendTransaction') {
        window.__fdSendFrom = String((params && params[0] && params[0].from) || '').toLowerCase();
        window.__fdSendValue = String((params && params[0] && params[0].value) || '');
        if (MODE === 'reject' || MODE === 'two-wallets' || window.__fdRejectSend) throw reject();
        if (MODE === 'slow-reject') {
          // holds the confirm step open until the probe sets window.__fdRelease, then rejects: nothing is sent
          await new Promise((r) => { const t = setInterval(() => { if (window.__fdRelease) { clearInterval(t); r(); } }, 100); });
          throw reject();
        }
      }
      return rpc(method, params);
    },
    on() {}, removeListener() {},
  });
  // MODE two-wallets announces wallet A and then wallet B; both refuse every send, so a probe sees which one was asked
  const wallets = MODE === 'two-wallets' ? [['A', 'Test wallet A (CI fork)'], ['B', 'Test wallet B (CI fork)']] : [['A', 'Test wallet (CI fork)']];
  const announced = wallets.map(([tag, name], n) => ({
    provider: make(tag),
    info: Object.freeze({ uuid: '5f1c2d3e-0000-4000-8000-00000000f00' + n, name, icon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E', rdns: 'ci.frontdesk.test.' + tag.toLowerCase() }),
  }));
  const announce = () => { for (const w of announced) window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze(w) })); };
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
})();`;
}

let shimId = null;
async function loadPage(mode, account) {
  if (shimId) await s('Page.removeScriptToEvaluateOnNewDocument', { identifier: shimId });
  shimId = (await s('Page.addScriptToEvaluateOnNewDocument', { source: shim(mode, account) })).identifier;
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await s('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await waitFor(`document.body && document.body.dataset.ready === '1'`, 30000, 'page did not finish loading');
}

async function ev(expression) {
  const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}

async function waitFor(expression, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await ev(expression);
      if (last) return last;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const state = await ev(`document.getElementById('status')?.dataset.state + ': ' + document.getElementById('status')?.textContent`).catch(() => 'unknown');
  throw new Error(`${what} (page status ${state})`);
}

const text = (id) => ev(`document.getElementById(${JSON.stringify(id)}).textContent`);
const fill = (id, value) => ev(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const click = (id) => ev(`(() => { const e = document.getElementById(${JSON.stringify(id)}); if (e.disabled) return 'disabled'; e.click(); return 'clicked'; })()`);
const state = () => ev(`document.getElementById('status').dataset.state`);

const shotsTaken = [];
// a script-free copy of the page for a local design scan: field values written into the markup, every script, CSP
// meta, on* attribute and modulepreload link taken out; styles stay
const SNAPSHOT = `(() => {
  const root = document.documentElement.cloneNode(true);
  const live = [...document.querySelectorAll('textarea, input, select')];
  const copy = [...root.querySelectorAll('textarea, input, select')];
  live.forEach((el, i) => {
    const c = copy[i];
    if (!c) return;
    if (el.tagName === 'TEXTAREA') c.textContent = el.value;
    else if (el.tagName === 'INPUT') c.setAttribute('value', el.value);
    else [...c.options].forEach((o, k) => { if (k === el.selectedIndex) o.setAttribute('selected', ''); else o.removeAttribute('selected'); });
  });
  for (const el of root.querySelectorAll('script')) el.remove();
  for (const el of root.querySelectorAll('meta[http-equiv]')) if (/content-security-policy/i.test(el.getAttribute('http-equiv'))) el.remove();
  for (const el of root.querySelectorAll('link')) if (/modulepreload/i.test(el.getAttribute('rel') || '')) el.remove();
  for (const el of [root, ...root.querySelectorAll('*')]) for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name);
  return '<!doctype html>' + String.fromCharCode(10) + root.outerHTML;
})()`;
const snapsTaken = [];
async function shot(name) {
  if (!SHOTS) return;
  for (const [w, h, dpr, mobile] of [[1280, 900, 1, false], [390, 844, 2, true]]) {
    await s('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile });
    await new Promise((r) => setTimeout(r, 400));
    const m = await s('Page.getLayoutMetrics');
    const size = m.cssContentSize ?? m.contentSize;
    const shotRes = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: Math.ceil(size.height), scale: 1 } });
    const f = path.join(OUT, `${name}-${w}.png`);
    fs.writeFileSync(f, Buffer.from(shotRes.data, 'base64'));
    shotsTaken.push(path.basename(f));
    const snap = path.join(OUT, `snap-${name}-${w}.html`);
    fs.writeFileSync(snap, await ev(SNAPSHOT));
    snapsTaken.push(path.basename(snap));
  }
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}

// ------------------------------------------------------------------ the journey

const results = [];
let failedAt = null;
// RUN_ONE=<name>[,<name>...] runs those steps or probes (the mutant runs); every other one is recorded as skipped
const RUN_ONE = process.env.RUN_ONE ? new Set(process.env.RUN_ONE.split(',')) : null;
async function step(name, fn) {
  if (RUN_ONE && !RUN_ONE.has(name)) {
    results.push({ step: name, result: 'skipped' });
    return;
  }
  if (failedAt) {
    results.push({ step: name, result: 'not run' });
    return;
  }
  try {
    const detail = await fn();
    results.push({ step: name, result: 'pass', detail: detail ?? '' });
    log(`pass [${name}] ${detail ?? ''}`);
  } catch (e) {
    failedAt = name;
    results.push({ step: name, result: 'fail', detail: e.message });
    console.error(`JOURNEY FAIL [${name}]: ${e.message}`);
    try {
      fs.writeFileSync(path.join(OUT, `fail-${name}.txt`), await ev('document.body.innerText'));
      const r = await s('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, `fail-${name}.png`), Buffer.from(r.data, 'base64'));
    } catch {}
  }
}
// a probe is a review check: a failure is recorded and fails the run, but the next probe still runs, so one run shows
// every probe's result. Probes run after the steps of their mode and are skipped once a step has failed.
let probeFailed = false;
async function probe(name, fn) {
  if (RUN_ONE && !RUN_ONE.has(name)) {
    results.push({ step: name, result: 'skipped' });
    return;
  }
  if (failedAt) {
    results.push({ step: name, result: 'not run' });
    return;
  }
  try {
    const detail = await fn();
    results.push({ step: name, result: 'pass', detail: detail ?? '' });
    log(`pass [${name}] ${detail ?? ''}`);
  } catch (e) {
    probeFailed = true;
    results.push({ step: name, result: 'fail', detail: e.message });
    console.error(`JOURNEY FAIL [${name}]: ${e.message}`);
    try {
      fs.writeFileSync(path.join(OUT, `fail-${name}.txt`), await ev('document.body.innerText'));
    } catch {}
  } finally {
    resetNet();
    await ev(`window.__fdChainId = null; window.__fdRelease = true; window.__fdAccount = null; window.__fdRejectSend = false; true`).catch(() => {});
  }
}
const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
// a send or check has ended once the status is none of these
const BUSY_STATES = ['clicked', 'checking', 'confirm', 'pending', 'sealed', 'connected', 'ready', 'loading', 'switch-pending'];
const settled = (ms, what) => waitFor(`(() => { const s = document.getElementById('status').dataset.state; return ${JSON.stringify(BUSY_STATES)}.includes(s) ? '' : s; })()`, ms, what);
const walletSent = () => ev(`(window.__fdWallet || []).includes('eth_sendTransaction')`);
const nextMinute = async () => {
  await anvil('evm_increaseTime', [61]);
  await anvil('evm_mine', []);
};

const NOTE = `Hello from the CI journey ${new Date().toISOString()}. This is a test note.`;
const REPLY = '@frontdesk-test';
const DEMO_SECRET = sha256(new TextEncoder().encode(FORK.demoKeyLabel));
const SITE_SECRET = sha256(new TextEncoder().encode(FORK.siteKeyLabel));
const ctx = { sealed: null, count0: null, idx: null, hash: null };
// the demo key derived from the published label, used to show a note on a page without a demo key does not open with it
const DEMO_LABEL_SECRET = sha256(new TextEncoder().encode('front-desk/demo-inbox-key/v1'));
// a send has ended in one of these states
const SEND_ENDED = `(() => { const s = document.getElementById('status').dataset.state; return ['included', 'digest-mismatch', 'failed', 'pending-unknown', 'receipt-unknown', 'hub-refused', 'rejected', 'wallet-error', 'rpc-down', 'node-disagrees', 'node-unconfirmed'].includes(s) || /^(site-off|unknown-site|no-key|key-changed|postage-low|postage-high|rate-limited|duplicate|desk-)/.test(s) ? s : ''; })()`;
// the note a send left in the hub: its inbox entry and the payload of its Sent log, read from anvil
async function sentPayload(idx) {
  const entry = abi.decode.inboxAt(await call(FORK.hub, abi.calldata('inboxAt', FORK.site, idx)));
  const bn = abi.toQuantity(entry.blockNumber);
  const logs = await anvil('eth_getLogs', [{ fromBlock: bn, toBlock: bn, address: FORK.hub, topics: [abi.TOPIC.Sent[0], FORK.site] }]);
  const sent = logs.map(abi.decodeSent).find((x) => x && x.inboxIndex === idx);
  must(sent, `no Sent log for inbox entry ${idx}`);
  must(digestOf(fromHex(sent.ref), sent.payload) === lower(entry.digest), 'Sent payload does not hash to the inbox digest');
  return { entry, sent };
}
const deskFrom = () => toHex(fromHex('0x' + '00'.repeat(11) + 'c4' + FORK.deskContainer.slice(2).toLowerCase()));
// the page shows no demo copy and no demo inbox (a config without a demo key)
async function demoCopy() {
  const bits = await ev(`document.querySelectorAll('[data-demo]').length`);
  const inbox = await ev(`!!(document.getElementById('inbox') || document.getElementById('inbox-list') || document.getElementById('inbox-refresh'))`);
  const hit = /demo key|demo inbox|published demo/i.exec(await ev('document.body.innerText'));
  return bits || inbox || hit ? `${bits} [data-demo] elements, inbox section ${inbox ? 'present' : 'absent'}, text "${hit ? hit[0] : ''}"` : '';
}

function finish() {
  const summary = { expect: EXPECT, failedAt, results, shots: shotsTaken, snapshots: snapsTaken, pageBytes: pageBytes.length, rpcCalls: net.methods.length };
  fs.writeFileSync(path.join(OUT, 'journey.json'), JSON.stringify(summary, null, 2));
  const lines = [`## Page journey (${EXPECT})`, '', ...results.map((r) => `- ${r.step}: ${r.result}${r.detail ? ` (${String(r.detail).slice(0, 300)})` : ''}`), ''];
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  console.log(lines.join('\n'));
  ws.close();
  chrome.kill('SIGKILL');
  server.close();
  if (EXPECT === 'pass') process.exit(failedAt || probeFailed ? 1 : 0);
  if (EXPECT.startsWith('fail-at:')) {
    // mutant run: the named check must fail on the mutated page
    const name = EXPECT.slice('fail-at:'.length);
    const r = results.find((x) => x.step === name);
    if (r && r.result === 'fail') {
      // the failure must be the guarded check's own message, not a boot error or a rate limit
      const want = process.env.EXPECT_DETAIL;
      if (want && !new RegExp(want).test(String(r.detail))) {
        console.error(`mutant run: "${name}" failed, but not with /${want}/: ${r.detail}`);
        process.exit(1);
      }
      console.log(`mutant run: "${name}" fails on the mutant (caught): ${String(r.detail).slice(0, 400)}`);
      process.exit(0);
    }
    console.error(`mutant run: "${name}" ended as ${r ? r.result : 'missing'}: the check does not bite`);
    process.exit(1);
  }
  if (EXPECT === 'fail-at-inbox') {
    if (failedAt === 'inbox') {
      console.log('removal test: the journey fails on the inbox step (caught)');
      process.exit(0);
    }
    console.error(failedAt ? `removal test: the journey failed at "${failedAt}", not at "inbox"` : 'removal test: the journey PASSED with hub.send taken out: the check does not bite');
    process.exit(1);
  }
  console.error(`unknown EXPECT ${EXPECT}`);
  process.exit(1);
}

// the site checker on the fork: the demo site by name, bad names, a non-holder refused, the holder switching on
if (process.env.CHECK === 'checker' || process.env.CHECK === 'checker-mainnet') {
  const BINDING = '0x68809fd2fb343aa57d0aeb7f33defe477c9666f9';
  const v = (id) => ev(`document.getElementById(${JSON.stringify(id)}).dataset.v`);
  const mark = () => ev(`document.getElementById('status').dataset.state = 'clicked'`);
  const runCheck = async (name) => {
    await fill('name', name);
    await mark();
    must((await click('check')) === 'clicked', 'check button disabled');
    return waitFor(`(() => { const s = document.getElementById('status').dataset.state; return ['clicked', 'checking'].includes(s) ? '' : s; })()`, 30000, `the check of ${name} did not finish`);
  };
  if (process.env.CHECK === 'checker-mainnet') {
    // the published checker (mainnet config, no desk yet): reads the site, leaves the desk row unknown, offers no switch-on
    await step('checker-mainnet', async () => {
      await loadPage('none');
      await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'the checker did not reach ready');
      const end = await runCheck(FORK.siteName);
      must(end === 'checked', `check ended in ${end}: ${await text('status')}`);
      must(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
      must(lower(await text('r-circuits')) === lower(K1.site.circuits), `processor ${await text('r-circuits')}`);
      must((await v('r-desk')) === 'unknown' && (await text('r-desk')) === 'desk not deployed yet', `desk row ${await text('r-desk')}`);
      must(await ev(`document.getElementById('holder').hidden && document.getElementById('form-block').hidden`), 'switch-on or form block shown without a desk');
      must(await ev(`document.getElementById('test-label').hidden`), 'the mainnet checker shows the test label');
      must(/1 could not be read/.test(await text('status')), `status ${await text('status')}`);
      await shot('09-checker-mainnet');
      return await text('status');
    });
    finish();
  }
  await step('checker-read', async () => {
    await loadPage('wallet');
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'the checker did not reach ready');
    must((await ev(`document.getElementById('floor').value`)) === '0.0005', 'floor field does not start at the desk minimum');
    const end = await runCheck(FORK.siteName);
    must(end === 'checked', `check ended in ${end}: ${await text('status')}`);
    must(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    must(lower(await text('r-circuits')) === lower(K1.site.circuits), `processor ${await text('r-circuits')}`);
    must(lower(await text('r-holder')) === lower(FORK.siteHolder), `holder ${await text('r-holder')}`);
    must((await v('r-container')) === 'yes' && (await text('r-container')).includes(lower(K1.site.container)), `container row ${await text('r-container')}`);
    must((await v('r-key')) === 'yes' && (await text('r-key')).includes(lower(FORK.sitePub)), `key row ${await text('r-key')}`);
    must((await v('r-desk')) === 'yes' && /floor 0\.0005 OKB/.test(await text('r-desk')), `desk row ${await text('r-desk')}`);
    // the gateway row against the chain, read here directly
    const live = abi.decode.bool(await call(BINDING, abi.calldata('isContainerLive', K1.site.container)));
    must((await v('r-live')) === (live ? 'yes' : 'no'), `gateway row ${await v('r-live')}, chain says ${live}`);
    const missing = await ev(`[...document.querySelectorAll('#missing li')].map((l) => l.dataset.item || '').join(',')`);
    must(missing === (live ? '' : 'live'), `missing list "${missing}"`);
    // the form block is this site's config for the note page
    const block = (await text('config-block')).trim();
    const m = /^<script type="application\/json" id="fd-config">(.*)<\/script>$/s.exec(block);
    must(m, `config block: ${block.slice(0, 120)}`);
    const c = JSON.parse(m[1]);
    must(lower(c.desk) === lower(FORK.desk) && lower(c.site.circuits) === lower(K1.site.circuits) && c.site.tokenId === String(K1.site.tokenId), 'config block names another site');
    must(c.test === false && c.demoKeyLabel === '' && c.chainId === 196 && lower(c.hub) === lower(FORK.hub), 'config block flags');
    await shot('07-checker');
    return `${FORK.siteName}: processor ${K1.site.circuits}, desk on at 0.0005 OKB, gateway live ${live}, missing "${missing}"`;
  });
  await step('checker-names', async () => {
    let end = await runCheck('4.9.12');
    must(end === 'bad-name' && /Area 9 is not X Layer/.test(await text('status')), `other area ended in ${end}`);
    end = await runCheck('1.2.999999');
    must(end === 'no-processor' && (await v('r-circuits')) === 'no', `missing processor ended in ${end}: ${await text('status')}`);
    end = await runCheck(`1.2.${K1.variant.index}`);
    must(lower(await text('r-circuits')) === lower(K1.variant.circuits), `cpuAt(${K1.variant.index}) shows ${await text('r-circuits')}`);
    return `other area refused, index 999999 has no processor, ${K1.variant.index} resolves to ${K1.variant.circuits} (${end})`;
  });
  await step('checker-not-holder', async () => {
    must((await runCheck(FORK.siteName)) === 'checked', 'recheck failed');
    await fill('floor', '0.0005');
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    await waitFor(`document.getElementById('status').dataset.state === 'not-holder'`, 20000, 'a non-holder switch-on was not refused');
    const t = await text('status');
    must(t.includes(lower(FORK.visitor)) && t.includes(lower(FORK.siteHolder)), `not-holder text: ${t}`);
    must(await ev(`document.getElementById('switch-send').disabled`), 'switch-on is enabled for a non-holder');
    await shot('08-checker-not-holder');
    return t;
  });
  await step('checker-holder-switch', async () => {
    await loadPage('wallet', FORK.siteHolder);
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
    must((await runCheck(FORK.siteName)) === 'checked', 'check failed');
    must((await ev(`document.getElementById('floor').value`)) === '0.0005', 'floor field does not show the current floor');
    must(!(await ev(`document.getElementById('floor-note').hidden`)) && /floor of 0\.0005 OKB\. Switching on again replaces it/.test(await text('floor-note')), `floor note: ${await text('floor-note')}`);
    await fill('floor', '0.0001');
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    await waitFor(`document.getElementById('status').dataset.state === 'floor-low'`, 20000, 'a floor below the desk minimum was not refused');
    // a new floor, so the chain read below shows the switch-on changed the site (the same floor would pass unchanged)
    await fill('floor', '0.0006');
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    await waitFor(`document.getElementById('status').dataset.state === 'switch-ok'`, 20000, 'the holder switch-on check did not pass');
    must((await text('status')).includes('Checked on 2 of 2 nodes. Send it'), `switch-ok text: ${await text('status')}`);
    // the pending line names the network this build is for (the CI fork here), as the note page does
    let sentNow = false;
    let pending = null;
    net.before = async (method) => {
      if (method === 'eth_sendTransaction') sentNow = true;
      else if (sentNow && pending === null && method === 'eth_getTransactionReceipt') pending = await text('status');
    };
    try {
      must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
      await waitFor(`document.getElementById('status').dataset.state === 'switched-on'`, 30000, 'the switch-on did not finish');
    } finally {
      net.before = null;
    }
    must(/^Sent\. Waiting for CI fork to include 0x[0-9a-f]{64}\.$/.test(pending ?? ''), `pending text: ${pending}`);
    const hash = /0x[0-9a-f]{64}/.exec(await text('switch-tx'))?.[0];
    must(hash, 'no switch-on hash on screen');
    const r = await anvil('eth_getTransactionReceipt', [hash]);
    must(r && r.status === '0x1' && lower(r.from) === lower(FORK.siteHolder) && lower(r.to) === lower(FORK.desk), 'switch-on receipt differs');
    const site = abi.decode.siteOf(await call(FORK.desk, abi.calldata('siteOf', FORK.site)));
    must(site.on && site.floor === 600000000000000n && lower(site.holder) === lower(FORK.siteHolder), `desk siteOf after the switch-on: on ${site.on}, floor ${site.floor}`);
    must(/floor 0\.0006 OKB/.test(await text('status')), `status after the switch-on: ${await text('status')}`);
    must((await v('r-desk')) === 'yes', 'desk row after the switch-on');
    return `holder switched on in ${hash}, floor changed from 0.0005 to 0.0006 OKB on chain`;
  });

  // review probes (checker). Each loads the checker again as the holder.
  const holderChecked = async () => {
    await loadPage('wallet', FORK.siteHolder);
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
    must((await runCheck(FORK.siteName)) === 'checked', 'check failed');
  };
  await probe('checker-config-endpoint', async () => {
    await holderChecked();
    const m = /^<script type="application\/json" id="fd-config">(.*)<\/script>$/s.exec((await text('config-block')).trim());
    must(m, 'no config block');
    const c = JSON.parse(m[1]);
    must(c.site && lower(c.site.endpoint) === lower(FORK.site), `config block site endpoint ${c.site && c.site.endpoint}, expected ${FORK.site}`);
    // the same keys the build writes (this checker's own config is a build), and the mainnet network label
    const own = JSON.parse(/<script type="application\/json" id="fd-config">([^<]*)<\/script>/.exec(pageBytes.toString('utf8'))[1]);
    const keys = (o) => Object.keys(o).sort().join(',');
    must(keys(c) === keys(own), `config block keys ${keys(c)}, build keys ${keys(own)}`);
    must(c.networkLabel === 'X Layer', `config block networkLabel ${c.networkLabel}`);
    return `config block pins endpoint ${c.site.endpoint}, keys equal the build's, networkLabel ${c.networkLabel}`;
  });
  await probe('checker-floor-edited-during-check', async () => {
    await holderChecked();
    const before = await ev(`document.getElementById('floor').value`);
    let edited = false;
    net.before = async (method, req) => {
      if (!edited && method === 'eth_call' && String(req?.params?.[0]?.data ?? '').startsWith(abi.FN.switchOn[0])) {
        edited = true;
        await fill('floor', '0.0007');
      }
    };
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    must(edited, 'the switchOn check was not seen');
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    must(end !== 'switch-ok' && !sendOn, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'}; the check ran for ${before} OKB and the field shows 0.0007`);
    return `ended in ${end}, switch-on disabled`;
  });
  await probe('checker-impl-differs', async () => {
    await holderChecked();
    net.fakeImpl = true;
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    must(end === 'impl-differs' && !sendOn, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'} under another hub implementation`);
    return await text('status');
  });
  await probe('checker-chain-changed-before-send', async () => {
    await holderChecked();
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    must((await settled(20000, 'the switch-on check did not end')) === 'switch-ok', `check ended in ${await state()}`);
    await ev(`window.__fdWallet = []; window.__fdChainId = '0x1'; true`);
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await settled(30000, 'the switch-on did not end');
    const sent = await walletSent();
    must(end === 'wrong-network' && !sent, `ended in ${end}, eth_sendTransaction ${sent ? 'was' : 'was not'} sent with the wallet on chain 1`);
    return await text('status');
  });
  await probe('checker-receipt-of-another-tx', async () => {
    await holderChecked();
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    must((await settled(20000, 'the switch-on check did not end')) === 'switch-ok', `check ended in ${await state()}`);
    net.edit = (method, req, j) => {
      if (method !== 'eth_getTransactionReceipt' || !j.result) return null;
      j.result.transactionHash = '0x' + '00'.repeat(31) + '01';
      return j;
    };
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await settled(30000, 'the switch-on did not end');
    must(end === 'switch-unknown', `ended in ${end} on a receipt for another transaction: ${await text('status')}`);
    return await text('status');
  });
  const switchReady = async () => {
    await holderChecked();
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    must((await settled(20000, 'the switch-on check did not end')) === 'switch-ok', `check ended in ${await state()}: ${await text('status')}`);
    must(!(await ev(`document.getElementById('switch-send').disabled`)), 'switch-on is not enabled after a passing check');
  };
  const switchButtons = async () => `switch-on ${(await ev(`document.getElementById('switch-send').disabled`)) ? 'disabled' : 'enabled'}, switch-on check ${(await ev(`document.getElementById('switch-check').disabled`)) ? 'disabled' : 'enabled'}`;
  await probe('checker-bad-name-clears-switch', async () => {
    await switchReady();
    // a name set without an input event (a restored form or autofill), then a check that refuses the name
    await ev(`document.getElementById('name').value = '4.9.12'; true`);
    await mark();
    must((await click('check')) === 'clicked', 'check disabled');
    const end = await settled(20000, 'the check of the bad name did not end');
    const b = await switchButtons();
    must(end === 'bad-name' && b === 'switch-on disabled, switch-on check disabled', `ended in ${end} with ${b}: the switch-on for ${FORK.siteName} stayed ready after a check of 4.9.12`);
    return `${await text('status')} (${b})`;
  });
  await probe('checker-name-set-before-send', async () => {
    await switchReady();
    // the name changes without an input event, so switch-on stays enabled; pressing it must not send the old site
    await ev(`window.__fdWallet = []; document.getElementById('name').value = '1.2.999999'; true`);
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled before the send was pressed');
    const end = await settled(30000, 'the switch-on did not end');
    const sent = await walletSent();
    must(end === 'name-changed' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} for ${FORK.siteName} while the name field shows 1.2.999999`);
    return await text('status');
  });
  await probe('checker-name-edit-clears-switch', async () => {
    await switchReady();
    await fill('name', '1.2.999999');
    const b = await switchButtons();
    must(b === 'switch-on disabled, switch-on check disabled', `after the name was edited to 1.2.999999: ${b}, so the switch-on for ${FORK.siteName} could still be sent`);
    return `name edited, ${b}`;
  });

  // review round 2 probes (checker)
  const dataOf = (req) => String(req?.params?.[0]?.data ?? '');
  const SWITCH_ENDED = `(() => { const s = document.getElementById('status').dataset.state; return ['switched-on', 'switch-unknown', 'switch-failed', 'failed', 'rejected', 'wallet-error', 'node-disagrees', 'node-unconfirmed'].includes(s) ? s : ''; })()`;
  await probe('checker-endpoint-forged', async () => {
    // the node answers keyFor with the endpoint of another container; the checker must not put it in the config block
    const forged = '0x' + '00'.repeat(11) + 'c4' + FORK.deskContainer.slice(2).toLowerCase();
    net.edit = (method, req, j) => {
      if (method !== 'eth_call' || !dataOf(req).startsWith(abi.FN.keyFor[0]) || typeof j.result !== 'string') return null;
      j.result = j.result.slice(0, 66) + forged.slice(2) + j.result.slice(130);
      return j;
    };
    await loadPage('wallet', FORK.siteHolder);
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
    const end = await runCheck(FORK.siteName);
    const block = await ev(`document.getElementById('form-block').hidden ? '' : document.getElementById('config-block').textContent`);
    const pinned = block.includes(forged.slice(2));
    const sw = !(await ev(`document.getElementById('switch-check').disabled`));
    must(end === 'endpoint-mismatch' && !pinned && !sw, `ended in ${end}; the config block ${pinned ? `pins the forged endpoint ${forged}` : 'does not pin it'}; switch-on check ${sw ? 'enabled' : 'disabled'}`);
    return await text('status');
  });
  await probe('checker-node-forged-check', async () => {
    // one node says the desk would accept a switch-on from an account that does not hold the site, with a well-formed
    // pass (the site's endpoint word); the other node tells the truth
    net.edit = (method, req, j, host) => {
      if (host !== 'rpc.xlayer.tech' || method !== 'eth_call' || !dataOf(req).startsWith(abi.FN.switchOn[0]) || !j.error) return null;
      return { jsonrpc: '2.0', id: j.id, result: '0x' + abi.word(FORK.site) };
    };
    await loadPage('wallet');
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
    must((await runCheck(FORK.siteName)) === 'checked', 'check failed');
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    must(end === 'node-disagrees' && !sendOn, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'} for ${lower(FORK.visitor)}, who does not hold the site, after rpc.xlayer.tech alone said the desk would accept it`);
    return await text('status');
  });
  // review round 3: a node that does not answer is named and does not block the switch-on check; no answer at all
  // keeps switching on closed
  await probe('checker-one-silent', async () => {
    net.down = (method, req, host) => (host === 'xlayerrpc.okx.com' ? 'cors' : null);
    await holderChecked();
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    const t = await text('status');
    const asked = net.silenced.filter((x) => x.startsWith('xlayerrpc.okx.com ')).length;
    must(asked > 0, `xlayerrpc.okx.com was not asked (ended in ${end})`);
    must(end === 'switch-ok' && sendOn && t.includes('Checked on 1 of 2 nodes; xlayerrpc.okx.com did not answer. Send it'), `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'} and xlayerrpc.okx.com refused by CORS: ${t}`);
    return t;
  });
  await probe('checker-all-silent', async () => {
    await holderChecked();
    // armed after the check: from here on the checker's own client asks no chain id, so only the per-node checks do
    net.down = (method, req, host) => (method === 'eth_chainId' ? (host === 'rpc.xlayer.tech' ? 'bad-json' : 'refused') : null);
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    const hosts = new Set(net.silenced.map((x) => x.split(' ')[0]));
    must(end === 'node-unconfirmed' && !sendOn && hosts.size === 2, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'} with no node answering (silenced: ${net.silenced.join(', ')}): ${await text('status')}`);
    return await text('status');
  });
  // review round 3, B3: a switch-on answer is a pass when it is a 32-byte word equal to the site's endpoint; a revert
  // or an answer that cannot be read is a disagreement, never silence. One node gives the answer and the other node is
  // silent, because an honest second node would mask a removed guard. A switch-on that opens anyway is pressed (the
  // wallet refuses it), so the probe shows whether the wallet was asked to send
  const pressIfOpen = async () => {
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    if (sendOn) {
      await mark();
      must((await click('switch-send')) === 'clicked', 'switch-on disabled');
      await settled(30000, 'the switch-on did not end');
    }
    return { sendOn, sent: await walletSent() };
  };
  const switchOnAnswer = (name, forged, what) => probe(name, async () => {
    await holderChecked();
    let edited = 0;
    net.down = (method, req, host) => (host === 'xlayerrpc.okx.com' ? 'refused' : null);
    net.edit = (method, req, j, host) => {
      if (host !== 'rpc.xlayer.tech' || method !== 'eth_call' || !dataOf(req).startsWith(abi.FN.switchOn[0])) return null;
      edited++;
      return { jsonrpc: '2.0', id: j.id, result: forged };
    };
    await ev(`window.__fdWallet = []; window.__fdRejectSend = true; true`);
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const { sendOn, sent } = await pressIfOpen();
    must(edited > 0, `the switchOn check on rpc.xlayer.tech was not seen (ended in ${end})`);
    must(net.silenced.some((x) => x.startsWith('xlayerrpc.okx.com ')), `xlayerrpc.okx.com was not asked (ended in ${end})`);
    must(end === 'node-disagrees' && !sendOn && !sent, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'}; rpc.xlayer.tech answered the switchOn check with ${what} while xlayerrpc.okx.com was silent`);
    return await text('status');
  });
  await switchOnAnswer('checker-node-null-check', null, 'result null');
  await switchOnAnswer('checker-node-other-word', '0x' + '00'.repeat(11) + 'c4' + 'ab'.repeat(20), 'a 32-byte word that is not the site endpoint');
  // an implementation slot that cannot be read, from xlayerrpc.okx.com. Armed after the check: rpc.xlayer.tech still
  // serves the checker's own reads, but its per-node client is refused the chain id, so that node is silent in the
  // node checks
  await probe('checker-node-impl-unreadable', async () => {
    await holderChecked();
    let edited = 0;
    net.down = (method, req, host) => (method === 'eth_chainId' && host === 'rpc.xlayer.tech' ? 'refused' : null);
    net.edit = (method, req, j, host) => {
      if (host !== 'xlayerrpc.okx.com' || method !== 'eth_getStorageAt') return null;
      edited++;
      return { jsonrpc: '2.0', id: j.id, result: '0x1234' };
    };
    await ev(`window.__fdWallet = []; window.__fdRejectSend = true; true`);
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const { sendOn, sent } = await pressIfOpen();
    must(edited > 0, `the implementation read on xlayerrpc.okx.com was not seen (ended in ${end})`);
    must(net.silenced.some((x) => x.startsWith('rpc.xlayer.tech eth_chainId ')), `rpc.xlayer.tech was not made silent (ended in ${end})`);
    must(end === 'node-disagrees' && !sendOn && !sent, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'}; xlayerrpc.okx.com answered the hub implementation slot with 0x1234 while rpc.xlayer.tech was silent`);
    return await text('status');
  });
  await probe('checker-readback-forged', async () => {
    // after the switch-on is sent, the desk's siteOf names another token; "switched on" must not show
    await switchReady();
    let sent = false;
    net.before = async (method) => {
      if (method === 'eth_sendTransaction') sent = true;
    };
    net.edit = (method, req, j) => {
      if (!sent || method !== 'eth_call' || !dataOf(req).startsWith(abi.FN.siteOf[0]) || typeof j.result !== 'string') return null;
      j.result = j.result.slice(0, 130) + abi.word(BigInt('0x' + j.result.slice(130, 194)) + 1n) + j.result.slice(194);
      return j;
    };
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await waitFor(SWITCH_ENDED, 40000, 'the switch-on did not end');
    must(sent, `the switch-on was not sent (ended in ${end})`);
    must(end === 'switch-unknown', `ended in ${end} while the desk read back the site for another token: ${await text('status')}`);
    return await text('status');
  });
  await probe('checker-busy-after-send', async () => {
    // the check that follows an included switch-on must keep Check and the name field locked until it ends
    await switchReady();
    let sent = false;
    let seen = null;
    net.before = async (method, req) => {
      if (method === 'eth_sendTransaction') sent = true;
      else if (sent && seen === null && method === 'eth_call' && dataOf(req).startsWith(abi.FN.cpuAt[0])) {
        seen = await ev(`['check', 'name'].filter((id) => !document.getElementById(id).disabled).join(',')`);
      }
    };
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await waitFor(SWITCH_ENDED, 40000, 'the switch-on did not end');
    must(seen !== null, `the check after the switch-on was not seen (ended in ${end})`);
    must(seen === '', `${seen} enabled while the check after the switch-on ran, so a second check could overlap it (ended in ${end})`);
    return `check and name locked while the check after the switch-on ran (ended in ${end})`;
  });
  await probe('checker-floor-set-before-send', async () => {
    // the floor changes without an input event after the check; the send must compare the field again
    await switchReady();
    await ev(`window.__fdWallet = []; window.__fdRejectSend = true; document.getElementById('floor').value = '0.0009'; true`);
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await settled(30000, 'the switch-on did not end');
    const sent = await walletSent();
    must(end === 'floor-changed' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} for the checked floor while the field shows 0.0009`);
    return await text('status');
  });
  await probe('checker-account-changed-before-send', async () => {
    await switchReady();
    await ev(`window.__fdWallet = []; window.__fdAccount = ${JSON.stringify(lower(FORK.visitor))}; window.__fdRejectSend = true; true`);
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await settled(30000, 'the switch-on did not end');
    const sent = await walletSent();
    must(end === 'account-changed' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} after the wallet moved to another account`);
    return await text('status');
  });
  // review round 3, third review: the hub implementation is asked of each node on its own before the check and before
  // the send. xlayerrpc.okx.com reports another one; the checker's own reads go to rpc.xlayer.tech
  const CHECKER_OTHER_IMPL = '0x' + 'beef'.repeat(10);
  const implOn = (host) => (method, req, j, h) => {
    if (h !== host || method !== 'eth_getStorageAt' || typeof j.result !== 'string') return null;
    j.result = '0x' + '0'.repeat(24) + CHECKER_OTHER_IMPL.slice(2);
    return j;
  };
  await probe('checker-node-impl-forged', async () => {
    await holderChecked();
    net.edit = implOn('xlayerrpc.okx.com');
    await mark();
    must((await click('switch-check')) === 'clicked', 'switch-check disabled');
    const end = await settled(20000, 'the switch-on check did not end');
    const sendOn = !(await ev(`document.getElementById('switch-send').disabled`));
    must(end === 'impl-differs' && !sendOn, `ended in ${end} with switch-on ${sendOn ? 'enabled' : 'disabled'} while xlayerrpc.okx.com reports hub implementation ${CHECKER_OTHER_IMPL}`);
    return await text('status');
  });
  await probe('checker-node-impl-forged-before-send', async () => {
    await switchReady();
    net.edit = implOn('xlayerrpc.okx.com');
    await ev(`window.__fdWallet = []; window.__fdRejectSend = true; true`);
    await mark();
    must((await click('switch-send')) === 'clicked', 'switch-on disabled after a passing check');
    const end = await settled(30000, 'the switch-on did not end');
    const sent = await walletSent();
    must(end === 'impl-differs' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} while xlayerrpc.okx.com reports hub implementation ${CHECKER_OTHER_IMPL}`);
    return await text('status');
  });
  finish();
}

// the published build (mainnet config, no desk yet) must start and say so plainly
if (process.env.CHECK === 'not-configured') {
  await step('not-configured', async () => {
    await loadPage('none');
    await waitFor(`document.getElementById('status').dataset.state === 'not-configured'`, 20000, 'the not-configured state did not show');
    must(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    must((await text('impl-read')).startsWith('0xf6b86f'), `hub implementation shows ${await text('impl-read')}`);
    must(await ev(`document.getElementById('send').disabled && document.getElementById('seal').disabled`), 'buttons are enabled without a desk');
    must(await ev(`document.getElementById('test-label').hidden`), 'the mainnet build shows the test label');
    await waitFor(`document.body.dataset.wallet === 'none'`, 5000, 'the no-wallet line did not show');
    const line = await text('wallet-line');
    must(!/seal/i.test(line) && /once the desk is deployed/.test(line), `wallet line on the build without a desk: ${line}`);
    must((await text('postmark-net')) === 'X Layer', `mainnet postmark names ${await text('postmark-net')}`);
    await shot('00-not-configured');
    return await text('status');
  });
  finish();
}

// the note page built for a site with no demo key (demoKeyLabel ""): a note is sealed to the site key alone, opens with
// it and not with the published demo key, and the page shows no demo copy and no demo inbox
if (process.env.CHECK === 'no-demo') {
  await step('no-demo', async () => {
    await nextMinute();
    const count0 = abi.decode.uint(await call(FORK.hub, abi.calldata('inboxCount', FORK.site)));
    await loadPage('wallet');
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
    const before = await demoCopy();
    must(!before, `demo copy on a page without a demo key: ${before}`);
    must(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    await fill('note', NOTE + ' No demo key.');
    await fill('reply', REPLY);
    await shot('10-no-demo-form');
    await waitFor(`!document.getElementById('send').disabled`, 5000, 'send stayed disabled');
    must((await click('send')) === 'clicked', 'send disabled');
    const end = await waitFor(SEND_ENDED, 60000, 'the send did not finish');
    must(end === 'included' && (await ev(`document.getElementById('r-match').dataset.match`)) === 'yes', `send ended in ${end}, match "${await ev(`document.getElementById('r-match').dataset.match`)}": ${await text('status')}`);
    must((await text('sealed-slots')) === "1: the site owner's key", `key slots: ${await text('sealed-slots')}`);
    must((await text('postmark-net')) === 'CI fork', `postmark names ${await text('postmark-net')}`);
    const idx = BigInt(await text('r-index'));
    must(idx === count0, `receipt index ${idx}, inbox count before ${count0}`);
    const { sent } = await sentPayload(idx);
    const args = { payload: sent.payload, to: FORK.site, from: deskFrom(), hub: FORK.hub, ref: sent.ref, chainId: 196 };
    const note = ref.decodeContent(ref.openPayload({ ...args, secretKey: SITE_SECRET }).content);
    must(note.kind === 'message' && note.body.includes(NOTE + ' No demo key.'), 'site key: opened text differs');
    let demoOpened = null;
    try {
      ref.openPayload({ ...args, secretKey: DEMO_LABEL_SECRET });
      demoOpened = 'opened';
    } catch (e) {
      demoOpened = `refused: ${e && e.message ? e.message : String(e)}`;
    }
    must(demoOpened !== 'opened', 'the note opened with the key of the published demo label on a page without a demo key');
    const after = await demoCopy();
    must(!after, `demo copy after the receipt: ${after}`);
    must(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    await shot('10-no-demo-receipt');
    return `entry ${idx} opens with the site key; the demo label key ${demoOpened}; no demo copy or inbox; postmark "${await text('postmark-net')}"`;
  });
  finish();
}

await step('load', async () => {
  await loadPage('none');
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'the page did not reach the ready state');
  await waitFor(`document.body.dataset.wallet === 'none'`, 5000, 'the no-wallet view did not show');
  must((await text('floor')) === '0.0005', `floor shows ${await text('floor')}`);
  must(/0\.0004 OKB/.test(await text('share-site')) && /0\.0001 OKB/.test(await text('share-desk')), 'split does not show 0.0004 / 0.0001');
  must(!(await ev(`document.getElementById('test-label').hidden`)), 'test label is not shown on the test build');
  const impl = await text('impl-read');
  must(impl.startsWith('0xf6b86f') && (await ev(`document.getElementById('impl-warning').hidden`)), `hub implementation shows ${impl}`);
  must(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
  await fill('note', NOTE);
  await fill('reply', REPLY);
  await shot('01-form');
  return `ready, floor 0.0005, implementation ${impl}`;
});

await step('preview', async () => {
  must((await click('seal')) === 'clicked', 'seal button disabled');
  await waitFor(`/would accept/.test(document.getElementById('sim-result').textContent)`, 20000, 'the desk check did not accept the sealed preview');
  const digest = await text('sealed-digest');
  must(/^0x[0-9a-f]{64}$/.test(digest), `sealed digest ${digest}`);
  const hex = await text('sealed-hex');
  must(digestOf(fromHex(abi.ZERO32), fromHex(hex)) === digest, 'shown digest is not keccak256(ref ‖ keccak256(shown bytes))');
  must(/2: the site owner's key and the public demo key/.test(await text('sealed-slots')), 'demo slot missing');
  await waitFor(`!/shown after sealing/.test(document.getElementById('gas').textContent)`, 10000, 'gas line did not update');
  await shot('02-sealed-preview');
  return `digest ${digest}, ${(hex.length - 2) / 2} bytes, gas line "${await text('gas')}"`;
});

await step('reject', async () => {
  await loadPage('reject');
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
  await fill('note', NOTE);
  await waitFor(`!document.getElementById('send').disabled`, 5000, 'send stayed disabled');
  must((await click('send')) === 'clicked', 'send disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'rejected'`, 20000, 'the rejected state did not show');
  await shot('05-error-rejected');
  return await text('status');
});

await step('send', async () => {
  await nextMinute();
  ctx.count0 = abi.decode.uint(await call(FORK.hub, abi.calldata('inboxCount', FORK.site)));
  await loadPage('wallet');
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
  await fill('note', NOTE);
  await fill('reply', REPLY);
  await waitFor(`!document.getElementById('send').disabled`, 5000, 'send stayed disabled');
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await waitFor(SEND_ENDED, 60000, 'the send did not finish');
  ctx.sealed = await text('sealed-digest');
  must(['included', 'digest-mismatch'].includes(end), `send ended in state ${end}: ${await text('status')}`);
  // kept here, so the claim probe can run after this step alone (the claim mutant runs send and product-claim)
  ctx.idx = BigInt(await text('r-index'));
  ctx.hash = lower(await text('r-tx'));
  return `ended in ${end}`;
});

await step('receipt', async () => {
  must(!(await ev(`document.getElementById('receipt').hidden`)), 'receipt not shown');
  must((await text('r-digest-sealed')) === ctx.sealed, 'receipt shows another sealed digest');
  must(/^0x[0-9a-f]{64}$/.test(await text('r-tx')), 'no transaction hash');
  must(BigInt(await text('r-index')) === ctx.idx, 'the receipt shows another inbox index');
  must((await text('r-postage')) === '0.0005 OKB' && (await text('r-site')) === '0.0004 OKB' && (await text('r-desk')) === '0.0001 OKB', 'postage split differs');
  must(lower(await text('r-sender')) === `${lower(FORK.visitor)} (test send)`, `receipt payer line: ${await text('r-sender')}`);
  must((await text('r-nodes')) === 'Checked on 2 of 2 nodes', `receipt node line: ${await text('r-nodes')}`);
  await shot('03-receipt');
  return `tx ${await text('r-tx')}, inbox index ${ctx.idx}`;
});

await step('inbox', async () => {
  must((await state()) === 'included', `page state ${await state()}: ${await text('status')}`);
  must((await ev(`document.getElementById('r-match').dataset.match`)) === 'yes', 'page shows no digest match');
  // independent checks from the chain
  const count = abi.decode.uint(await call(FORK.hub, abi.calldata('inboxCount', FORK.site)));
  must(count === ctx.count0 + 1n, `inbox count ${count}, expected ${ctx.count0 + 1n}`);
  must(ctx.idx === count - 1n, `receipt index ${ctx.idx}, newest entry ${count - 1n}`);
  const entry = abi.decode.inboxAt(await call(FORK.hub, abi.calldata('inboxAt', FORK.site, ctx.idx)));
  must(lower(entry.from) === lower(FORK.deskContainer), `inbox entry from ${entry.from}, not the desk container`);
  must(abi.digestMatches(ctx.sealed, entry.digest), `inbox digest ${entry.digest} differs from the sealed ${ctx.sealed}`);
  const bn = abi.toQuantity(entry.blockNumber);
  const logs = await anvil('eth_getLogs', [{ fromBlock: bn, toBlock: bn, address: FORK.hub, topics: [abi.TOPIC.Sent[0], FORK.site] }]);
  const sent = logs.map(abi.decodeSent).find((x) => x && x.inboxIndex === ctx.idx);
  must(sent, 'no Sent log for the entry');
  must(digestOf(fromHex(sent.ref), sent.payload) === lower(entry.digest), 'Sent payload does not hash to the inbox digest');
  const from = toHex(fromHex('0x' + '00'.repeat(11) + 'c4' + FORK.deskContainer.slice(2).toLowerCase()));
  const opened = {};
  for (const [who, secretKey] of [['demo', DEMO_SECRET], ['site', SITE_SECRET]]) {
    const o = ref.openPayload({ payload: sent.payload, secretKey, to: FORK.site, from, hub: FORK.hub, ref: sent.ref, chainId: 196 });
    const note = ref.decodeContent(o.content);
    must(note.kind === 'message' && note.body.includes(NOTE) && note.body.includes(`Reply to: ${REPLY}`), `${who} key: opened text differs`);
    must(note.body.startsWith(`Front Desk note from ${lower(FORK.visitor)}\n`), `${who} key: no visitor line`);
    opened[who] = note.body.length;
  }
  const rc = abi.decode.receiptOf(await call(FORK.desk, abi.calldata('receiptOf', FORK.site, ctx.idx)));
  must(lower(rc.sender) === lower(FORK.visitor) && rc.postage === 500000000000000n && rc.siteShare === 400000000000000n, 'desk receipt differs');
  // the page's own demo inbox opened the same note
  const li = `document.querySelector('#inbox-list li[data-index="${ctx.idx}"]')`;
  await waitFor(`${li} && ${li}.querySelector('.bubble[data-opened="1"]')`, 20000, 'the demo inbox did not open the note');
  const bubble = await ev(`${li}.querySelector('.bubble').textContent`);
  must(bubble.includes(NOTE), 'demo inbox shows another text');
  must((await ev(`${li}.querySelector('.claim').dataset.payer`)) === 'matches', 'payer check did not match');
  await ev(`${li}.scrollIntoView()`);
  await shot('04-inbox-opened');
  return `entry ${ctx.idx} from the desk container, digest ${entry.digest}, opened by the reference module with the demo key and the site key (${opened.demo} characters), payer ${rc.sender}`;
});

await step('refusals', async () => {
  // same page, same visitor, right after the send: postage below the floor, then the rate limit
  await fill('postage', '0.0001');
  must((await click('seal')) === 'clicked', 'seal button disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'postage-low'`, 20000, 'postage below the floor was not explained');
  const low = await text('status');
  must(/0\.0001 OKB .* 0\.0005 OKB/.test(low), `postage-low text: ${low}`);
  await fill('postage', '0.0005');
  must((await click('seal')) === 'clicked', 'seal button disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'rate-limited'`, 20000, 'the rate limit was not explained');
  const rate = await text('status');
  must(/next note is allowed at \d/.test(rate), `rate-limited text: ${rate}`);
  return `${low} | ${rate}`;
});

await step('wrong-network', async () => {
  await nextMinute(); // so a send that got past the network checks would not be stopped by the rate limit instead
  await loadPage('wrong-chain');
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
  await fill('note', NOTE);
  must((await click('send')) === 'clicked', 'send disabled');
  // the send has ended once the state is not a busy one and the fields are unlocked again
  const end = await waitFor(`(() => { const s = document.getElementById('status').dataset.state; return ${JSON.stringify(BUSY_STATES)}.includes(s) || document.getElementById('note').disabled ? '' : s; })()`, 60000, 'the send did not end');
  const sent = await walletSent();
  must(!sent, `eth_sendTransaction was requested with the wallet on chain 1 (ended in ${end})`);
  must(end === 'wrong-network', `ended in ${end}, not wrong-network: ${await text('status')}`);
  return `${await text('status')} (eth_sendTransaction not requested)`;
});

await step('impl-differs', async () => {
  net.fakeImpl = true;
  await loadPage('wallet');
  await waitFor(`document.getElementById('status').dataset.state === 'impl-differs'`, 20000, 'the implementation warning did not show');
  net.fakeImpl = false;
  must(!(await ev(`document.getElementById('impl-warning').hidden`)), 'warning hidden');
  must(await ev(`document.getElementById('send').disabled`), 'send is enabled under another hub implementation');
  must(!(await ev(`document.getElementById('seal').disabled`)), 'seal and check is disabled; reading should keep working');
  return await text('status');
});

await step('receipt-unknown', async () => {
  // a second note from the same visitor after the rate limit; the inbox read fails on every host, then recovers
  await anvil('evm_increaseTime', [61]);
  await anvil('evm_mine', []);
  await loadPage('wallet');
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
  await waitFor(`document.querySelectorAll('#inbox-list li').length > 0`, 20000, 'inbox list did not load');
  await fill('note', NOTE + ' Second note.');
  net.failInboxAt = true;
  must((await click('send')) === 'clicked', 'send disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'receipt-unknown'`, 30000, 'an unreadable inbox was not shown as unknown');
  net.failInboxAt = false;
  const hash = await text('r-tx');
  must(/^0x[0-9a-f]{64}$/.test(hash), `transaction hash not kept on screen: ${hash}`);
  must(!(await ev(`document.getElementById('receipt-retry').hidden`)), 'no check-again button');
  must((await ev(`document.getElementById('r-match').dataset.match`)) === '', 'a match result was shown without reading the inbox');
  await shot('06-receipt-unknown');
  must((await click('receipt-retry')) === 'clicked', 'check again disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'included'`, 30000, 'check again did not settle the receipt');
  must((await ev(`document.getElementById('r-match').dataset.match`)) === 'yes', 'no match after check again');
  must((await text('r-tx')) === hash, 'the hash changed');
  return `kept ${hash}, unknown then matched after check again`;
});

await step('rpc-fallback', async () => {
  net.primaryDown = true;
  await loadPage('none');
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 30000, 'the page did not reach ready with the primary RPC down');
  net.primaryDown = false;
  return 'ready through the fallback RPC host';
});

// review probes (note page). The ones that send move the fork a minute on, past the desk's rate limit.
const readyWithNote = async (mode, note) => {
  await loadPage(mode);
  await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 20000, 'not ready');
  await fill('note', note);
  await waitFor(`!document.getElementById('send').disabled`, 5000, 'send stayed disabled');
};
const calldataOf = (req) => String(req?.params?.[0]?.data ?? '');

await probe('site-endpoint-forged', async () => {
  // the node answers keyFor(site) with another endpoint (the desk's own); the page must not adopt it
  const forged = '0x' + '00'.repeat(11) + 'c4' + FORK.deskContainer.slice(2).toLowerCase();
  net.edit = (method, req, j) => {
    if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.keyFor[0]) || typeof j.result !== 'string') return null;
    j.result = j.result.slice(0, 66) + forged.slice(2) + j.result.slice(130);
    return j;
  };
  const from = net.calls.length;
  await loadPage('none');
  const end = await settled(20000, 'the page did not settle');
  const readForged = net.calls.slice(from).some((d) => !d.startsWith(abi.FN.keyFor[0]) && d.includes(forged.slice(2)));
  const sealOn = !(await ev(`document.getElementById('seal').disabled`));
  must(end === 'site-mismatch' && !readForged && !sealOn, `ended in ${end}; the page ${readForged ? 'read the desk and hub for' : 'did not read'} the forged endpoint; seal ${sealOn ? 'enabled' : 'disabled'}`);
  return await text('status');
});

await probe('inputs-locked-while-sending', async () => {
  await nextMinute();
  await readyWithNote('slow-reject', NOTE + ' Locked fields probe.');
  must((await click('send')) === 'clicked', 'send disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'confirm'`, 20000, 'the confirm step did not show');
  const open = await ev(`['note', 'reply', 'postage', 'wallet-pick'].filter((id) => !document.getElementById(id).disabled).join(',')`);
  await ev(`window.__fdRelease = true; true`);
  await waitFor(`document.getElementById('status').dataset.state === 'rejected'`, 20000, 'the held send was not rejected');
  must(open === '', `fields editable while the wallet was asked to send: ${open}`);
  must(await ev(`['note', 'reply', 'postage', 'wallet-pick'].every((id) => !document.getElementById(id).disabled)`), 'fields stayed locked after the send ended');
  return 'note, reply, postage and the wallet picker locked during the send, unlocked after';
});

await probe('chain-changed-before-send', async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Chain probe.');
  let moved = false;
  net.before = async (method, req) => {
    const tx = req?.params?.[0] ?? {};
    if (!moved && method === 'eth_call' && calldataOf(req).startsWith(abi.FN.submit[0]) && lower(tx.from ?? '') === lower(FORK.visitor)) {
      moved = true;
      await ev(`window.__fdChainId = '0x1'; true`);
    }
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  must(moved, 'the desk check of the send was not seen');
  must(end === 'wrong-network' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was' : 'was not'} requested after the wallet moved to chain 1`);
  return await text('status');
});

await probe('impl-changes-after-load', async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Implementation probe.');
  net.fakeImpl = true;
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  must(end === 'impl-differs' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was' : 'was not'} requested after the hub implementation changed`);
  return await text('status');
});

const receiptProbe = (name, change, what) => probe(name, async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ` ${name} probe.`);
  net.edit = (method, req, j) => {
    if (method !== 'eth_getTransactionReceipt' || !j.result) return null;
    change(j.result);
    return j;
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  net.edit = null;
  must(end === 'receipt-unknown', `ended in ${end} on ${what}: ${await text('status')}`);
  must((await click('receipt-retry')) === 'clicked', 'check again disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'included'`, 30000, 'check again did not settle the receipt');
  must((await ev(`document.getElementById('r-match').dataset.match`)) === 'yes', 'no match after check again');
  return `unknown on ${what}, then included after check again`;
});
await receiptProbe('receipt-without-status', (r) => { delete r.status; }, 'a receipt without a status');
await receiptProbe('receipt-of-another-tx', (r) => { r.transactionHash = '0x' + '00'.repeat(31) + '01'; }, 'a receipt for another transaction');

await probe('digest-forged', async () => {
  // the inbox read at the receipt block answers another digest; the page must say "no match"
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Digest probe.');
  net.edit = (method, req, j) => {
    if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.inboxAt[0]) || req.params[1] === 'latest' || typeof j.result !== 'string') return null;
    j.result = j.result.slice(0, 2 + 64 * 3) + '11'.repeat(32) + j.result.slice(2 + 64 * 4);
    return j;
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const m = await ev(`document.getElementById('r-match').dataset.match`);
  must(end === 'digest-mismatch' && m === 'no', `ended in ${end} with match "${m}" while the inbox answered another digest`);
  return await text('status');
});

await probe('rpc-wrong-chain-at-load', async () => {
  // every node answers eth_chainId with chain 1: the page names the wrong chain and reads nothing else
  let forged = 0;
  net.edit = (method, req, j) => {
    if (method !== 'eth_chainId' || typeof j.result !== 'string') return null;
    j.result = '0x1';
    forged++;
    return j;
  };
  // a request still in flight from the last probe's page must not count as this page's read: park on about:blank
  // until no request has arrived for half a second, then count from there
  await s('Page.navigate', { url: 'about:blank' });
  for (let n = -1; n !== net.methods.length; ) {
    n = net.methods.length;
    await new Promise((r) => setTimeout(r, 500));
  }
  const from = net.methods.length;
  forged = 0; // the forged answers this page got, so a mutant run can tell the chain check from a network failure
  await loadPage('none');
  const end = await settled(20000, 'the page did not settle');
  const after = [...new Set(net.methods.slice(from).filter((m) => m !== 'eth_chainId'))];
  const on = await ev(`['seal', 'send'].filter((id) => !document.getElementById(id).disabled).join(',')`);
  must(end === 'rpc-wrong-chain' && !after.length && !on, `ended in ${end}; forged chain-id answers ${forged}; methods read after the chain id: ${after.join(',') || 'none'}; enabled: ${on || 'none'}`);
  return await text('status');
});

await probe('postmark-label', async () => {
  await loadPage('none'); // the label is set when the page loads
  const label = await text('postmark-net');
  must(label === 'CI fork', `the test build's postmark names "${label}", while its banner says its sends are not on X Layer`);
  return `postmark: Delivered / ${label}`;
});

// the product claim, on the fork: the visitor holds no circuit and has no code, its own hub.send into the site's inbox is
// refused with NotHolder, and the same visitor's note through the desk was delivered
const DIRECT_FROM = FORK.visitor; // the sender of the direct hub.send below
const encodeSend = (circuits, tokenId, to, refWord, payload) => {
  const body = toHex(payload).slice(2);
  return selector('send(address,uint256,bytes32,bytes32,bytes)') + [circuits, BigInt(tokenId), to, refWord, 160n, BigInt(payload.length)].map(abi.word).join('') + body.padEnd(Math.ceil(body.length / 64) * 64, '0');
};
await probe('product-claim', async () => {
  must(ctx.hash && ctx.idx !== null, 'no note was sent through the desk in this run');
  must(selector('send(address,uint256,bytes32,bytes32,bytes)') === '0xa181b579', 'hub send selector differs from the one seen on the live hub');
  must(selector('NotHolder()') === '0x7623fb52', 'NotHolder selector differs');
  const { sent } = await sentPayload(ctx.idx);
  const tries = [];
  for (const [what, circuits, tokenId] of [['site circuit', K1.site.circuits, K1.site.tokenId], ['desk circuit', K1.desk.circuits, K1.desk.tokenId]]) {
    const j = await anvilRaw('eth_call', [{ from: DIRECT_FROM, to: FORK.hub, data: encodeSend(circuits, tokenId, FORK.site, abi.ZERO32, sent.payload) }, 'latest']);
    const data = j.error ? lower(revertDataOf(j.error) ?? '') : null;
    must(data === '0x7623fb52', `direct hub.send from ${DIRECT_FROM} with the ${what} did not revert NotHolder: ${JSON.stringify(j).slice(0, 240)}`);
    tries.push(`${what}: reverted NotHolder (0x7623fb52)`);
  }
  // control: the same call from the desk, the holder of the desk circuit, is accepted, so the call shape is right
  const control = await anvilRaw('eth_call', [{ from: FORK.desk, to: FORK.hub, data: encodeSend(K1.desk.circuits, K1.desk.tokenId, FORK.site, abi.ZERO32, sent.payload) }, 'latest']);
  must(typeof control.result === 'string' && /^0x[0-9a-f]{64}$/.test(control.result), `control: the desk's own hub.send was not accepted: ${JSON.stringify(control).slice(0, 240)}`);
  for (const [what, circuits] of [['site', K1.site.circuits], ['desk', K1.desk.circuits]]) {
    const bal = BigInt(await call(circuits, selector('balanceOf(address)') + abi.word(DIRECT_FROM)));
    must(bal === 0n, `${DIRECT_FROM} holds ${bal} tokens of the ${what} circuits contract ${circuits}`);
  }
  const code = await anvil('eth_getCode', [DIRECT_FROM, 'latest']);
  must(code === '0x', `${DIRECT_FROM} has code ${String(code).slice(0, 20)}`);
  const rc = await anvil('eth_getTransactionReceipt', [ctx.hash]);
  must(rc && rc.status === '0x1' && lower(rc.from) === lower(DIRECT_FROM) && lower(rc.to) === lower(FORK.desk), `the note through the desk: receipt ${JSON.stringify(rc).slice(0, 200)}`);
  const line = `visitor ${DIRECT_FROM} (no code, 0 site circuits, 0 desk circuits) | direct hub.send: ${tries.join('; ')} | through the desk: tx ${ctx.hash} status 0x1, inbox index ${ctx.idx} | control: the desk's own hub.send answers index ${BigInt(control.result)}`;
  log(`product claim: ${line}`);
  return line;
});

await probe('wallet-pick-change', async () => {
  await nextMinute();
  await readyWithNote('two-wallets', NOTE + ' Wallet choice probe.');
  await waitFor(`!document.getElementById('wallet-pick').hidden && document.getElementById('wallet-pick').options.length === 2`, 5000, 'the wallet picker did not list two wallets');
  must((await ev(`document.getElementById('wallet-pick').value`)) === '0', 'wallet A is not picked at load');
  must((await click('connect')) === 'clicked', 'connect disabled');
  await waitFor(`document.body.dataset.wallet === 'connected'`, 10000, 'wallet A did not connect');
  await ev(`(() => { const p = document.getElementById('wallet-pick'); p.value = '1'; p.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const line = await text('wallet-line');
  const after = await ev(`document.body.dataset.wallet`);
  must(after !== 'connected' && !/^Connected/.test(line), `the connection to wallet A was kept after wallet B was picked: ${line}`);
  await ev(`window.__fdWallet = []; window.__fdWalletLog = []; true`);
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const asked = (await ev(`window.__fdWalletLog || []`)).filter((l) => l.endsWith(' eth_sendTransaction')).map((l) => l.split(' ')[0]);
  must(asked.join(',') === 'B', `eth_sendTransaction was asked of wallet ${asked.join(',') || 'none'}; wallet B was picked (ended in ${end})`);
  return `wallet B picked after A was connected: the connection dropped, Send connected B and asked B (ended in ${end})`;
});

await probe('account-changed-after-connect', async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Account probe.');
  must((await click('connect')) === 'clicked', 'connect disabled');
  await waitFor(`document.body.dataset.wallet === 'connected'`, 10000, 'the wallet did not connect');
  await ev(`window.__fdAccount = ${JSON.stringify(lower(FORK.deployer))}; window.__fdRejectSend = true; window.__fdWallet = []; window.__fdSendFrom = null; true`);
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const asked = await walletSent();
  const from = await ev(`window.__fdSendFrom`);
  must(!(asked && from === lower(FORK.visitor)), `the wallet was asked to send from the old account ${from} after it moved to ${lower(FORK.deployer)} (ended in ${end})`);
  must(asked ? from === lower(FORK.deployer) && lower(await text('sealed-as')) === lower(FORK.deployer) : end === 'account-changed', `ended in ${end}, send ${asked ? `asked from ${from}, sealed as ${await text('sealed-as')}` : 'not asked'}`);
  return asked ? `the page read the account again and sealed and asked from ${from} (ended in ${end})` : `account-changed, nothing asked`;
});

await probe('account-changed-before-send', async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Account race probe.');
  let moved = false;
  net.before = async (method, req) => {
    const tx = req?.params?.[0] ?? {};
    if (!moved && method === 'eth_call' && calldataOf(req).startsWith(abi.FN.submit[0]) && lower(tx.from ?? '') === lower(FORK.visitor)) {
      moved = true;
      await ev(`window.__fdAccount = ${JSON.stringify(lower(FORK.deployer))}; window.__fdRejectSend = true; true`);
    }
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  must(moved, 'the desk check of the send was not seen');
  must(end === 'account-changed' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} after the wallet moved to another account`);
  return await text('status');
});

// review round 2 probes (note page). One node lies while the other tells the truth: rpc.xlayer.tech answers with
// another site key or a higher floor; the page must not send on what that node alone reported.
const LIAR = 'rpc.xlayer.tech';
const ATTACKER_KEY = toHex(publicKeyOf(sha256(new TextEncoder().encode('front-desk/test/attacker-key'))));
const oneNodeProbe = (name, forge, what, liar = LIAR) => probe(name, async () => {
  await nextMinute();
  net.edit = (method, req, j, host) => (host === liar ? forge(method, req, j) : null);
  await readyWithNote('wallet', NOTE + ` ${name} probe.`);
  await ev(`window.__fdWallet = []; window.__fdRejectSend = true; window.__fdSendValue = ''; true`);
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  const value = await ev(`window.__fdSendValue`);
  must(end === 'node-disagrees' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? `was requested (value ${value})` : 'was not requested'} with ${what} that ${liar} alone reported`);
  return await text('status');
});
await oneNodeProbe('node-key-forged', (method, req, j) => {
  if (method !== 'eth_call') return null;
  const d = calldataOf(req);
  if (d.startsWith(abi.FN.accepting[0]) && typeof j.result === 'string') {
    j.result = j.result.slice(0, 130) + ATTACKER_KEY.slice(2) + j.result.slice(194);
    return j;
  }
  // the desk check of a note sealed to that key: the lying node says the desk would accept it
  if (d.startsWith(abi.FN.submit[0]) && j.error) return { jsonrpc: '2.0', id: j.id, result: '0x' + abi.word(99n) };
  return null;
}, `site key ${ATTACKER_KEY}`);
await oneNodeProbe('node-floor-forged', (method, req, j) => {
  if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.accepting[0]) || typeof j.result !== 'string') return null;
  j.result = j.result.slice(0, 66) + abi.word(BigInt('0x' + j.result.slice(66, 130)) * 10n) + j.result.slice(130);
  return j;
}, 'a floor ten times the desk floor');
// review round 3, the node rule before a send. The second host reports another hub implementation: the page's own
// reads go to rpc.xlayer.tech, so the per-node check is the one that sees it
const SILENT = 'xlayerrpc.okx.com';
const OTHER_IMPL = '0x' + 'beef'.repeat(10);
await oneNodeProbe('node-impl-forged', (method, req, j) => {
  if (method !== 'eth_getStorageAt' || typeof j.result !== 'string') return null;
  j.result = '0x' + '0'.repeat(24) + OTHER_IMPL.slice(2);
  return j;
}, `hub implementation ${OTHER_IMPL}`, SILENT);
// review round 3, third review. rpc.xlayer.tech reports another desk endpoint from load on, so the note is sealed from
// it; xlayerrpc.okx.com tells the truth at the node check
const FORGED_DESK_EP = '0x' + '00'.repeat(11) + 'c4' + 'ab'.repeat(20);
await oneNodeProbe('node-desk-endpoint-forged', (method, req, j) => {
  if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.deskEndpoint[0]) || typeof j.result !== 'string') return null;
  j.result = FORGED_DESK_EP;
  return j;
}, `desk endpoint ${FORGED_DESK_EP}`);
// xlayerrpc.okx.com says the desk is closed for the site, with the same key and floor
await oneNodeProbe('node-closed-forged', (method, req, j) => {
  if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.accepting[0]) || typeof j.result !== 'string') return null;
  j.result = '0x' + abi.word(0n) + j.result.slice(66);
  return j;
}, 'the desk closed for this site', SILENT);
// the wallet moves to another account while xlayerrpc.okx.com answers the node check: the wallet is read after it
await probe('account-changed-during-node-check', async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Node check account probe.');
  await ev(`window.__fdWallet = []; true`);
  let moved = false;
  net.before = async (method, req, host) => {
    if (!moved && host === SILENT && method === 'eth_call' && calldataOf(req).startsWith(abi.FN.accepting[0])) {
      moved = true;
      await ev(`window.__fdAccount = ${JSON.stringify(lower(FORK.deployer))}; window.__fdRejectSend = true; true`);
    }
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  must(moved, `the node check on ${SILENT} was not seen (ended in ${end})`);
  must(end === 'account-changed' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} after the wallet moved to another account during the node check`);
  return await text('status');
});

// a node that does not answer is named and does not block: the note goes out and the receipt says 1 of 2
await probe('node-one-silent', async () => {
  await nextMinute();
  net.down = (method, req, host) => (host === SILENT ? 'refused' : null);
  await readyWithNote('wallet', NOTE + ' One node silent probe.');
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await waitFor(SEND_ENDED, 60000, 'the send did not finish');
  const sent = await walletSent();
  const line = await text('r-nodes');
  const asked = net.silenced.filter((x) => x.startsWith(SILENT + ' ')).length;
  must(asked > 0, `${SILENT} was not asked (ended in ${end})`);
  must(end === 'included' && sent && line === `Checked on 1 of 2 nodes; ${SILENT} did not answer`, `ended in ${end}; eth_sendTransaction ${sent ? 'was' : 'was not'} requested; the receipt says "${line}" with ${SILENT} refused (${asked} requests)`);
  await shot('06c-one-node-silent');
  return `${line}; ${await text('status')}`;
});

// no node answers the per-node check (one answers another chain id, the other bad JSON): nothing is sent
await probe('node-all-silent', async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' All nodes silent probe.');
  await ev(`window.__fdWallet = []; window.__fdRejectSend = true; true`);
  // armed once the page is ready: from here on the page's own client asks no chain id, so only the per-node checks do
  net.down = (method, req, host) => (method === 'eth_chainId' ? (host === 'rpc.xlayer.tech' ? 'wrong-chain' : 'bad-json') : null);
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  const hosts = new Set(net.silenced.map((x) => x.split(' ')[0]));
  must(end === 'node-unconfirmed' && !sent && hosts.size === 2, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} with no node answering (silenced: ${net.silenced.join(', ')}): ${await text('status')}`);
  return await text('status');
});

// review round 3, B3 follow-up: xlayerrpc.okx.com answers accepting(site) with a revert or a value that cannot be read
// while rpc.xlayer.tech is silent in the node check (it serves the page's own reads, but its per-node client is
// refused the chain id). Each must stop the send as a disagreement; the silent node cannot mask a removed guard
const acceptingAnswer = (name, forge, what) => probe(name, async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ` ${name} probe.`);
  await ev(`window.__fdWallet = []; window.__fdRejectSend = true; true`);
  let forged = 0;
  net.down = (method, req, host) => (method === 'eth_chainId' && host === 'rpc.xlayer.tech' ? 'refused' : null);
  net.edit = (method, req, j, host) => {
    if (host !== 'xlayerrpc.okx.com' || method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.accepting[0])) return null;
    forged++;
    return forge(j);
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  must(forged > 0, `the accepting read on xlayerrpc.okx.com was not seen (ended in ${end})`);
  must(net.silenced.some((x) => x.startsWith('rpc.xlayer.tech eth_chainId ')), `rpc.xlayer.tech was not made silent (ended in ${end})`);
  must(end === 'node-disagrees' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? 'was requested' : 'was not requested'} with ${what} from xlayerrpc.okx.com while rpc.xlayer.tech was silent`);
  return await text('status');
});
await acceptingAnswer('node-accepting-unreadable', (j) => ({ jsonrpc: '2.0', id: j.id, result: '0x1234' }), 'an accepting answer that is not whole words');
await acceptingAnswer('node-accepting-revert', (j) => ({ jsonrpc: '2.0', id: j.id, error: { code: 3, message: 'execution reverted' } }), 'a revert to accepting(site)');

// review round 3b, C1: rpc.xlayer.tech reports ten times the desk floor from load on, so the note is priced with it.
// xlayerrpc.okx.com reports the true floor in the node check, then its deskEndpoint read is refused. That later silence
// must not undo its disagreement; rpc.xlayer.tech confirms its own floor, so without the guard the wallet is asked
await probe('node-disagrees-then-silent', async () => {
  await nextMinute();
  let forged = 0;
  let honest = 0;
  net.edit = (method, req, j, host) => {
    if (host !== LIAR || method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.accepting[0]) || typeof j.result !== 'string') return null;
    forged++;
    j.result = j.result.slice(0, 66) + abi.word(BigInt('0x' + j.result.slice(66, 130)) * 10n) + j.result.slice(130);
    return j;
  };
  await readyWithNote('wallet', NOTE + ' Node disagrees then silent probe.');
  await ev(`window.__fdWallet = []; window.__fdRejectSend = true; window.__fdSendValue = ''; true`);
  net.before = async (method, req, host) => {
    if (host === SILENT && method === 'eth_call' && calldataOf(req).startsWith(abi.FN.accepting[0])) honest++;
  };
  net.down = (method, req, host) => (host === SILENT && method === 'eth_call' && calldataOf(req).startsWith(abi.FN.deskEndpoint[0]) ? 'refused' : null);
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const sent = await walletSent();
  const value = await ev(`window.__fdSendValue`);
  must(forged > 0, `the forged floor on ${LIAR} was not served (ended in ${end})`);
  must(honest > 0, `the accepting read on ${SILENT} was not seen (ended in ${end})`);
  must(net.silenced.some((x) => x.startsWith(`${SILENT} eth_call `)), `the deskEndpoint read on ${SILENT} was not refused (ended in ${end})`);
  must(end === 'node-disagrees' && !sent, `ended in ${end}; eth_sendTransaction ${sent ? `was requested (value ${value})` : 'was not requested'} with a floor ten times the desk floor from ${LIAR} while ${SILENT} reported the desk floor and then did not answer deskEndpoint`);
  return await text('status');
});

await probe('desk-receipt-forged', async () => {
  // the desk receipt read at the receipt block names another payer; the page must not show a match
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Desk receipt probe.');
  const other = '0x' + '00'.repeat(19) + '0b';
  net.edit = (method, req, j) => {
    if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.receiptOf[0]) || req.params[1] === 'latest' || typeof j.result !== 'string') return null;
    j.result = '0x' + abi.word(other) + j.result.slice(66);
    return j;
  };
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const m = await ev(`document.getElementById('r-match').dataset.match`);
  const paid = await text('r-sender');
  net.edit = null;
  must(end === 'receipt-unknown' && m !== 'yes', `ended in ${end} with match "${m}" while the desk receipt names payer ${other} (Paid by: ${paid})`);
  must((await click('receipt-retry')) === 'clicked', 'check again disabled');
  await waitFor(`document.getElementById('status').dataset.state === 'included'`, 30000, 'check again did not settle the receipt');
  must((await ev(`document.getElementById('r-match').dataset.match`)) === 'yes', 'no match after check again');
  return `unknown on a desk receipt that names ${other}, then included after check again`;
});

await receiptProbe('receipt-to-another-contract', (r) => { r.to = '0x' + '00'.repeat(19) + '0c'; }, 'a receipt to another contract');
await receiptProbe('receipt-from-another-sender', (r) => { r.from = '0x' + '00'.repeat(19) + '0d'; }, 'a receipt from another sender');

// a send whose receipt, Delivered record or inbox entry the node rewrites; the page must not say "Match"
const forgedDelivery = (name, edit, want, what) => probe(name, async () => {
  await nextMinute();
  await readyWithNote('wallet', NOTE + ` ${name} probe.`);
  net.edit = edit;
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await settled(60000, 'the send did not end');
  const m = await ev(`document.getElementById('r-match').dataset.match`);
  const line = await text('r-match');
  must(end === want && m !== 'yes', `ended in ${end} with match "${m}" while ${what}: ${await text('status')} | ${line}`);
  return `${end}: ${await text('status')} | ${line}`;
});
const OTHER = (n) => '0x' + '00'.repeat(19) + n;
const deliveredLogs = (change) => (method, req, j) => {
  if (method !== 'eth_getTransactionReceipt' || !j.result) return null;
  for (const l of j.result.logs || []) if (lower((l.topics || [])[0] ?? '') === abi.TOPIC.Delivered[0]) change(l);
  return j;
};
await forgedDelivery('delivered-payer-forged', deliveredLogs((l) => { l.topics[3] = '0x' + abi.word(OTHER('0e')); }), 'digest-mismatch', `the Delivered record names payer ${OTHER('0e')}`);
await forgedDelivery('delivered-emitter-forged', deliveredLogs((l) => { l.address = OTHER('1e'); }), 'failed', `the Delivered record came from ${OTHER('1e')}`);
await forgedDelivery('inbox-sender-forged', (method, req, j) => {
  if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.inboxAt[0]) || req.params[1] === 'latest' || typeof j.result !== 'string') return null;
  j.result = '0x' + abi.word(OTHER('2e')) + j.result.slice(66);
  return j;
}, 'digest-mismatch', `the inbox entry names sender ${OTHER('2e')}`);

await probe('inbox-payer-forged', async () => {
  // the demo inbox's claim line: the desk receipt names another payer than the claim in the opened note
  await nextMinute();
  await readyWithNote('wallet', NOTE + ' Inbox payer probe.');
  must((await click('send')) === 'clicked', 'send disabled');
  const end = await waitFor(SEND_ENDED, 60000, 'the send did not finish');
  must(end === 'included', `send ended in ${end}: ${await text('status')}`);
  const li = `document.querySelector('#inbox-list li[data-index="${await text('r-index')}"]')`;
  await waitFor(`${li} && ${li}.querySelector('.claim')`, 20000, 'the demo inbox did not open the note');
  must((await ev(`${li}.querySelector('.claim').dataset.payer`)) === 'matches', 'the real payer did not match');
  const other = OTHER('3e');
  net.edit = (method, req, j) => {
    if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.receiptOf[0]) || req.params[1] !== 'latest' || typeof j.result !== 'string') return null;
    j.result = '0x' + abi.word(other) + j.result.slice(66);
    return j;
  };
  await ev(`(() => { for (const c of ${li}.querySelectorAll('.claim')) c.remove(); ${li}.querySelector('button').click(); return true; })()`);
  await waitFor(`${li}.querySelector('.claim')`, 20000, 'the note did not open again');
  const payer = await ev(`${li}.querySelector('.claim').dataset.payer`);
  const opened = await ev(`!!${li}.querySelector('.bubble[data-opened="1"]')`);
  const claim = await ev(`${li}.querySelector('.claim').textContent`);
  must(opened && payer === 'differs', `the claim line shows payer "${payer}" (opened ${opened}) while the desk receipt names ${other}: ${claim}`);
  return claim;
});

await probe('site-token-forged', async () => {
  // the desk holds the endpoint for another token than the one this page was built for
  net.edit = (method, req, j) => {
    if (method !== 'eth_call' || !calldataOf(req).startsWith(abi.FN.siteOf[0]) || typeof j.result !== 'string') return null;
    j.result = j.result.slice(0, 130) + abi.word(BigInt('0x' + j.result.slice(130, 194)) + 1n) + j.result.slice(194);
    return j;
  };
  await loadPage('none');
  const end = await state();
  const sealOn = !(await ev(`document.getElementById('seal').disabled`));
  must(end === 'site-mismatch' && !sealOn, `ended in ${end} with seal ${sealOn ? 'enabled' : 'disabled'} while the desk holds the endpoint for another token`);
  return await text('status');
});

await probe('inbox-log-cap', async () => {
  // the node answers 501 Sent logs for the block of a desk note in the demo inbox; the page reads at most 500
  await loadPage('none');
  await waitFor(`!!document.querySelector('#inbox-list li[data-index] button')`, 30000, 'the demo inbox listed no desk note');
  const idx = await ev(`document.querySelector('#inbox-list li[data-index] button').closest('li').dataset.index`);
  const li = `document.querySelector('#inbox-list li[data-index="${idx}"]')`;
  let logs = 0;
  net.edit = (method, req, j) => {
    if (method !== 'eth_getLogs' || !Array.isArray(j.result) || !j.result.length) return null;
    j.result = Array.from({ length: 501 }, () => j.result[0]);
    logs = j.result.length;
    return j;
  };
  await ev(`(() => { for (const c of ${li}.querySelectorAll('.bubble, .claim, .sealed-peek')) c.remove(); ${li}.querySelector('button').click(); return true; })()`);
  await waitFor(`!!${li}.querySelector('.claim')`, 20000, 'the note did not open or fail');
  const claim = await ev(`${li}.querySelector('.claim').textContent`);
  const opened = await ev(`!!${li}.querySelector('.bubble[data-opened="1"]')`);
  must(logs === 501, `the eth_getLogs answer was not rewritten (${logs})`);
  must(!opened && claim === 'Could not open: the node answered 501 logs for one block; more than 500 are not read', `the note ${opened ? 'opened' : 'did not open'} from an answer of 501 logs for one block: "${claim}"`);
  return `#${idx}: ${claim}`;
});

finish();
