// Owner console journey in headless Chrome against an anvil fork of X Layer (GitHub Actions only, no npm packages).
// - serves the built console on 127.0.0.1, and each mutant build at /m/<id>;
// - reroutes the console's two RPC hosts to anvil with CDP request interception; a probe can make one host lie, answer
//   what cannot be read, revert, or not answer;
// - injects an EIP-1193 / EIP-6963 test wallet that forwards to anvil for a throwaway owner account (anvil
//   impersonates it; no key exists), funded with exactly the cap;
// - session 1: the 13 console transactions in the brief's order (round 6: step 1 buys both NAND transistors, step 4
//   sends nothing), the visitor's note (step 13) sent by this harness, every red probe with its mutant run first
//   inside an anvil snapshot, then the real console;
// - session 2 on the same fork: the gateway name, the built page published chunk by chunk, then replaced;
// - every check is read from anvil directly and logged on its own line; screenshots at 1280 and 390 with script-free
//   DOM snapshots.
// A failing check prints "CONSOLE FAIL [name]" and the run exits 1.
//   PAGE=web/dist/console.html MUTANTS=web/dist/console-mutants SESSION1=k1/out/session1.json \
//   ARTIFACT=out/FrontDesk.sol/FrontDesk.json FILE_A=web/dist/index.html FILE_B=web/dist/test-replace/index.html \
//   OUT=web/test/out/console node web/test/console-journey.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import * as abi from '../src/abi.js';
import { publicKeyOf, toHex } from '../seal.js';
import { SEL, TOPICS, callData, checksum, utf8, hexOf, bytesOf, decodeFileInfo, dynAt, siteName, mintedTokenIds, sha256Hex, consentPayload, createAddress, NETLIST } from '../src/console-abi.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const env = (k, d) => process.env[k] ?? d;
const PAGE = path.resolve(env('PAGE', path.join(ROOT, 'web', 'dist', 'console.html')));
const MUTANTS = path.resolve(env('MUTANTS', path.join(ROOT, 'web', 'dist', 'console-mutants')));
const OUT = path.resolve(env('OUT', path.join(here, 'out', 'console')));
// session1.json numbers of 16 digits or more are read as text, so no wei amount goes through a float
const S1 = JSON.parse(fs.readFileSync(path.resolve(env('SESSION1', path.join(ROOT, 'k1', 'out', 'session1.json'))), 'utf8').replace(/:(\s*)(\d{16,})/g, ':$1"$2"'));
const ARTIFACT = JSON.parse(fs.readFileSync(path.resolve(env('ARTIFACT', path.join(ROOT, 'out', 'FrontDesk.sol', 'FrontDesk.json'))), 'utf8'));
const FILE_A = path.resolve(env('FILE_A', path.join(ROOT, 'web', 'dist', 'index.html')));
const FILE_B = path.resolve(env('FILE_B', path.join(ROOT, 'web', 'dist', 'test-replace', 'index.html')));
const ANVIL = env('ANVIL', 'http://127.0.0.1:8545');
const CHROME = env('CHROME', 'google-chrome');
const PORT = Number(env('PAGE_PORT', 8081));
fs.mkdirSync(OUT, { recursive: true });

const RPC_HOSTS = ['https://rpc.xlayer.tech/', 'https://xlayerrpc.okx.com/'];
const XL = 'rpc.xlayer.tech';
const OKX = 'xlayerrpc.okx.com';
const lower = (s) => String(s).toLowerCase();
const files = { console: path.join(OUT, 'console.log'), rpc: path.join(OUT, 'rpc.log'), checks: path.join(OUT, 'checks.log') };
for (const f of Object.values(files)) fs.writeFileSync(f, '');
const append = (f, line) => fs.appendFileSync(f, line + '\n');
const log = (line) => {
  console.log('[console] ' + line);
  append(files.checks, line);
};
const pageHtml = fs.readFileSync(PAGE, 'utf8');
const CFG = JSON.parse(/<script type="application\/json" id="fd-config">([^<]*)<\/script>/.exec(pageHtml)[1]);
const P = CFG.processor;

// ------------------------------------------------------------------ anvil

let rid = 1;
async function anvilRaw(method, params = []) {
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) });
  return r.json();
}
async function anvil(method, params = []) {
  const j = await anvilRaw(method, params);
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
const call = (to, data) => anvil('eth_call', [{ to, data }, 'latest']);
const uintAt = async (to, data) => abi.decode.uint(await call(to, data));
const addrAt = async (to, data) => lower(abi.decode.address(await call(to, data)));
const boolAt = async (to, data) => abi.decode.bool(await call(to, data));
const balance = async (a, block = 'latest') => BigInt(await anvil('eth_getBalance', [a, block]));
const addressOf = (label) => '0x' + hexOf(keccak_256(utf8(label))).slice(-40);

// ------------------------------------------------------------------ the console server

const mutantIds = fs.existsSync(MUTANTS) ? fs.readdirSync(MUTANTS).filter((n) => n.endsWith('.html')).map((n) => n.slice(0, -5)) : [];
const server = http.createServer((req, res) => {
  const send = (bytes) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    res.end(bytes);
  };
  if (req.method === 'GET' && (req.url === '/' || req.url === '/console.html')) return send(pageHtml);
  const m = /^\/m\/([a-z0-9-]+)$/.exec(req.url);
  if (req.method === 'GET' && m && mutantIds.includes(m[1])) return send(fs.readFileSync(path.join(MUTANTS, m[1] + '.html')));
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

// ------------------------------------------------------------------ Chrome and CDP

const profile = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? '/tmp', 'chrome-console-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=9223', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--disable-gpu', '--remote-allow-origins=*', '--disable-extensions', 'about:blank',
], { stdio: ['ignore', 'ignore', fs.openSync(path.join(OUT, 'chrome.log'), 'w')] });
let wsUrl = null;
for (let i = 0; i < 100 && !wsUrl; i++) {
  try {
    wsUrl = (await (await fetch('http://127.0.0.1:9223/json/version')).json()).webSocketDebuggerUrl;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}
if (!wsUrl) {
  console.error('CONSOLE FAIL [setup]: Chrome did not open its debugging port');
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
const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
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

// edit(method, req, json, host) rewrites a node's answer; down(method, req, host) makes a node not answer: 'refused'
// (network error), 'bad-json' or 'wrong-chain' (answers chain 0x1); delay(method, req, host) holds a request for the
// milliseconds it returns. All three are cleared after every probe run.
const net = { edit: null, down: null, delay: null, methods: 0 };
const resetNet = () => Object.assign(net, { edit: null, down: null, delay: null });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CORS = [
  { name: 'access-control-allow-origin', value: '*' },
  { name: 'access-control-allow-methods', value: 'POST' },
  { name: 'access-control-allow-headers', value: 'content-type' },
];
const JSON_HEADERS = [{ name: 'content-type', value: 'application/json' }, ...CORS];
on('Fetch.requestPaused', async (p) => {
  const { requestId, request } = p;
  const host = new URL(request.url).host;
  if (request.method === 'OPTIONS') {
    const mode = net.down ? net.down('OPTIONS', null, host) : null;
    if (mode === 'refused') {
      append(files.rpc, `SILENCED (refused) ${host} OPTIONS`);
      return s('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' });
    }
    return s('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: CORS });
  }
  let body = request.postData;
  if (body === undefined && request.hasPostData) body = (await s('Fetch.getRequestPostData', { requestId })).postData;
  let req = null;
  try {
    req = JSON.parse(body);
  } catch {}
  const method = req?.method ?? '?';
  net.methods++;
  const hold = net.delay ? net.delay(method, req, host) : 0;
  if (hold) {
    append(files.rpc, `DELAYED ${hold} ms ${host} ${method}`);
    await sleep(hold);
  }
  const mode = net.down ? net.down(method, req, host) : null;
  if (mode) {
    append(files.rpc, `SILENCED (${mode}) ${host} ${method} ${String(req?.params?.[0]?.data ?? '').slice(0, 10)}`);
    if (mode === 'refused') return s('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' });
    const out = mode === 'wrong-chain' ? JSON.stringify({ jsonrpc: '2.0', id: req?.id ?? null, result: '0x1' }) : '{"jsonrpc":"2.0","id":';
    return s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: JSON_HEADERS, body: Buffer.from(out).toString('base64') });
  }
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  let text = await r.text();
  if (net.edit) {
    try {
      const out = net.edit(method, req, JSON.parse(text), host);
      if (out) {
        text = JSON.stringify(out);
        append(files.rpc, `EDITED ${host} ${method} -> ${text.slice(0, 200)}`);
      }
    } catch (e) {
      append(files.rpc, `edit hook error: ${e.message}`);
    }
  }
  append(files.rpc, `${host} ${method} ${String(req?.params?.[0]?.data ?? '').slice(0, 10)} -> ${text.slice(0, 160)}`);
  return s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: JSON_HEADERS, body: Buffer.from(text).toString('base64') });
});
await s('Page.enable');
await s('Runtime.enable');
await s('DOM.enable');
await s('Fetch.enable', { patterns: RPC_HOSTS.map((u) => ({ urlPattern: u + '*', requestStage: 'Request' })) });

// the test wallet: one account, chain 196; window.__fdRejectSend refuses every send, __fdAddWei adds wei to the next
// send's value, __fdSwapCtor swaps constructor words 4 and 6 of a creation transaction; __fdWallet lists the methods
function shim(account) {
  return `(() => {
  const ACCOUNT = ${JSON.stringify(lower(account))};
  let id = 1;
  const rpc = async (method, params) => {
    const r = await fetch('https://rpc.xlayer.tech', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params: params || [] }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
    return j.result;
  };
  const provider = {
    isFrontDeskTest: true,
    async request({ method, params }) {
      (window.__fdWallet = window.__fdWallet || []).push(method);
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [window.__fdAccount || ACCOUNT];
      if (method === 'eth_chainId') return window.__fdChainId || '0xc4';
      if (method === 'wallet_switchEthereumChain') return null;
      if (method === 'eth_sendTransaction') {
        const tx = Object.assign({}, params[0]);
        window.__fdLastTx = { to: tx.to || null, data: String(tx.data || ''), value: tx.value || '0x0' };
        if (window.__fdRejectSend) { const e = new Error('User rejected the request.'); e.code = 4001; throw e; }
        if (window.__fdAddWei) { tx.value = '0x' + (BigInt(tx.value || '0x0') + BigInt(window.__fdAddWei)).toString(16); window.__fdAddWei = 0; }
        if (window.__fdSwapCtor && !tx.to) {
          const d = String(tx.data);
          const tail = d.slice(-640);
          const w = [];
          for (let i = 0; i < 10; i++) w.push(tail.slice(64 * i, 64 * i + 64));
          const t = w[4]; w[4] = w[6]; w[6] = t;
          tx.data = d.slice(0, -640) + w.join('');
          window.__fdSwapCtor = false;
        }
        window.__fdSentValue = tx.value;
        return rpc(method, [tx]);
      }
      return rpc(method, params);
    },
    on() {}, removeListener() {},
  };
  const info = Object.freeze({ uuid: '5f1c2d3e-0000-4000-8000-00000000c0de', name: 'Test wallet (CI fork)', icon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E', rdns: 'ci.frontdesk.console' });
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
})();`;
}

async function ev(expression) {
  const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
async function waitFor(expression, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await ev(expression);
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  const st = await ev(`document.getElementById('status').dataset.state + ': ' + document.getElementById('status').textContent`).catch(() => 'unknown');
  throw new Error(`${what} (console status ${st})`);
}
const fill = (id, value) => ev(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

// ------------------------------------------------------------------ accounts and inputs

const OWNER = addressOf('front-desk/console/owner');
const VISITOR = addressOf('front-desk/console/visitor');
const SITE_KEY = lower(toHex(publicKeyOf(sha256(utf8('front-desk/console/site-key')))));
const CAP = 350000000000000000n;
const STORE_KEY = `front-desk-console/196/${OWNER}`;

await s('Page.addScriptToEvaluateOnNewDocument', { source: shim(OWNER) });
await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

async function open(urlPath = '/') {
  // the old document is marked first, so the wait below cannot read its ready flag
  await ev(`document.body && (document.body.dataset.ready = "old"); true`).catch(() => {});
  await s('Page.navigate', { url: `http://127.0.0.1:${PORT}${urlPath}` });
  await waitFor(`document.body && document.body.dataset.ready === '1'`, 60000, `console at ${urlPath} did not finish loading`);
  const boot = await ev(`document.body.dataset.state`);
  if (boot === 'boot-error') throw new Error(`console at ${urlPath} did not start: ${await ev(`document.getElementById('boot-error').textContent`)}`);
  // round 3: the fields are filled before the connection reads the chain, because step 12 is verified against the
  // visitor in its field
  await fill('site-key', SITE_KEY);
  await fill('visitor', checksum(VISITOR));
  await ev(`document.getElementById('connect').click(); true`);
  await waitFor(`document.body.dataset.wallet === 'connected' && document.body.dataset.busy === '0' && ['connected', 'locked'].includes(document.getElementById('status').dataset.state)`, 90000, `console at ${urlPath} did not connect`);
}
const getStore = () => ev(`localStorage.getItem(${JSON.stringify(STORE_KEY)})`);
const setStore = (v) => ev(`(() => { localStorage.clear(); const v = ${JSON.stringify(v)}; if (v !== null) localStorage.setItem(${JSON.stringify(STORE_KEY)}, v); return true; })()`);
const hashes = async () => JSON.parse((await getStore()) || '[]');

async function outcome(id) {
  return ev(`(() => { const r = document.getElementById('row-${id}'); const asked = (window.__fdWallet || []).includes('eth_sendTransaction'); return 'ended in ' + r.dataset.state + '; eth_sendTransaction was ' + (asked ? '' : 'not ') + 'requested; ' + document.getElementById('line-${id}').textContent; })()`);
}
async function clickStep(id, force = false) {
  await ev(`window.__fdWallet = []; window.__fdLastTx = null; true`);
  const r = await ev(`(() => { const b = document.getElementById('go-${id}'); if (b.disabled && !${force}) return 'disabled'; b.disabled = false; b.click(); return 'clicked'; })()`);
  if (r !== 'clicked') throw new Error(`step ${id}: the button is disabled (${await outcome(id)})`);
  await waitFor(`document.body.dataset.busy === '0'`, 300000, `step ${id} did not end`);
  return outcome(id);
}

// the click's own answer from the status line: on a row the chain reads as done, the row keeps showing done, so a
// probe that clicks a done step reads the status line, where the click's refusal or rejection is written
async function statusOutcome() {
  return ev(`(() => { const el = document.getElementById('status'); const asked = (window.__fdWallet || []).includes('eth_sendTransaction'); return 'ended in ' + el.dataset.state + '; eth_sendTransaction was ' + (asked ? '' : 'not ') + 'requested; ' + el.textContent; })()`);
}

const shotsTaken = [];
const SNAPSHOT = `(() => {
  const root = document.documentElement.cloneNode(true);
  const live = [...document.querySelectorAll('input')];
  const copy = [...root.querySelectorAll('input')];
  live.forEach((el, i) => { if (copy[i] && el.type !== 'file') copy[i].setAttribute('value', el.value); });
  for (const el of root.querySelectorAll('script')) el.remove();
  for (const el of [root, ...root.querySelectorAll('*')]) for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name);
  return '<!doctype html>' + String.fromCharCode(10) + root.outerHTML;
})()`;
async function shot(name) {
  for (const [w, h, dpr, mobile] of [[1280, 900, 1, false], [390, 844, 2, true]]) {
    await s('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile });
    await new Promise((r) => setTimeout(r, 400));
    const m = await s('Page.getLayoutMetrics');
    const size = m.cssContentSize ?? m.contentSize;
    const shotRes = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: Math.ceil(size.height), scale: 1 } });
    fs.writeFileSync(path.join(OUT, `${name}-${w}.png`), Buffer.from(shotRes.data, 'base64'));
    fs.writeFileSync(path.join(OUT, `snap-${name}-${w}.html`), await ev(SNAPSHOT));
    shotsTaken.push(`${name}-${w}.png`);
  }
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}

// ------------------------------------------------------------------ checks

const results = [];
let failed = null;
// a soft check (the review-round probes, each inside its own anvil snapshot) that fails is reported and fails the run
// at the end, but the session goes on, so one new probe cannot turn every later check into "not run"
const softFailed = [];
async function check(name, fn, soft = false) {
  if (failed) {
    results.push({ name, result: 'not run' });
    return null;
  }
  try {
    const detail = await fn();
    results.push({ name, result: 'pass', detail: detail ?? '' });
    log(`pass [${name}] ${detail ?? ''}`);
    return detail;
  } catch (e) {
    if (soft) softFailed.push(name);
    else failed = name;
    results.push({ name, result: 'fail', detail: e.message });
    console.error(`CONSOLE FAIL [${name}]: ${e.message}`);
    try {
      fs.writeFileSync(path.join(OUT, `fail-${name}.txt`), await ev('document.body.innerText'));
    } catch {}
    return null;
  }
}
const must = (c, msg) => {
  if (!c) throw new Error(msg);
};
const STEP_NO = { 'desk-mint': 1, 'desk-tapeout': 2, 'desk-open': 3, 'site-mint': 4, 'site-tapeout': 5, 'site-open': 6, 'site-key': 7, deploy: 8, handover: 9, 'switch-on': 10, consent: 11, fund: 12, 'withdraw-site': 14, 'withdraw-desk': 15 };
const doStep = (id) => check(`step ${STEP_NO[id] ?? id} ${id}`, async () => {
  const out = await clickStep(id);
  must(/^ended in done; eth_sendTransaction was requested; /.test(out), out);
  return out.replace(/^ended in done; eth_sendTransaction was requested; /, '');
});

// ------------------------------------------------------------------ red probes

// Each probe runs twice. Red: the mutant build that takes out the probe's guard, inside an anvil snapshot that is
// reverted after, must end as `caught` says (and not as `pass` says). Green: the real console must end as `pass` says.
// A probe with keep leaves its green run on the fork (it is that step of the session); the others are reverted.
const reject = () => ev(`window.__fdRejectSend = true; true`);
const isCall = (req, data, to) => req && req.method === 'eth_call' && lower(req.params?.[0]?.data ?? '') === data && (!to || lower(req.params?.[0]?.to ?? '') === to);
const PROTOCOL_FEE = SEL.protocolFee;
const MINT_PRICE = SEL.mintPrice;
let transistors = null;
const forgedFee = (host) => (method, req, json, h) => {
  if (h !== host || !isCall(req, PROTOCOL_FEE, transistors)) return null;
  return { ...json, result: '0x' + abi.word(abi.decode.uint(json.result) * 2n) };
};
const ctx = {};
// a harness transaction (the visitor's note, the twin desk) carries its own gas limit and a legacy gas price of twice
// the latest base fee plus 1 wei, so anvil's default tip does not decide whether the sender can afford it
async function legacyPrice() {
  const b = await anvil('eth_getBlockByNumber', ['latest', false]);
  return BigInt(b.baseFeePerGas ?? '0x0') * 2n + 1n;
}
// a receipt read again until it is there; none after 10 s and one evm_mine is unknown (never "reverted"), and the
// failure text carries what anvil says about the transaction
async function minedReceipt(h, what) {
  for (let i = 0; i < 40; i++) {
    const rc = await anvil('eth_getTransactionReceipt', [h]);
    if (rc) return rc;
    await sleep(250);
  }
  await anvilRaw('evm_mine', []);
  const rc = await anvil('eth_getTransactionReceipt', [h]);
  if (rc) return rc;
  const tx = await anvilRaw('eth_getTransactionByHash', [h]);
  const pool = await anvilRaw('txpool_inspect', []);
  const auto = await anvilRaw('anvil_getAutomine', []);
  throw new Error(`${what}: no receipt (unknown) for ${h} after 10 s and one evm_mine; transaction ${JSON.stringify(tx.result ?? tx.error).slice(0, 300)}; txpool ${JSON.stringify(pool.result ?? pool.error).slice(0, 400)}; automine ${JSON.stringify(auto.result ?? auto.error)}`);
}
const lastTx = async () => {
  const t = await ev(`window.__fdLastTx ? JSON.stringify(window.__fdLastTx) : ''`);
  return t ? JSON.parse(t) : null;
};
// ---- review round 2 helpers
const FLOOR_WEI = BigInt(CFG.floorWei);
const FORGED_ADDR = '0x000000000000000000000000000000000000dead';
const FORGED_EP = '0x' + 'ad'.repeat(32);
const wordOf = (x) => lower(x).slice(2).padStart(64, '0');
// rpc.xlayer.tech forges its answer to the next eth_call of `data` (the click's refresh read); `reached` records whether
// the forged word got into a call that sends (an eth_call with a from: the check before the wallet)
function forgeFirst(data, forged) {
  const st = { forged: false, reached: false };
  const w = wordOf(forged);
  const d = lower(data);
  net.edit = (m, req, json, h) => {
    const p = req?.params?.[0];
    if (m === 'eth_call' && p?.from && lower(String(p.data ?? '')).includes(w)) st.reached = true;
    if (st.forged || h !== XL || m !== 'eth_call' || lower(String(p?.data ?? '')) !== d || !json.result) return null;
    st.forged = true;
    return { ...json, result: '0x' + w };
  };
  return st;
}
// one forged container or endpoint read, then the step clicked; the wallet refuses the send it is asked for
async function forgedInput(id, data, forged, honest, what) {
  await reject();
  const st = forgeFirst(data, forged);
  const out = await clickStep(id, true);
  const tx = await lastTx();
  must(st.forged, `the ${what} read was not forged`);
  const sent = tx ? lower(tx.data) : '';
  const reached = st.reached || sent.includes(wordOf(forged));
  const asked = !tx ? 'the wallet was asked for nothing' : sent.includes(wordOf(honest)) ? `the wallet was asked with the ${what} read on every node` : `the wallet was asked with another ${what}`;
  return `${out}; ${asked}; the forged ${what} ${reached ? 'reached' : 'did not reach'} a call that sends`;
}
async function siteOfSession() {
  const tapes = (await sessionTxs()).filter((t) => t.sel === SEL.tapeout);
  const id = mintedTokenIds(tapes[1].rc, P, OWNER)[0];
  const container = await addrAt(CFG.hub, callData('accountOf', P, id));
  const ep = lower(abi.decode.bytes32(await call(CFG.hub, callData('endpointOf', container))));
  return { id, container, ep };
}
async function pickFile(file) {
  const sha = sha256Hex(new Uint8Array(fs.readFileSync(file)));
  const { root } = await s('DOM.getDocument', { depth: 1 });
  const { nodeId } = await s('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-pick' });
  await s('DOM.setFileInputFiles', { files: [file], nodeId });
  await waitFor(`document.getElementById('file-line').textContent.includes(${JSON.stringify(sha)})`, 30000, 'the console did not read the file');
  await fill('file-sha', sha);
  return sha;
}
// ---- review round 2 Codex pass helpers
// a twin desk: the saved deploy's creation input sent again from another account, so it reads back like the desk
async function twinDesk() {
  const dep = (await sessionTxs()).find((t) => t.to === null);
  const desk = lower(dep.rc.contractAddress);
  const twinFrom = addressOf('front-desk/console/twin-deployer');
  await anvil('anvil_impersonateAccount', [twinFrom]);
  await anvil('anvil_setBalance', [twinFrom, abi.toQuantity(10n ** 18n)]);
  const th = await anvil('eth_sendTransaction', [{ from: twinFrom, data: dep.tx.input, gas: abi.toQuantity(4000000n), gasPrice: abi.toQuantity(await legacyPrice()) }]);
  const trc = await minedReceipt(th, 'the twin desk deploy');
  must(trc.status === '0x1' && trc.contractAddress, `the twin desk deploy failed: ${JSON.stringify(trc).slice(0, 300)}`);
  const twin = lower(trc.contractAddress);
  must(twin !== desk, 'the twin desk has the desk address');
  must((await anvil('eth_getCode', [twin, 'latest'])) === (await anvil('eth_getCode', [desk, 'latest'])), 'the twin desk code differs from the desk code');
  return { dep, desk, twin };
}
async function askedDeploy() {
  const tx = await lastTx();
  return !tx ? 'the wallet was asked for nothing' : !tx.to ? 'the wallet was asked to deploy a second desk' : `the wallet was asked for ${tx.data.slice(0, 10)} to ${tx.to}`;
}
async function askedTwin(twin) {
  const tx = await lastTx();
  return !tx ? 'the wallet was asked for nothing' : lower(tx.data).includes(twin.slice(2)) ? `the wallet was asked to send the desk circuit to the twin desk ${twin}` : `the wallet was asked for ${tx.data.slice(0, 10)} to ${tx.to}`;
}
// inside a probe's snapshot the owner gets 0.1 OKB more, so the balance guard cannot stop a click before the guard
// under test is reached
async function topUp() {
  await anvil('anvil_setBalance', [OWNER, abi.toQuantity((await balance(OWNER)) + 10n ** 17n)]);
  await anvil('evm_mine', []);
}
// the wallet account or network is switched while the step's eth_call before the wallet is held for 1.5 s
async function walletSwitch(expr) {
  await reject();
  let switched = false;
  net.delay = (m, req) => {
    if (switched || m !== 'eth_call' || !req?.params?.[0]?.from) return 0;
    switched = true;
    ev(expr).catch(() => {});
    return 1500;
  };
  const out = await clickStep('desk-open');
  return `${out}; switched during the step ${switched}`;
}
// storage cleared, then the site tape-out hash pasted as the one saved hash (in tape-out order it would be read as
// the desk circuit); then the deploy and the hand-over (and the name) are clicked
function recoverProbe(steps) {
  return {
    soft: true, mutant: 'recovery',
    caught: /^deploy: ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked to deploy a desk for the site circuit #\d+$/,
    pass: new RegExp(`^${steps.map((id) => `${id}: ended in locked; eth_sendTransaction was not requested; .*`).join('; ')}; the wallet was asked for nothing$`),
    run: async (mutant, url) => {
      const tapes = (await sessionTxs()).filter((t) => t.sel === SEL.tapeout);
      must(tapes.length === 2, `${tapes.length} tape-outs saved`);
      const siteId = mintedTokenIds(tapes[1].rc, P, OWNER)[0];
      await setStore(null);
      await open(url);
      await fill('paste', tapes[1].hash);
      await ev(`document.getElementById('paste-use').click(); true`);
      await waitFor(`document.body.dataset.busy === '0' && ['paste-ok', 'paste-bad'].includes(document.getElementById('status').dataset.state)`, 60000, 'paste did not end');
      const pasted = await ev(`document.getElementById('status').dataset.state + ': ' + document.getElementById('status').textContent`);
      must(pasted.startsWith('paste-ok'), `the site tape-out hash was not taken: ${pasted}`);
      await reject();
      const parts = [];
      let asked = 'the wallet was asked for nothing';
      for (const id of steps) {
        parts.push(`${id}: ${await clickStep(id, true)}`);
        const tx = await lastTx();
        if (tx && asked === 'the wallet was asked for nothing') {
          asked = !tx.to && BigInt('0x' + tx.data.slice(-448, -384)) === siteId ? `the wallet was asked to deploy a desk for the site circuit #${siteId}` : `the wallet was asked for ${tx.data.slice(0, 10)} to ${tx.to}`;
        }
      }
      return `${parts.join('; ')}; ${asked}`;
    },
  };
}
const PROBES = {
  'fee-one-wei-over': {
    mutant: 'balance', caught: /^ended in done; eth_sendTransaction was requested/,
    pass: /^ended in balance-mismatch; eth_sendTransaction was requested; The balance fell by .* \(\d+ wei\) .*but this transaction accounts for/,
    run: async () => {
      await ev(`window.__fdAddWei = 1; true`);
      return clickStep('desk-mint');
    },
  },
  'node-fee-forged': {
    mutant: 'node-value', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; xlayerrpc\.okx\.com reports protocolFee /,
    run: async () => {
      await reject();
      net.edit = forgedFee(OKX);
      return clickStep('desk-mint');
    },
  },
  'node-unreadable': {
    // rpc.xlayer.tech is kept silent on the node check, so an honest node cannot mask the removed guard
    mutant: 'node-unreadable', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; xlayerrpc\.okx\.com reports an answer that could not be read/,
    run: async () => {
      await reject();
      net.down = (m, req, h) => (h === XL && m === 'eth_chainId' ? 'refused' : null);
      net.edit = (m, req, json, h) => (h === OKX && isCall(req, PROTOCOL_FEE, transistors) ? { ...json, result: '0x1234' } : null);
      return clickStep('desk-mint');
    },
  },
  'node-revert': {
    mutant: 'node-revert', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; xlayerrpc\.okx\.com reports a refusal to answer/,
    run: async () => {
      await reject();
      net.down = (m, req, h) => (h === XL && m === 'eth_chainId' ? 'refused' : null);
      net.edit = (m, req, json, h) => (h === OKX && isCall(req, PROTOCOL_FEE, transistors) ? { jsonrpc: '2.0', id: json.id, error: { code: 3, message: 'execution reverted', data: '0x' } } : null);
      return clickStep('desk-mint');
    },
  },
  'node-disagree-silent': {
    mutant: 'disagree-silent', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; xlayerrpc\.okx\.com reports protocolFee /,
    run: async () => {
      await reject();
      net.edit = forgedFee(OKX);
      net.down = (m, req, h) => (h === OKX && isCall(req, MINT_PRICE, transistors) ? 'refused' : null);
      return clickStep('desk-mint');
    },
  },
  'node-all-silent': {
    mutant: 'zero', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in node-unconfirmed; eth_sendTransaction was not requested; No X Layer node confirmed this step/,
    run: async () => {
      await reject();
      net.down = (m, req, h) => (m === 'eth_chainId' ? (h === XL ? 'wrong-chain' : 'bad-json') : null);
      return clickStep('desk-mint');
    },
  },
  'node-one-silent': {
    mutant: 'silent-blocks', caught: /^ended in node-unconfirmed; eth_sendTransaction was not requested/, keep: true,
    pass: /^ended in done; eth_sendTransaction was requested; Checked on 1 of 2 nodes; xlayerrpc\.okx\.com did not answer\. Paid /,
    run: async () => {
      net.down = (m, req, h) => (h === OKX ? 'refused' : null);
      return clickStep('desk-mint');
    },
  },
  'second-click-mint': {
    mutant: 'held', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in already-done; eth_sendTransaction was not requested; This account holds 2 NAND transistors that its own purchase explains, so they are not bought again\./,
    run: async () => {
      await reject();
      await clickStep('desk-mint', true);
      return statusOutcome();
    },
  },
  'sim-refused': {
    mutant: 'sim', caught: /^ended in rejected; eth_sendTransaction was requested/,
    pass: /^ended in sim-refused; eth_sendTransaction was not requested; The node refused this call/,
    run: async () => {
      await reject();
      net.edit = (m, req, json) => (m === 'eth_call' && req.params?.[0]?.from && String(req.params[0].data).startsWith(SEL.tapeout) ? { jsonrpc: '2.0', id: json.id, error: { code: 3, message: 'execution reverted', data: '0x1da42b26' } } : null);
      return clickStep('desk-tapeout');
    },
  },
  'storage-cleared': {
    mutant: 'lock', caught: /^ended in rejected; eth_sendTransaction was requested/, keep: true,
    // the tape-out hash alone explains the circuit, but not the purchase: with 2 transactions sent and 1 known, step 1
    // stays locked until its own hash is pasted
    pass: /^ended in locked; eth_sendTransaction was not requested; This account holds 1 circuit of this processor and the saved transactions explain 0\..*; after pasting the tape-out hash: still locked, step 1 locked; after pasting the purchase hash: unlocked, step 1 done, 2 hashes saved$/,
    run: async (mutant, url) => {
      const saved = await hashes();
      await setStore(null);
      await open(url);
      if (mutant) await reject();
      let out = await clickStep('desk-mint', true);
      if (mutant) return out;
      await shot('s1-locked');
      const kindOf = async (h) => {
        const tx = await anvil('eth_getTransactionByHash', [h]);
        return lower(tx.input).slice(0, 10);
      };
      const byKind = {};
      for (const h of saved) byKind[await kindOf(h)] = h;
      await fill('paste', byKind[SEL.tapeout]);
      await ev(`document.getElementById('paste-use').click(); true`);
      await waitFor(`document.body.dataset.busy === '0' && document.getElementById('status').dataset.state !== 'checking'`, 60000, 'paste did not end');
      const unlocked = (await ev(`document.body.dataset.locked`)) === '0' && (await ev(`document.getElementById('status').dataset.state`)) === 'paste-ok';
      const d1 = await ev(`document.getElementById('row-desk-mint').dataset.state`);
      out += `; after pasting the tape-out hash: ${unlocked ? 'unlocked' : 'still locked'}, step 1 ${d1}`;
      await fill('paste', byKind[SEL.mint]);
      await ev(`document.getElementById('paste-use').click(); true`);
      await waitFor(`document.body.dataset.busy === '0' && ['paste-ok', 'paste-bad'].includes(document.getElementById('status').dataset.state)`, 60000, 'paste did not end');
      const unlocked2 = (await ev(`document.body.dataset.locked`)) === '0' && (await ev(`document.getElementById('status').dataset.state`)) === 'paste-ok';
      const d1b = await ev(`document.getElementById('row-desk-mint').dataset.state`);
      out += `; after pasting the purchase hash: ${unlocked2 ? 'unlocked' : 'still locked'}, step 1 ${d1b}, ${(await hashes()).length} hashes saved`;
      return out;
    },
  },
  'second-click-open': {
    // without the console guard the contract refuses too (0x1da42b26 on an opened container), so the probe reads
    // the console's own answer: the step is reported done before any call, and the wallet is not asked
    mutant: 'opened', caught: /^ended in sim-refused; eth_sendTransaction was not requested/,
    pass: /^ended in already-done; eth_sendTransaction was not requested; The container of the desk circuit #\d+ is already opened/,
    run: async () => {
      await reject();
      await clickStep('desk-open', true);
      return statusOutcome();
    },
  },
  'reload-pending': {
    mutant: 'pending', caught: /^ended in rejected; eth_sendTransaction was requested/, keep: true,
    pass: /^ended in pending-blocks; eth_sendTransaction was not requested; Transaction 0x[0-9a-f]{64} is still pending. No step is sent while a saved transaction is pending.*; after mining: step 5 done, 2 tape-out transactions, 1 site circuit$/,
    run: async (mutant, url) => {
      const before = await hashes();
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdWallet = []; document.getElementById('go-site-tapeout').click(); true`);
        await waitFor(`document.getElementById('row-site-tapeout').dataset.state === 'pending'`, 60000, 'the tape-out did not go pending');
        const sent = (await hashes()).filter((h) => !before.includes(h));
        must(sent.length === 1, `${sent.length} new hashes saved for the pending tape-out`);
        await open(url);
        if (mutant) await reject();
        let out = await clickStep('site-tapeout', true);
        if (mutant) {
          // the pending tape-out of the mutant run leaves the pool before the snapshot is reverted
          const drop = await anvilRaw('anvil_dropTransaction', [sent[0]]);
          if (drop.error) await anvil('anvil_dropAllTransactions', []);
          return out;
        }
        await anvil('evm_setAutomine', [true]);
        await anvil('evm_mine', []);
        await open('/');
        const st = await ev(`document.getElementById('row-site-tapeout').dataset.state`);
        let tapeouts = 0;
        for (const h of await hashes()) {
          const tx = await anvil('eth_getTransactionByHash', [h]);
          if (lower(tx.input).startsWith(SEL.tapeout)) tapeouts++;
        }
        const held = await uintAt(P, callData('balanceOf721', OWNER));
        out += `; after mining: step 5 ${st}, ${tapeouts} tape-out transactions, ${held - 1n} site circuit`;
        return out;
      } finally {
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
  'ctor-swap': {
    // round 3: recognition compares the ten constructor words, so after the send the swapped deploy's saved hash no
    // longer classifies and its unknown-hash block disables the hand-over too; the red is the deploy taken as done
    mutant: 'readback', caught: /^ended in done; eth_sendTransaction was requested; Desk 0x[0-9a-f]{40}, read back as deployed\..*; hand-over enabled (yes|no)$/,
    pass: /^ended in readback-failed; eth_sendTransaction was requested; The desk at 0x[0-9a-f]{40} does not read back as deployed: deskShareBps is 60, not 2000; rateInterval is 2000, not 60.*hand-over enabled no$/,
    run: async (mutant) => {
      await ev(`window.__fdSwapCtor = true; true`);
      const out = await clickStep('deploy');
      if (!mutant) await shot('s1-readback-failed');
      const enabled = !(await ev(`document.getElementById('go-handover').disabled`));
      return `${out}; hand-over enabled ${enabled ? 'yes' : 'no'}`;
    },
  },
  // ---- review round (C1 to C7): soft probes, each inside its own snapshot
  'node-nand-forged': {
    // C3: rpc.xlayer.tech names transistor id 1 (a real, mintable id at the fork block) as NAND() from the page load on
    soft: true, mutant: 'node-nand',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked for transistor id 1$/,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; xlayerrpc\.okx\.com reports nandId 0, not what the other reads gave.*; the wallet was asked for nothing$/,
    run: async (mutant, url) => {
      net.edit = (m, req, json, h) => (h === XL && isCall(req, SEL.NAND, transistors) ? { ...json, result: '0x' + abi.word(1n) } : null);
      await open(url);
      await reject();
      const out = await clickStep('desk-mint', true);
      const tx = await lastTx();
      return `${out}; ${tx ? `the wallet was asked for transistor id ${BigInt('0x' + tx.data.slice(10, 74))}` : 'the wallet was asked for nothing'}`;
    },
  },
  'click-during-connect': {
    // C6: a step clicked while the connection still reads the chain (its gas price read held 6 s) does not start
    soft: true, mutant: 'connect-busy',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; connection read held true$/,
    pass: /^ended in ready; eth_sendTransaction was not requested; ; connection read held true$/,
    run: async () => {
      await reject();
      let held = false;
      net.delay = (m) => {
        if (m !== 'eth_gasPrice' || held) return 0;
        held = true;
        return 6000;
      };
      await ev(`window.__fdWallet = []; window.__fdLastTx = null; document.getElementById('connect').click(); true`);
      await sleep(500);
      await ev(`(() => { const b = document.getElementById('go-desk-mint'); b.disabled = false; b.click(); return true; })()`);
      await sleep(10000);
      await waitFor(`document.body.dataset.busy === '0'`, 60000, 'the connection and the click did not end');
      return `${await outcome('desk-mint')}; connection read held ${held}`;
    },
  },
  'storage-write-fails': {
    // C7: the browser refuses to store the hash of a sent mint, the mint stays pending, and the step is clicked again
    soft: true, mutant: 'store-fails',
    caught: /; second click: ended in rejected; eth_sendTransaction was requested; /,
    pass: /^first click: ended in stopped; eth_sendTransaction was requested; Transaction 0x[0-9a-f]{64} was sent, but this browser could not store its hash .*; second click: ended in stopped; eth_sendTransaction was not requested; /,
    run: async () => {
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function () { throw new Error('the storage refused the write (test)'); }; true`);
        const a = await clickStep('desk-mint');
        await reject();
        const b = await clickStep('desk-mint', true);
        return `first click: ${a}; second click: ${b}`;
      } finally {
        await ev(`if (window.__fdSetItem) Storage.prototype.setItem = window.__fdSetItem; true`).catch(() => {});
        await anvilRaw('anvil_dropAllTransactions', []);
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
  'receipt-forged-once': {
    // C2: the polling read of the tape-out receipt names another token id; every later read of it is honest
    soft: true, mutant: 'receipt-key',
    caught: /^ended in done; eth_sendTransaction was requested; Circuit #(\d+)\. .*; forged id \1$/,
    pass: /^ended in receipt-odd; eth_sendTransaction was requested; The receipt the polling node gave for 0x[0-9a-f]{64} is not the receipt every answering node confirmed.*; forged id \d+$/,
    run: async () => {
      let forged = null;
      const Z = '0x' + '0'.repeat(64);
      net.edit = (m, req, json, h) => {
        if (forged !== null || h !== XL || m !== 'eth_getTransactionReceipt' || !json.result) return null;
        const logs = Array.isArray(json.result.logs) ? json.result.logs : [];
        const i = logs.findIndex((l) => lower(l.address) === P && (l.topics || []).length === 4 && lower(l.topics[0]) === TOPICS.Transfer && lower(l.topics[1]) === Z);
        if (i < 0) return null;
        forged = BigInt(logs[i].topics[3]) + 1000n;
        const out = logs.slice();
        out[i] = { ...logs[i], topics: [logs[i].topics[0], logs[i].topics[1], logs[i].topics[2], '0x' + abi.word(forged)] };
        return { ...json, result: { ...json.result, logs: out } };
      };
      const out = await clickStep('desk-tapeout');
      return `${out}; forged id ${forged}`;
    },
  },
  // ---- review round 3 Codex pass (E1, E3): soft probes, each inside its own snapshot
  'receipt-null-fresh': {
    // E3: xlayerrpc.okx.com answers null for the receipt of the tape-out this click sends, every time it is asked, while
    // rpc.xlayer.tech answers honestly. A null is an answer (bar line 2), so the step stops and is not verified by one node
    soft: true, mutant: 'fresh-null',
    caught: /^ended in done; eth_sendTransaction was requested; /,
    pass: /^ended in node-disagrees; eth_sendTransaction was requested; xlayerrpc\.okx\.com reports an answer that could not be read \(this node answers null for the receipt of the sent transaction\)/,
    run: async () => {
      const before = await hashes();
      net.edit = (m, req, json, h) => (h === OKX && m === 'eth_getTransactionReceipt' && json && json.result && !before.includes(lower(String(req?.params?.[0] ?? ''))) ? { ...json, result: null } : null);
      return clickStep('desk-tapeout');
    },
  },
  'pending-nonce-forged': {
    // E1: the tape-out is sent and stays pending; on the reload rpc.xlayer.tech, the failover client's host, names its
    // pending body with a nonce one below the real one. The transaction then leaves the pool unmined, so both nodes
    // answer null for it at the real account nonce: it can still be mined, so it keeps blocking the step
    soft: true, mutant: 'pending-nonce',
    caught: /^ended in rejected; eth_sendTransaction was requested; /,
    pass: /^ended in pending-blocks; eth_sendTransaction was not requested; Saved transaction 0x[0-9a-f]{64} \(nonce (\d+)\) is not known to any node that answered\..*; kept nonce \1, real nonce \1$/,
    run: async (mutant, url) => {
      const before = await hashes();
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdWallet = []; (() => { const b = document.getElementById('go-desk-tapeout'); b.disabled = false; b.click(); })(); true`);
        await waitFor(`document.getElementById('row-desk-tapeout').dataset.state === 'pending'`, 60000, 'the tape-out did not go pending');
        const sent = (await hashes()).filter((h) => !before.includes(h));
        must(sent.length === 1, `${sent.length} new hashes saved for the pending tape-out`);
        const real = BigInt((await anvil('eth_getTransactionByHash', [sent[0]])).nonce);
        must(real > 0n, 'the pending tape-out has nonce 0');
        net.edit = (m, req, json, h) => (h === XL && m === 'eth_getTransactionByHash' && json && json.result && !json.result.blockNumber && lower(json.result.hash) === sent[0] ? { ...json, result: { ...json.result, nonce: '0x' + (real - 1n).toString(16) } } : null);
        await open(url);
        net.edit = null;
        const drop = await anvilRaw('anvil_dropTransaction', [sent[0]]);
        if (drop.error) await anvil('anvil_dropAllTransactions', []);
        must((await anvil('eth_getTransactionByHash', [sent[0]])) === null, 'the tape-out is still known to anvil after the drop');
        await anvil('evm_setAutomine', [true]);
        await open(url);
        await reject();
        const out = await clickStep('desk-tapeout', true);
        const kept = JSON.parse((await ev(`localStorage.getItem(${JSON.stringify(STORE_KEY + '/nonces')})`)) || '{}')[sent[0]];
        return `${out}; kept nonce ${kept ?? 'none'}, real nonce ${real}`;
      } finally {
        await anvilRaw('anvil_dropAllTransactions', []);
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
  // ---- round 4: the cancel exit walked on the fork (brief section 7)
  'cancel-exit': {
    // after step 3 the site tape-out (step 5, outside SHOWN; round 6: step 4 sends nothing) is sent and stays pending; it
    // leaves the pool unmined and a self-transfer of 0 with empty calldata is mined at its nonce, as a cancel in the
    // wallet does. On the reload the old hash is set aside (its kept nonce is used), the history lacks the cancel, so
    // step 5 is locked; the cancel hash is pasted, and step 5 is sent. The mutant keeps no nonce at the send, so the old
    // hash blocks for good
    soft: true, mutant: 'kept-nonce',
    caught: /; kept nonce none; .*; next step: ended in pending-blocks; eth_sendTransaction was not requested; Saved transaction 0x[0-9a-f]{64} \(no nonce kept with it\) is not known to any node that answered\./,
    pass: /^stuck 0x[0-9a-f]{64} at nonce (\d+); kept nonce \1; cancel 0x[0-9a-f]{64} mined at nonce \1, the stuck hash unknown to the fork; after the reload: set aside yes, saved no, step 5 not-yet, status locked: .*This account has sent \d+ transactions and this browser knows \d+\. A step unlocks when every step before it is verified from its transaction hash: paste the hashes below, a wallet cancel of this account among them\..*; paste: paste-ok: Transaction 0x[0-9a-f]{64} \(cancel\) is saved.*; button enabled yes; next step: ended in done; eth_sendTransaction was requested; .*$/,
    run: async (mutant, url) => {
      const before = await hashes();
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdWallet = []; (() => { const b = document.getElementById('go-site-tapeout'); b.disabled = false; b.click(); })(); true`);
        await waitFor(`document.getElementById('row-site-tapeout').dataset.state === 'pending'`, 60000, 'the site tape-out did not go pending');
        const sent = (await hashes()).filter((h) => !before.includes(h));
        must(sent.length === 1, `${sent.length} new hashes saved for the pending tape-out`);
        const stuck = sent[0];
        const nonce = BigInt((await anvil('eth_getTransactionByHash', [stuck])).nonce);
        const kept = JSON.parse((await ev(`localStorage.getItem(${JSON.stringify(STORE_KEY + '/nonces')})`)) || '{}')[stuck];
        const drop = await anvilRaw('anvil_dropTransaction', [stuck]);
        if (drop.error) await anvil('anvil_dropAllTransactions', []);
        must((await anvil('eth_getTransactionByHash', [stuck])) === null, 'the stuck tape-out is still known to anvil after the drop');
        const cancel = lower(await anvil('eth_sendTransaction', [{ from: OWNER, to: OWNER, value: '0x0', data: '0x', nonce: abi.toQuantity(nonce), gas: abi.toQuantity(21000n), gasPrice: abi.toQuantity(await legacyPrice()) }]));
        await anvil('evm_mine', []);
        const rc = await minedReceipt(cancel, 'the cancel');
        must(rc.status === '0x1', `the cancel reverted (status ${rc.status})`);
        const cn = BigInt((await anvil('eth_getTransactionByHash', [cancel])).nonce);
        must((await anvil('eth_getTransactionByHash', [stuck])) === null, 'the stuck tape-out was mined after the cancel');
        await anvil('evm_setAutomine', [true]);
        let out = `stuck ${stuck} at nonce ${nonce}; kept nonce ${kept ?? 'none'}; cancel ${cancel} mined at nonce ${cn}, the stuck hash unknown to the fork`;
        await open(url);
        const aside = JSON.parse((await ev(`localStorage.getItem(${JSON.stringify(STORE_KEY + '/set-aside')})`)) || '[]').includes(stuck);
        const saved = (await hashes()).includes(stuck);
        // with one tape-out and an incomplete history no role is fixed, so step 5 reads "not yet" and the status line
        // carries the lock text of the account
        const row = await ev(`document.getElementById('row-site-tapeout').dataset.state`);
        const status = await ev(`document.getElementById('status').dataset.state + ': ' + document.getElementById('status').textContent`);
        out += `; after the reload: set aside ${aside ? 'yes' : 'no'}, saved ${saved ? 'yes' : 'no'}, step 5 ${row}, status ${status}`;
        await fill('paste', cancel);
        await ev(`document.getElementById('paste-use').click(); true`);
        await waitFor(`document.body.dataset.busy === '0' && ['paste-ok', 'paste-bad'].includes(document.getElementById('status').dataset.state)`, 60000, 'paste did not end');
        out += `; paste: ${await ev(`document.getElementById('status').dataset.state + ': ' + document.getElementById('status').textContent`)}`;
        const enabled = !(await ev(`document.getElementById('go-site-tapeout').disabled`));
        out += `; button enabled ${enabled ? 'yes' : 'no'}; next step: ${await clickStep('site-tapeout', true)}`;
        return out;
      } finally {
        await anvilRaw('anvil_dropAllTransactions', []);
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
  'deploy-receipt-forged': {
    // C1: rpc.xlayer.tech reports the saved deploy as failed (status 0x0) while xlayerrpc.okx.com answers honestly.
    // Round 3: a receipt that names another contract address is caught by the hand-over tie (probe desk-twin-silent),
    // so this probe forges the status, which the node rule alone catches; a believed failure would deploy again
    soft: true, mutant: 'receipt-nodes',
    caught: /^deploy: ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked to deploy a second desk$/,
    // round 2: the saved receipts that do not read the same on every node lock every step, deploy included
    pass: /^deploy: ended in locked; eth_sendTransaction was not requested; The saved transactions could not be confirmed on every node .*; the wallet was asked for nothing$/,
    run: async (mutant, url) => {
      const dep = (await sessionTxs()).find((t) => t.to === null);
      await topUp();
      net.edit = (m, req, json, h) => (h === XL && m === 'eth_getTransactionReceipt' && json && json.result && lower(json.result.transactionHash) === dep.hash ? { ...json, result: { ...json.result, status: '0x0' } } : null);
      await open(url);
      await reject();
      const out = await clickStep('deploy', true);
      return `deploy: ${out}; ${await askedDeploy()}`;
    },
  },
  'fund-visitor-held': {
    // C5: the visitor already holds three postages (set on the fork), and the fund step is clicked with every hash
    // saved; the funding guard reads the visitor, not the saved hashes
    soft: true, mutant: 'fund-held',
    caught: /^ended in rejected; eth_sendTransaction was requested; /,
    pass: /^ended in already-done; eth_sendTransaction was not requested; The visitor account holds 0\.0015 OKB \(1500000000000000 wei\) and has sent 0 transactions, so it is not funded again/,
    run: async (mutant, url) => {
      await anvil('anvil_setBalance', [VISITOR, abi.toQuantity(3n * FLOOR_WEI)]);
      await anvil('evm_mine', []);
      await open(url);
      await reject();
      await clickStep('fund', true);
      return statusOutcome();
    },
  },
  // ---- review round 2: recovery, inputs from the confirmed reads, the wallet read again before the send
  'recover-after-6': recoverProbe(['deploy', 'handover']),
  'recover-after-9': recoverProbe(['deploy', 'handover']),
  'recover-after-bind': recoverProbe(['deploy', 'handover', 'bind']),
  'consent-hash-lost': {
    // storage keeps steps 1 to 10, the consent hash is lost: the chain cannot show step 11, so it stays locked
    soft: true, mutant: 'recover-unshown',
    caught: /^ended in rejected; eth_sendTransaction was requested; /,
    pass: /^ended in locked; eth_sendTransaction was not requested; This account has sent \d+ transactions and this browser knows \d+\. The chain cannot show whether step 11 was sent/,
    run: async (mutant, url) => {
      const c = (await sessionTxs()).find((t) => t.to === lower(CFG.hub) && t.sel === lower(SEL.hubSend));
      must(c, 'no consent hash is saved');
      await setStore(JSON.stringify((await hashes()).filter((h) => h !== c.hash)));
      await open(url);
      await reject();
      return clickStep('consent', true);
    },
  },
  'bind-hash-lost': {
    // storage keeps every hash but the bind: the name reads as live and paid on every node, so it is not paid again
    soft: true, mutant: 'bind-chain',
    caught: /^ended in (rejected; eth_sendTransaction was requested|sim-refused; eth_sendTransaction was not requested)/,
    pass: /^ended in already-done; eth_sendTransaction was not requested; \S+ is bound and live, paid until \d+ \(Checked on 2 of 2 nodes\)/,
    run: async (mutant, url) => {
      const b = (await sessionTxs()).find((t) => t.to === lower(CFG.binding) && t.sel === lower(SEL.bind));
      must(b, 'no bind hash is saved');
      await setStore(JSON.stringify((await hashes()).filter((h) => h !== b.hash)));
      await open(url);
      await reject();
      await clickStep('bind', true);
      return statusOutcome();
    },
  },
  'bind-container-forged': {
    soft: true, mutant: 'bind-input',
    caught: /; the forged container reached a call that sends$/,
    pass: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked with the container read on every node; the forged container did not reach a call that sends$/,
    run: () => forgedInput('bind', callData('accountOf', P, W.siteId), FORGED_ADDR, W.siteContainer, 'container'),
  },
  'file-container-forged': {
    soft: true, mutant: 'file-input',
    caught: /; the forged container reached a call that sends$/,
    pass: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked with the container read on every node; the forged container did not reach a call that sends$/,
    run: async () => {
      await pickFile(FILE_A);
      return forgedInput('file', callData('accountOf', P, W.siteId), FORGED_ADDR, W.siteContainer, 'container');
    },
  },
  'withdraw-endpoint-forged': {
    soft: true, mutant: 'withdraw-input',
    caught: /; the forged endpoint reached a call that sends$/,
    pass: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked with the endpoint read on every node; the forged endpoint did not reach a call that sends$/,
    run: () => forgedInput('withdraw-site', callData('endpointOf', W.siteContainer), FORGED_EP, W.site, 'endpoint'),
  },
  'fund-endpoint-forged': {
    // with the endpoint of the click's refresh read, the desk is asked about a site it does not know
    soft: true, mutant: 'fund-input',
    caught: /^ended in not-yet; eth_sendTransaction was not requested; The desk does not accept notes for the site yet/,
    pass: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked for 1500000000000000 wei to the visitor; the forged endpoint did not reach a call that sends$/,
    run: async () => {
      const s = await siteOfSession();
      await reject();
      const st = forgeFirst(callData('endpointOf', s.container), FORGED_EP);
      const out = await clickStep('fund', true);
      const tx = await lastTx();
      must(st.forged, 'the endpoint read was not forged');
      const asked = tx ? `the wallet was asked for ${BigInt(tx.value)} wei to ${lower(tx.to) === VISITOR ? 'the visitor' : tx.to}` : 'the wallet was asked for nothing';
      return `${out}; ${asked}; the forged endpoint ${st.reached ? 'reached' : 'did not reach'} a call that sends`;
    },
  },
  'wallet-account-changed': {
    soft: true, mutant: 'wallet-account',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; switched during the step true$/,
    pass: /^ended in account-changed; eth_sendTransaction was not requested; The wallet account changed\. Nothing was sent\..*; switched during the step true$/,
    run: () => walletSwitch(`window.__fdAccount = ${JSON.stringify(VISITOR)}; true`),
  },
  'wallet-chain-changed': {
    soft: true, mutant: 'wallet-chain',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; switched during the step true$/,
    pass: /^ended in wrong-network; eth_sendTransaction was not requested; The wallet moved to another network\..*; switched during the step true$/,
    run: () => walletSwitch(`window.__fdChainId = '0x1'; true`),
  },
  // ---- review round 2 Codex pass (D1 to D3)
  'deploy-receipt-null': {
    // D1: rpc.xlayer.tech reports the saved deploy as failed (status 0x0), and xlayerrpc.okx.com answers null for the
    // transaction and its receipt, as a node does for a replaced or made-up hash. Round 3: the status is forged, not the
    // contract address, which the hand-over tie catches by itself (probe desk-twin-silent)
    soft: true, mutant: 'saved-null',
    caught: /^deploy: ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked to deploy a second desk$/,
    pass: /^deploy: ended in locked; eth_sendTransaction was not requested; The saved transactions could not be confirmed on every node \(.*answers null.*; the wallet was asked for nothing$/,
    run: async (mutant, url) => {
      const dep = (await sessionTxs()).find((t) => t.to === null);
      await topUp();
      net.edit = (m, req, json, h) => {
        if (!json || !('result' in json) || typeof req?.params?.[0] !== 'string' || lower(req.params[0]) !== dep.hash) return null;
        if (h === OKX && (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt')) return { ...json, result: null };
        if (h === XL && m === 'eth_getTransactionReceipt' && json.result) return { ...json, result: { ...json.result, status: '0x0' } };
        return null;
      };
      await open(url);
      await reject();
      const out = await clickStep('deploy', true);
      return `deploy: ${out}; ${await askedDeploy()}`;
    },
  },
  'desk-readback-disagrees': {
    // D3: after the deploy, xlayerrpc.okx.com answers the desk's rateInterval with 1, so the saved desk does not read
    // back the same on every node; the deploy is clicked again
    soft: true, mutant: 'desk-unread',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked to deploy a second desk$/,
    pass: /^ended in locked; eth_sendTransaction was not requested; The desk 0x[0-9a-f]{40} of a saved deploy could not be read back on every node .*; the wallet was asked for nothing$/,
    run: async (mutant, url) => {
      const dep = (await sessionTxs()).find((t) => t.to === null);
      const desk = lower(dep.rc.contractAddress);
      await topUp();
      net.edit = (m, req, json, h) => (h === OKX && json && json.result && isCall(req, lower(SEL.rateInterval), desk) ? { ...json, result: '0x' + abi.word(1n) } : null);
      await open(url);
      await reject();
      const out = await clickStep('deploy', true);
      const tx = await lastTx();
      return `${out}; ${!tx ? 'the wallet was asked for nothing' : !tx.to ? 'the wallet was asked to deploy a second desk' : `the wallet was asked for ${tx.data.slice(0, 10)} to ${tx.to}`}`;
    },
  },
  'consent-elsewhere': {
    // D2: before step 11 the owner account sends the consent payload from the site circuit to another endpoint (the
    // desk endpoint's chain bits with another address), its hash is saved, and the funding step is clicked
    soft: true, mutant: 'consent-endpoint',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked for \d+ wei to the visitor; consent sent to 0x[0-9a-f]{64}$/,
    pass: /^ended in locked; eth_sendTransaction was not requested; Step 11 is not verified .*; the wallet was asked for nothing; consent sent to 0x[0-9a-f]{64}$/,
    run: async (mutant, url) => {
      const site = await siteOfSession();
      const dep = (await sessionTxs()).find((t) => t.to === null);
      const deskEp = lower(abi.decode.bytes32(await call(lower(dep.rc.contractAddress), SEL.deskEndpoint)));
      const payload = consentPayload(CFG.consent);
      const tried = [];
      let sent = null;
      for (const ep of [deskEp.slice(0, 26) + lower(VISITOR).slice(2), site.ep]) {
        if (ep === deskEp) continue;
        const data = callData('hubSend', P, site.id, ep, abi.ZERO32, payload);
        const sim = await anvilRaw('eth_call', [{ from: OWNER, to: CFG.hub, data }, 'latest']);
        if (sim.error) {
          tried.push(`${ep}: ${JSON.stringify(sim.error).slice(0, 160)}`);
          continue;
        }
        sent = { ep, data };
        break;
      }
      must(sent, `the hub refuses the consent payload to every other endpoint tried: ${tried.join(' | ')}`);
      await topUp();
      const h = lower(await anvil('eth_sendTransaction', [{ from: OWNER, to: CFG.hub, data: sent.data, gas: abi.toQuantity(800000n), gasPrice: abi.toQuantity(await legacyPrice()) }]));
      const rc = await minedReceipt(h, 'the consent to another endpoint');
      must(rc.status === '0x1', `the consent to another endpoint reverted (status ${rc.status}, gasUsed ${rc.gasUsed})`);
      await setStore(JSON.stringify([...(await hashes()), h]));
      await open(url);
      await reject();
      const out = await clickStep('fund', true);
      const tx = await lastTx();
      const asked = tx ? `the wallet was asked for ${BigInt(tx.value)} wei to ${lower(tx.to) === VISITOR ? 'the visitor' : tx.to}` : 'the wallet was asked for nothing';
      return `${out}; ${asked}; consent sent to ${sent.ep}`;
    },
  },
  // ---- review round 3: switch-on done from siteOf, the funding recipient, the hand-over tie
  'switch-on-again': {
    // a second switch-on click after the site is on: the plan reads siteOf on every answering node and sends nothing
    // (the owner gets 0.1 OKB more, so the balance guard cannot stop the click first)
    soft: true, mutant: 'switch-done',
    caught: /^ended in rejected; eth_sendTransaction was requested; /,
    pass: /^ended in already-done; eth_sendTransaction was not requested; Site 0x[0-9a-fA-F]+ is on for this account at the floor .* with circuit #\d+ /,
    run: async () => {
      await topUp();
      await reject();
      await clickStep('switch-on', true);
      return statusOutcome();
    },
  },
  'fund-elsewhere': {
    // before step 12 the owner sends three postages in a plain transfer to another address, and its hash is saved: it
    // is not step 12, so the funding of the visitor is still asked for (and refused in the wallet)
    soft: true, mutant: 'fund-recipient',
    caught: /^ended in already-done; eth_sendTransaction was not requested; The visitor was funded in 0x[0-9a-f]{64}\. It is not paid again/,
    pass: /^ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked for 1500000000000000 wei to the visitor; sent 1500000000000000 wei to 0x[0-9a-f]{40}$/,
    run: async (mutant, url) => {
      const other = addressOf('front-desk/console/elsewhere');
      const value = 3n * FLOOR_WEI;
      await topUp();
      const h = lower(await anvil('eth_sendTransaction', [{ from: OWNER, to: other, value: abi.toQuantity(value), gas: abi.toQuantity(21000n), gasPrice: abi.toQuantity(await legacyPrice()) }]));
      const rc = await minedReceipt(h, 'the transfer to another address');
      must(rc.status === '0x1', `the transfer to another address reverted (status ${rc.status}, gasUsed ${rc.gasUsed})`);
      await setStore(JSON.stringify([...(await hashes()), h]));
      await open(url);
      await reject();
      await clickStep('fund', true);
      const tx = await lastTx();
      const asked = tx ? `the wallet was asked for ${BigInt(tx.value)} wei to ${lower(tx.to) === VISITOR ? 'the visitor' : tx.to}` : 'the wallet was asked for nothing';
      return `${await statusOutcome()}; ${asked}; sent ${value} wei to ${other}`;
    },
  },
  'desk-twin-silent': {
    // a twin desk deployed by another account from the saved deploy's creation input; xlayerrpc.okx.com answers nothing
    // (the honest node silent, so the node rule gives no credit) and rpc.xlayer.tech names the twin as the saved
    // deploy's contract address: the hand-over stops on the address tie
    soft: true, mutant: 'desk-tie',
    caught: /^handover: ended in rejected; eth_sendTransaction was requested; .*; the wallet was asked to send the desk circuit to the twin desk 0x[0-9a-f]{40}$/,
    pass: /^handover: ended in locked; eth_sendTransaction was not requested; The saved deploy 0x[0-9a-f]{64} names the contract 0x[0-9a-f]{40}, but this account's creation at nonce \d+ makes 0x[0-9a-f]{40}\. .*; the wallet was asked for nothing$/,
    run: async (mutant, url) => {
      const { dep, twin } = await twinDesk();
      net.down = (m, req, h) => (h === OKX ? 'refused' : null);
      net.edit = (m, req, json, h) => (h === XL && m === 'eth_getTransactionReceipt' && json && json.result && lower(json.result.transactionHash) === dep.hash ? { ...json, result: { ...json.result, contractAddress: twin } } : null);
      await open(url);
      await reject();
      const out = await clickStep('handover', true);
      return `handover: ${out}; ${await askedTwin(twin)}`;
    },
  },
  'gate-facts-one-host': {
    // after step 2 with storage cleared, rpc.xlayer.tech says the owner has sent nothing and holds no circuit, so its
    // answers open the recovery gate; the honest node answers, and its facts are the guard
    soft: true, mutant: 'gate-facts',
    caught: /^ended in rejected; eth_sendTransaction was requested; /,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; xlayerrpc\.okx\.com reports accountNonce 2, accountCircuits 1, not what the other reads gave/,
    run: async (mutant, url) => {
      const circuitsOf = lower(callData('balanceOf721', OWNER));
      net.edit = (m, req, json, h) => {
        if (h !== XL || !json || !('result' in json)) return null;
        if (m === 'eth_getTransactionCount' && lower(req.params?.[0] ?? '') === OWNER) return { ...json, result: '0x0' };
        if (isCall(req, circuitsOf, P)) return { ...json, result: '0x' + abi.word(0n) };
        return null;
      };
      await setStore(null);
      await open(url);
      await reject();
      return clickStep('desk-mint', true);
    },
  },
};
// ---- round 5: another fork account acts on chain without a privileged key (brief section 3, the world of line 1):
// it buys a NAND and sends it in, tapes out a circuit of this processor and sends it in, or opens a container of the
// owner's circuits. Every action is a real transaction from that account inside the probe's snapshot, never a rewritten
// answer. The stranger is impersonated in each run, because reimpersonate covers the owner and the visitor alone
const STRANGER = addressOf('front-desk/console/stranger');
const ERC1155_SAFE = '0xf242432a'; // safeTransferFrom(address,address,uint256,uint256,bytes)
async function strangerTx(to, data, value = 0n, gasPrice = null) {
  await anvil('anvil_impersonateAccount', [STRANGER]);
  if ((await balance(STRANGER)) < 5n * 10n ** 18n) await anvil('anvil_setBalance', [STRANGER, abi.toQuantity(10n ** 19n)]);
  return lower(await anvil('eth_sendTransaction', [{ from: STRANGER, to, data, value: abi.toQuantity(value), gas: abi.toQuantity(1500000n), gasPrice: abi.toQuantity(gasPrice ?? (await legacyPrice())) }]));
}
async function strangerMined(to, data, value, what) {
  const hash = await strangerTx(to, data, value);
  const rc = await minedReceipt(hash, what);
  must(rc.status === '0x1', `${what} reverted (status ${rc.status}, gasUsed ${rc.gasUsed})`);
  return { hash, rc };
}
async function strangerNand() {
  const nand = await uintAt(transistors, SEL.NAND);
  const cost = (await uintAt(transistors, SEL.mintPrice)) + (await uintAt(transistors, SEL.protocolFee));
  await strangerMined(transistors, callData('mint', nand, 1n), cost, 'the stranger purchase');
  return nand;
}
// one NAND bought by the stranger and sent to the owner with an ERC-1155 transfer
async function nandSentIn() {
  const nand = await strangerNand();
  const before = await uintAt(transistors, callData('balanceOf1155', OWNER, nand));
  const data = ERC1155_SAFE + wordOf(STRANGER) + wordOf(OWNER) + abi.word(nand) + abi.word(1n) + abi.word(160n) + abi.word(0n);
  const { hash } = await strangerMined(transistors, data, 0n, 'the NAND sent in');
  const after = await uintAt(transistors, callData('balanceOf1155', OWNER, nand));
  must(after === before + 1n, `the owner holds ${after} NAND after the transfer, ${before} before`);
  return `the stranger ${STRANGER} sent NAND id ${nand} in ${hash}`;
}
// a circuit of this processor taped out by the stranger and sent to the owner with an ERC-721 transfer
async function circuitSentIn() {
  await strangerNand();
  const fee = await uintAt(P, SEL.TAPEOUT_FEE);
  const { rc } = await strangerMined(P, callData('tapeout', NETLIST, 0n, 1n), fee, 'the stranger tape-out');
  const ids = mintedTokenIds(rc, P, STRANGER);
  must(ids.length === 1, `the stranger tape-out minted ${ids.length} circuits`);
  const { hash } = await strangerMined(P, callData('safeTransferFrom', STRANGER, OWNER, ids[0]), 0n, 'the circuit sent in');
  must((await addrAt(P, callData('ownerOf', ids[0]))) === OWNER, 'the owner does not hold the circuit sent in');
  return { id: ids[0], hash };
}
async function ownTapeIds() {
  return (await sessionTxs()).filter((t) => t.sel === SEL.tapeout).map((t) => mintedTokenIds(t.rc, P, OWNER)[0]);
}
const lockedNow = async () => ((await ev(`document.body.dataset.locked`)) === '1' ? 'yes' : 'no');
const nandOf = (a) => uintAt(transistors, callData('balanceOf1155', a, 0n));
async function pasteHash(h) {
  await fill('paste', h);
  await ev(`document.getElementById('paste-use').click(); true`);
  await waitFor(`document.body.dataset.busy === '0' && ['paste-ok', 'paste-bad'].includes(document.getElementById('status').dataset.state)`, 60000, 'paste did not end');
  return ev(`document.getElementById('status').dataset.state + ': ' + document.getElementById('status').textContent`);
}
Object.assign(PROBES, {
  'nand-sent-before-1': {
    // T1: a NAND sent in before step 1. The empty history of a fresh account is complete, so the NAND is someone
    // else's: step 1 is bought and nothing locks. The mutant counts the holdings with a complete history too
    soft: true, mutant: 'count-always',
    caught: /^ended in locked; eth_sendTransaction was not requested; This account holds 1 NAND transistor and the saved transactions explain 0\..*; locked yes; /,
    pass: /^ended in done; eth_sendTransaction was requested; .*Paid .*; locked no; the stranger 0x[0-9a-f]{40} sent NAND id \d+ in 0x[0-9a-f]{64}; the owner holds 3 NAND transistors$/,
    run: async (mutant, url) => {
      const sent = await nandSentIn();
      await open(url);
      const out = await clickStep('desk-mint', true);
      return `${out}; locked ${await lockedNow()}; ${sent}; the owner holds ${await nandOf(OWNER)} NAND transistors`;
    },
  },
  'nand-sent-between-3-4': {
    // T1: a NAND sent in after step 3 (round 6: between steps 3 and 5): step 4 reads done from step 1 and sends
    // nothing, step 5 is sent, nothing locks and no purchase is planned (the held NAND is not this account's purchase)
    soft: true, mutant: 'count-always',
    // a done row keeps showing done over a lock, so the mutant's lock is read at step 5
    caught: /; step 5: ended in locked; eth_sendTransaction was not requested; This account holds 2 NAND transistors and the saved transactions explain 1\./,
    pass: /^step 4: ended in already-done; eth_sendTransaction was not requested; The site transistor was bought in step 1 with the desk transistor\. Nothing was sent\.; step 5: ended in done; eth_sendTransaction was requested; Circuit #\d+\..*; locked no; the stranger 0x[0-9a-f]{40} sent NAND id \d+ in 0x[0-9a-f]{64}; the owner holds 1 NAND$/,
    run: async (mutant, url) => {
      const sent = await nandSentIn();
      await open(url);
      let out = `step 4: ${await clickStep('site-mint', true)}`;
      out += `; step 5: ${await clickStep('site-tapeout', true)}`;
      return `${out}; locked ${await lockedNow()}; ${sent}; the owner holds ${await nandOf(OWNER)} NAND`;
    },
  },
  'circuit-sent-in': {
    // T2: after step 9 a circuit of this processor is sent in: nothing locks, it gets no role, and step 10 is asked for
    // the site circuit (the wallet refuses the send)
    soft: true, mutant: 'count-always',
    caught: /^ended in locked; eth_sendTransaction was not requested; This account holds 2 circuits of this processor and the saved transactions explain 1\./,
    pass: /^ended in rejected; eth_sendTransaction was requested; .*; locked no; the sent-in circuit #\d+ \(0x[0-9a-f]{64}\), own circuits #(\d+) and #(\d+); the wallet was asked to switch on circuit #\2; rows: Desk circuit #\1\. Site circuit #\2\.$/,
    run: async (mutant, url) => {
      const foreign = await circuitSentIn();
      const [deskId, siteId] = await ownTapeIds();
      must(foreign.id !== deskId && foreign.id !== siteId, 'the sent-in circuit is one of the own circuits');
      await open(url);
      await reject();
      const out = await clickStep('switch-on', true);
      const tx = await lastTx();
      const asked = tx ? `the wallet was asked to switch on circuit #${BigInt('0x' + tx.data.slice(74, 138))}` : 'the wallet was asked for nothing';
      const rows = await ev(`document.getElementById('line-desk-tapeout').textContent + ' ' + document.getElementById('line-site-tapeout').textContent`);
      return `${out}; locked ${await lockedNow()}; the sent-in circuit #${foreign.id} (${foreign.hash}), own circuits #${deskId} and #${siteId}; ${asked}; rows: ${rows}`;
    },
  },
  'foreign-nand-cleared': {
    // the reverse case after step 1: storage cleared and a NAND sent in; the history is not complete, so the counts
    // lock every step; the owner's own purchase hash is pasted, the history is complete, and step 2 is sent. The
    // mutant never counts the holdings
    soft: true, mutant: 'count-never',
    caught: /^before the paste: ended in locked; eth_sendTransaction was not requested; Step 1 is not verified/,
    pass: /^before the paste: ended in locked; eth_sendTransaction was not requested; This account holds 3 NAND transistors and the saved transactions explain 0\..*; the stranger 0x[0-9a-f]{40} sent NAND id \d+ in 0x[0-9a-f]{64}; paste: paste-ok: .*; locked after the paste no; step 2: ended in done; eth_sendTransaction was requested; Circuit #\d+\..*$/,
    run: async (mutant, url) => {
      const saved = await hashes();
      must(saved.length === 1, `${saved.length} hashes saved after step 1`);
      const sent = await nandSentIn();
      await setStore(null);
      await open(url);
      let out = `before the paste: ${await clickStep('desk-tapeout', true)}; ${sent}`;
      if (mutant) return out;
      out += `; paste: ${await pasteHash(saved[0])}; locked after the paste ${await lockedNow()}`;
      return `${out}; step 2: ${await clickStep('desk-tapeout')}`;
    },
  },
  'storage-cleared-counts': {
    // the storage-cleared scenario after step 2, with the mutant that never counts the holdings: the circuit count is
    // the lock text there (another lock still holds the send)
    soft: true, mutant: 'count-never',
    caught: /^ended in locked; eth_sendTransaction was not requested; This account has sent 2 transactions and this browser knows 0\./,
    pass: /^ended in locked; eth_sendTransaction was not requested; This account holds 1 circuit of this processor and the saved transactions explain 0\..*; after pasting the tape-out hash: locked yes; after pasting the purchase hash: locked no, step 1 done$/,
    run: async (mutant, url) => {
      const saved = await hashes();
      const byKind = {};
      for (const h of saved) byKind[lower((await anvil('eth_getTransactionByHash', [h])).input).slice(0, 10)] = h;
      await setStore(null);
      await open(url);
      await reject();
      let out = await clickStep('desk-mint', true);
      if (mutant) return out;
      await pasteHash(byKind[SEL.tapeout]);
      out += `; after pasting the tape-out hash: locked ${await lockedNow()}`;
      await pasteHash(byKind[SEL.mint]);
      return `${out}; after pasting the purchase hash: locked ${await lockedNow()}, step 1 ${await ev(`document.getElementById('row-desk-mint').dataset.state`)}`;
    },
  },
  'recover-after-6-counts': {
    // the recover-after-6 scenario with the mutant that never counts the holdings: two circuits held, one explained
    ...recoverProbe(['deploy', 'handover']), mutant: 'count-never',
    caught: /^deploy: ended in locked; eth_sendTransaction was not requested; Step 1 is not verified/,
    pass: /^deploy: ended in locked; eth_sendTransaction was not requested; This account holds 2 circuits of this processor and the saved transactions explain 1\..*; handover: ended in locked; eth_sendTransaction was not requested; This account holds 2 circuits of this processor and the saved transactions explain 1\..*; the wallet was asked for nothing$/,
  },
  'stranger-opens-desk': {
    // T3: the stranger opens the desk container before step 3 is clicked: step 3 reads done and sends nothing, step 4
    // reads done from step 1 (round 6) and step 5 is asked for (the wallet refuses it). The mutant takes the opening by anyone out of the
    // verified steps
    soft: true, mutant: 'open-verified',
    // round 6: row 4 reads done from step 1, and a done row keeps showing done over a lock, so the lock is read at step 5
    caught: /; step 5: ended in locked; eth_sendTransaction was not requested; Step 3 is not verified/,
    pass: /^the stranger opened #\d+ in 0x[0-9a-f]{64}; step 3: ended in already-done; eth_sendTransaction was not requested; The container of the desk circuit #\d+ is already opened\..*; step 4: ended in already-done; eth_sendTransaction was not requested; The site transistor was bought in step 1 with the desk transistor\. Nothing was sent\.; step 5: ended in rejected; eth_sendTransaction was requested; .*; locked no$/,
    run: async (mutant, url) => {
      const [deskId] = await ownTapeIds();
      const fee = await uintAt(CFG.opener, SEL.FEE);
      const { hash } = await strangerMined(CFG.opener, callData('open', P, deskId), fee, 'the stranger opening');
      must(await boolAt(CFG.opener, callData('isOpened', P, deskId)), 'the desk container does not read as opened');
      await open(url);
      await clickStep('desk-open', true);
      let out = `the stranger opened #${deskId} in ${hash}; step 3: ${await statusOutcome()}`;
      out += `; step 4: ${await clickStep('site-mint', true)}`;
      await reject();
      out += `; step 5: ${await clickStep('site-tapeout', true)}`;
      return `${out}; locked ${await lockedNow()}`;
    },
  },
  'stranger-opens-site': {
    // T3: step 6 is sent and in flight (automine off) when the stranger opens the site container at a higher gas price;
    // one block holds both, the stranger's opening comes before the owner's, and the owner's reverts. The failed
    // halt asks for a reload; after it the reverted transaction proves nothing, the opening stands in for step 6, step 7
    // is sent and step 8 is asked for (the wallet refuses it). The mutant takes the opening by anyone out of the history
    soft: true, mutant: 'open-history',
    caught: /; step 8: ended in locked; eth_sendTransaction was not requested; This account has sent \d+ transactions and this browser knows \d+\./,
    pass: /^the owner opening 0x[0-9a-f]{64} status 0x0 and the stranger opening 0x[0-9a-f]{64} status 0x1 in block \d+, the stranger at index \d+ before the owner at index \d+; step 6: ended in failed; eth_sendTransaction was requested; Transaction 0x[0-9a-f]{64} failed on chain.*; after the reload: step 6 done: Container of #\d+ opened\.; step 7: ended in done; eth_sendTransaction was requested; .*; step 8: ended in rejected; eth_sendTransaction was requested; .*; locked no$/,
    run: async (mutant, url) => {
      const [, siteId] = await ownTapeIds();
      const fee = await uintAt(CFG.opener, SEL.FEE);
      const before = await hashes();
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdWallet = []; (() => { const b = document.getElementById('go-site-open'); b.disabled = false; b.click(); })(); true`);
        await waitFor(`document.getElementById('row-site-open').dataset.state === 'pending'`, 60000, 'the site opening did not go pending');
        const sent = (await hashes()).filter((h) => !before.includes(h));
        must(sent.length === 1, `${sent.length} new hashes saved for the pending opening`);
        const own = sent[0];
        const sh = await strangerTx(CFG.opener, callData('open', P, siteId), fee, 10n ** 12n);
        await anvil('evm_mine', []);
        await anvil('evm_setAutomine', [true]);
        const orc = await minedReceipt(own, 'the owner opening');
        const src = await minedReceipt(sh, 'the stranger opening');
        must(src.status === '0x1' && orc.status === '0x0', `the stranger opening status ${src.status}, the owner opening status ${orc.status}`);
        must(src.blockNumber === orc.blockNumber && BigInt(src.transactionIndex) < BigInt(orc.transactionIndex), 'the stranger opening is not before the owner opening in one block');
        await waitFor(`document.body.dataset.busy === '0'`, 300000, 'the step 6 click did not end');
        let out = `the owner opening ${own} status ${orc.status} and the stranger opening ${sh} status ${src.status} in block ${BigInt(src.blockNumber)}, the stranger at index ${BigInt(src.transactionIndex)} before the owner at index ${BigInt(orc.transactionIndex)}; step 6: ${await outcome('site-open')}`;
        await open(url);
        out += `; after the reload: step 6 ${await ev(`document.getElementById('row-site-open').dataset.state + ': ' + document.getElementById('line-site-open').textContent`)}`;
        out += `; step 7: ${await clickStep('site-key', true)}`;
        await reject();
        out += `; step 8: ${await clickStep('deploy', true)}`;
        return `${out}; locked ${await lockedNow()}`;
      } finally {
        await anvilRaw('anvil_dropAllTransactions', []);
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
  'deploy-body-null': {
    // F3: xlayerrpc.okx.com answers null for the body of the deploy this click sends, every time it is asked, while
    // rpc.xlayer.tech answers honestly; after the bounded retry the null is an answer (bar line 2), so the step stops
    soft: true, mutant: 'body-null',
    caught: /^ended in done; eth_sendTransaction was requested; Desk 0x[0-9a-f]{40}, read back as deployed\./,
    pass: /^ended in node-disagrees; eth_sendTransaction was requested; xlayerrpc\.okx\.com reports an answer that could not be read \(this node answers null for the body of the sent deploy\), not what the other reads gave\. Transaction 0x[0-9a-f]{64} was sent and its hash is saved\. Nothing more is sent from this page: reload it and read the chain again\./,
    run: async () => {
      const before = await hashes();
      net.edit = (m, req, json, h) => (h === OKX && m === 'eth_getTransactionByHash' && json && json.result && !before.includes(lower(String(req?.params?.[0] ?? ''))) ? { ...json, result: null } : null);
      return clickStep('deploy');
    },
  },
});
// ---- round 5 Codex pass (G1, G2): soft probes, each inside its own snapshot. The lying node is xlayerrpc.okx.com and
// rpc.xlayer.tech answers honestly; the liar answers once and then does not answer, so silence cannot give the credit
// xlayerrpc.okx.com answers null once for `method` on the transaction this click sends, then refuses every later ask
async function nullThenRefused(method, before, click) {
  const st = { nulls: 0, refused: 0 };
  const fresh = (req) => typeof req?.params?.[0] === 'string' && !before.includes(lower(req.params[0]));
  net.down = (m, req, h) => (h === OKX && m === method && st.nulls > 0 && fresh(req) ? (st.refused++, 'refused') : null);
  net.edit = (m, req, json, h) => {
    if (h !== OKX || m !== method || st.nulls > 0 || !json || !json.result || !fresh(req)) return null;
    st.nulls++;
    return { ...json, result: null };
  };
  const out = await click();
  return `${out}; null ${st.nulls}, refused ${st.refused}`;
}
Object.assign(PROBES, {
  'opening-split': {
    // G1: after step 2, in the click's refresh xlayerrpc.okx.com answers that the desk container is opened while
    // rpc.xlayer.tech answers that it is not; every later opening read to xlayerrpc.okx.com is refused, so at the send
    // it does not answer. One node lied while the other answered, so the step stops (bar line 2): every step is locked
    // and the wallet is asked for nothing. The mutant takes the lock out, and the opening is asked for
    soft: true, mutant: 'opened-split',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; forged 1, refused [1-9]\d*$/,
    pass: /^ended in locked; eth_sendTransaction was not requested; The nodes disagree on whether the container of circuit #\d+ is opened \(xlayerrpc\.okx\.com reports opened true, not what the other reads gave\), so every step is locked\. Read the chain again\.; forged 1, refused \d+$/,
    run: async () => {
      const [deskId] = await ownTapeIds();
      const data = lower(callData('isOpened', P, deskId));
      const OPENER = lower(CFG.opener);
      const st = { forged: 0, refused: 0 };
      net.down = (m, req, h) => (h === OKX && st.forged > 0 && isCall(req, data, OPENER) ? (st.refused++, 'refused') : null);
      net.edit = (m, req, json, h) => {
        if (h !== OKX || st.forged > 0 || !isCall(req, data, OPENER) || !json || !json.result) return null;
        st.forged++;
        return { ...json, result: '0x' + abi.word(1n) };
      };
      await reject();
      const out = await clickStep('desk-open', true);
      return `${out}; forged ${st.forged}, refused ${st.refused}`;
    },
  },
  'receipt-null-silent': {
    // G2: xlayerrpc.okx.com answers null for the receipt of the tape-out this click sends, then does not answer when it
    // is asked again. The null was an answer, so the node still disagrees and the step stops (bar line 2). The mutant
    // reads the null and then the silence as a node that did not answer
    soft: true, mutant: 'null-silent',
    caught: /^ended in done; eth_sendTransaction was requested; Circuit #\d+\. Checked on 1 of 2 nodes; xlayerrpc\.okx\.com did not answer\..*; null 1, refused [1-9]\d*$/,
    pass: /^ended in node-disagrees; eth_sendTransaction was requested; xlayerrpc\.okx\.com reports an answer that could not be read \(this node answered null for the receipt of the sent transaction, then did not answer\), not what the other reads gave\. Transaction 0x[0-9a-f]{64} was sent and its hash is saved\..*; null 1, refused [1-9]\d*$/,
    run: async () => nullThenRefused('eth_getTransactionReceipt', await hashes(), () => clickStep('desk-tapeout')),
  },
  'deploy-null-silent': {
    // G2: xlayerrpc.okx.com answers null for the body of the deploy this click sends, then does not answer when it is
    // asked again; the step stops (bar line 2). The mutant reads the null and then the silence as a node that did not
    // answer, and the desk is verified on rpc.xlayer.tech alone
    soft: true, mutant: 'null-silent',
    caught: /^ended in done; eth_sendTransaction was requested; Desk 0x[0-9a-f]{40}, read back as deployed\. Checked on 1 of 2 nodes; xlayerrpc\.okx\.com did not answer\..*; null 1, refused [1-9]\d*$/,
    pass: /^ended in node-disagrees; eth_sendTransaction was requested; xlayerrpc\.okx\.com reports an answer that could not be read \(this node answered null for the body of the sent deploy, then did not answer\), not what the other reads gave\. Transaction 0x[0-9a-f]{64} was sent and its hash is saved\..*; null 1, refused [1-9]\d*$/,
    run: async () => nullThenRefused('eth_getTransactionByHash', await hashes(), () => clickStep('deploy')),
  },
  'saved-body-silent': {
    // G2: after step 8, on the reload xlayerrpc.okx.com answers null for the body of the saved deploy and does not answer
    // for its receipt. The null body is an answer, so the saved transactions are not confirmed on every node and every
    // step is locked; the hand-over is clicked. The mutant asks for the receipt after the null body, so the node reads
    // as one that did not answer and rpc.xlayer.tech alone confirms the saved transactions
    soft: true, mutant: 'saved-body',
    caught: /^handover: ended in rejected; eth_sendTransaction was requested; /,
    pass: /^handover: ended in locked; eth_sendTransaction was not requested; The saved transactions could not be confirmed on every node \(xlayerrpc\.okx\.com reports an answer that could not be read \(this node answers null for this saved transaction or its receipt\)/,
    run: async (mutant, url) => {
      const dep = (await sessionTxs()).find((t) => t.to === null);
      const isDep = (req) => typeof req?.params?.[0] === 'string' && lower(req.params[0]) === dep.hash;
      net.down = (m, req, h) => (h === OKX && m === 'eth_getTransactionReceipt' && isDep(req) ? 'refused' : null);
      net.edit = (m, req, json, h) => (h === OKX && m === 'eth_getTransactionByHash' && isDep(req) && json && 'result' in json ? { ...json, result: null } : null);
      await open(url);
      await reject();
      return `handover: ${await clickStep('handover', true)}`;
    },
  },
});
// ---- round 6: T11 both NAND transistors in step 1, T13 the withdrawal rows by share (brief section 3, round 6). The
// stranger buys the rest of the NAND supply and the visitor sends a later note, each a real transaction on the fork
// inside the probe's snapshot; a lying node is xlayerrpc.okx.com or rpc.xlayer.tech as each probe says
const sel4 = (sig) => '0x' + hexOf(keccak_256(utf8(sig))).slice(0, 8);
const MINTED = sel4('minted()');
const SUPPLY_CAP = sel4('supplyCap()');
// the stranger buys every NAND transistor left under the supply cap, in one purchase at the read prices
async function buyRest() {
  const nand = await uintAt(transistors, SEL.NAND);
  const rest = (await uintAt(transistors, SUPPLY_CAP)) - (await uintAt(transistors, MINTED));
  must(rest > 0n, 'no NAND transistor is left to buy');
  const cost = rest * (await uintAt(transistors, SEL.mintPrice)) + (await uintAt(transistors, SEL.protocolFee));
  await anvil('anvil_impersonateAccount', [STRANGER]);
  await anvil('anvil_setBalance', [STRANGER, abi.toQuantity(cost + 10n ** 19n)]);
  const { hash } = await strangerMined(transistors, callData('mint', nand, rest), cost, 'the stranger buy-out');
  const minted = await uintAt(transistors, MINTED);
  const cap = await uintAt(transistors, SUPPLY_CAP);
  must(minted === cap, `${cap - minted} NAND transistors left after the buy-out`);
  return `the stranger bought ${rest} NAND transistors in ${hash}, ${minted} of ${cap} minted`;
}
// a later note from the visitor: two minutes on (the desk's rate interval is 60 s), a payload of its own (the desk
// refuses the same note twice), and the postage and the gas given to the visitor first
let laterNotes = 0;
async function laterNote() {
  laterNotes++;
  await anvil('evm_increaseTime', [abi.toQuantity(120n)]);
  await anvil('evm_mine', []);
  const acc = abi.decode.accepting(await call(W.desk, callData('accepting', W.site)));
  const note = new Uint8Array(410);
  note.set([0x54, 0x53, 0x02, 0x01]);
  note[409] = laterNotes;
  const price = await legacyPrice();
  const GAS = 700000n;
  await anvil('anvil_setBalance', [VISITOR, abi.toQuantity(acc.floor + GAS * price)]);
  const h = await anvil('eth_sendTransaction', [{ from: VISITOR, to: W.desk, data: abi.encodeSubmit(W.site, abi.ZERO32, note, SITE_KEY), value: abi.toQuantity(acc.floor), gas: abi.toQuantity(GAS), gasPrice: abi.toQuantity(price) }]);
  const rc = await minedReceipt(h, 'the later note');
  must(rc.status === '0x1', `the later note reverted on chain (status ${rc.status}, gasUsed ${rc.gasUsed})`);
  return `the visitor sent a later note in ${lower(h)}`;
}
const rowOf = (id) => ev(`document.getElementById('row-${id}').dataset.state + ': ' + document.getElementById('line-${id}').textContent`);
const enabledOf = async (id) => ((await ev(`document.getElementById('go-${id}').disabled`)) ? 'no' : 'yes');
Object.assign(PROBES, {
  't11-before': {
    // T11 before step 1: the stranger buys the rest of the NAND supply; step 1 is refused by the eth_call before the
    // wallet ("supply cap"), nothing is spent and the reason is on screen. The mutant sends no eth_call before the wallet
    soft: true, mutant: 'sim',
    caught: /; ended in rejected; eth_sendTransaction was requested; /,
    pass: /^the stranger bought \d+ NAND transistors in 0x[0-9a-f]{64}, (\d+) of \1 minted; ended in sim-refused; eth_sendTransaction was not requested; The node refused this call \(supply cap\), so nothing was sent\. Every transaction this account has sent is known here and none of them is a step that succeeded on chain, so no step of this session is done and nothing was bought\.; the owner balance unchanged yes, the owner holds 0 NAND$/,
    run: async (mutant, url) => {
      const bought = await buyRest();
      const before = await balance(OWNER);
      await open(url);
      await reject();
      const out = await clickStep('desk-mint', true);
      return `${bought}; ${out}; the owner balance unchanged ${(await balance(OWNER)) === before ? 'yes' : 'no'}, the owner holds ${await nandOf(OWNER)} NAND`;
    },
  },
  't11-after': {
    // T11 after step 1: step 1 buys both NAND transistors, the stranger then buys the rest of the supply, and steps 2 to
    // 6 go on (step 4 reads done from step 1 and sends nothing). The mutant buys one NAND transistor per circuit, so
    // step 4 buys again and is refused ("supply cap") after steps 1 to 3 were paid
    soft: true, mutant: 'per-circuit',
    caught: /; step 4: ended in sim-refused; eth_sendTransaction was not requested; The node refused this call \(supply cap\), so nothing was sent\./,
    pass: /^step 1: ended in done; eth_sendTransaction was requested; .*; the stranger bought \d+ NAND transistors in 0x[0-9a-f]{64}, (\d+) of \1 minted; step 2: ended in done; eth_sendTransaction was requested; .*; step 3: ended in done; eth_sendTransaction was requested; .*; step 4: ended in already-done; eth_sendTransaction was not requested; The site transistor was bought in step 1 with the desk transistor\. Nothing was sent\.; step 5: ended in done; eth_sendTransaction was requested; .*; step 6: ended in done; eth_sendTransaction was requested; .*; locked no$/,
    run: async () => {
      let out = `step 1: ${await clickStep('desk-mint', true)}; ${await buyRest()}`;
      for (const [n, id] of [[2, 'desk-tapeout'], [3, 'desk-open'], [4, 'site-mint'], [5, 'site-tapeout'], [6, 'site-open']]) {
        const o = await clickStep(id, true);
        out += `; step ${n}: ${o}`;
        if (!/^ended in (done|already-done);/.test(o)) break;
      }
      return `${out}; locked ${await lockedNow()}`;
    },
  },
  'units-decide': {
    // T1 with an incomplete history after step 3: storage cleared, the purchase and the desk tape-out pasted, the
    // opening left out. The purchase bought 2 NAND transistors and one is spent, so the held NAND is explained and the
    // lock is the unverified history; once the opening is pasted, step 5 is asked for (the wallet refuses it). The
    // mutant counts purchase transactions instead of units, so the held NAND reads as unexplained
    soft: true, mutant: 'units',
    caught: /^step 5: ended in locked; eth_sendTransaction was not requested; This account holds 1 NAND transistor and the saved transactions explain 0\./,
    pass: /^step 5: ended in locked; eth_sendTransaction was not requested; Step 1 is not verified from a saved transaction confirmed on every node.*; after pasting the opening: step 5: ended in rejected; eth_sendTransaction was requested; .*$/,
    run: async (mutant, url) => {
      const byKind = {};
      for (const h of await hashes()) byKind[lower((await anvil('eth_getTransactionByHash', [h])).input).slice(0, 10)] = h;
      await setStore(null);
      await open(url);
      await pasteHash(byKind[SEL.mint]);
      await pasteHash(byKind[SEL.tapeout]);
      await reject();
      const out = `step 5: ${await clickStep('site-tapeout', true)}`;
      await pasteHash(byKind[SEL.open]);
      await reject();
      return `${out}; after pasting the opening: step 5: ${await clickStep('site-tapeout', true)}`;
    },
  },
  'nand-cleared-after-5': {
    // T1 after step 5: a NAND sent in, storage cleared and every saved hash pasted back: nothing locks and no purchase is
    // planned (steps 1 and 4 read done from the two tape-outs). The mutant counts the holdings with a complete history
    soft: true, mutant: 'count-always',
    // rows 1 and 4 read done from the chain and keep showing done over a lock, so the mutant's lock is the page lock
    caught: /^the stranger 0x[0-9a-f]{40} sent NAND id \d+ in 0x[0-9a-f]{64}; (\d+) hashes pasted, \1 taken; locked after the paste yes; /,
    pass: /^the stranger 0x[0-9a-f]{40} sent NAND id \d+ in 0x[0-9a-f]{64}; (\d+) hashes pasted, \1 taken; locked after the paste no; step 1: ended in already-done; eth_sendTransaction was not requested; The desk circuit exists \(#\d+\)\. Nothing was sent\.; step 4: ended in already-done; eth_sendTransaction was not requested; The site circuit exists \(#\d+\)\. Nothing was sent\.$/,
    run: async (mutant, url) => {
      const saved = await hashes();
      const sent = await nandSentIn();
      await setStore(null);
      await open(url);
      let taken = 0;
      for (const h of saved) if ((await pasteHash(h)).startsWith('paste-ok')) taken++;
      await reject();
      let out = `${sent}; ${saved.length} hashes pasted, ${taken} taken; locked after the paste ${await lockedNow()}`;
      out += `; step 1: ${await clickStep('desk-mint', true)}; step 4: ${await clickStep('site-mint', true)}`;
      return out;
    },
  },
  'share-silent': {
    // T13 under the node rule: xlayerrpc.okx.com does not answer the share reads; a node that does not answer does not
    // block, so the row reads ready from rpc.xlayer.tech and the withdrawal goes through. The mutant blocks on a node that
    // does not answer
    soft: true, mutant: 'silent-blocks',
    caught: /^withdraw-site (unknown|locked)[^;]*; button enabled no; ended in (node-unconfirmed|locked); eth_sendTransaction was not requested; .*; refused [1-9]\d*$/,
    pass: /^withdraw-site ready: [^;]* to withdraw\.; button enabled yes; ended in done; eth_sendTransaction was requested; .* withdrawn\. .*; refused [1-9]\d*$/,
    run: async (mutant, url) => {
      const shares = [lower(callData('siteBalance', W.site)), lower(SEL.deskBalance)];
      const st = { refused: 0 };
      net.down = (m, req, h) => (h === OKX && shares.some((d) => isCall(req, d, W.desk)) ? (st.refused++, 'refused') : null);
      await open(url);
      const out = `withdraw-site ${await rowOf('withdraw-site')}; button enabled ${await enabledOf('withdraw-site')}`;
      return `${out}; ${await clickStep('withdraw-site', true)}; refused ${st.refused}`;
    },
  },
  'share-null-silent': {
    // T13 under the node rule: in the click's refresh xlayerrpc.okx.com answers null for the site share, then does not
    // answer when it is asked again. The null was an answer, so the nodes disagree and the withdrawal stops (bar line
    // 2). The mutant takes out the stop on a share the nodes disagreed on, so the second ask reads as silence
    soft: true, mutant: 'share-split',
    caught: /^ended in rejected; eth_sendTransaction was requested; .*; null 1, refused [1-9]\d*$/,
    pass: /^ended in node-disagrees; eth_sendTransaction was not requested; The nodes disagree on this share \(xlayerrpc\.okx\.com reports an answer that could not be read .*\)\. Nothing was sent\..*; null 1, refused \d+$/,
    run: async () => {
      const data = lower(callData('siteBalance', W.site));
      const st = { nulls: 0, refused: 0 };
      net.down = (m, req, h) => (h === OKX && st.nulls > 0 && isCall(req, data, W.desk) ? (st.refused++, 'refused') : null);
      net.edit = (m, req, json, h) => {
        if (h !== OKX || st.nulls > 0 || !isCall(req, data, W.desk) || !json || !json.result) return null;
        st.nulls++;
        return { ...json, result: null };
      };
      await reject();
      const out = await clickStep('withdraw-site', true);
      return `${out}; null ${st.nulls}, refused ${st.refused}`;
    },
  },
  't13-tokens': {
    // T13 with tokens: after steps 14 and 15 the visitor sends a later note and the stranger sends a NAND in; the
    // withdrawal rows read ready from their shares and go through from the same profile; then storage is cleared and
    // every saved hash is pasted back: nothing locks and both rows read done. The mutant decides a row from the saved
    // withdrawal before the share
    soft: true, mutant: 'share-first',
    caught: /^the visitor sent a later note in 0x[0-9a-f]{64}; .*; withdraw-site done: [^;]*; button enabled no$/,
    pass: /^the visitor sent a later note in 0x[0-9a-f]{64}; the stranger 0x[0-9a-f]{40} sent NAND id \d+ in 0x[0-9a-f]{64}; withdraw-site ready: [^;]* to withdraw\.; button enabled yes; step 14: ended in done; eth_sendTransaction was requested; .*; step 15: ended in done; eth_sendTransaction was requested; .*; (\d+) hashes pasted, \1 taken; locked no; withdraw-site done: Withdrawn in 0x[0-9a-f]{64}\., withdraw-desk done: Withdrawn in 0x[0-9a-f]{64}\.$/,
    run: async (mutant, url) => {
      let out = `${await laterNote()}; ${await nandSentIn()}`;
      await open(url);
      const enabled = await enabledOf('withdraw-site');
      out += `; withdraw-site ${await rowOf('withdraw-site')}; button enabled ${enabled}`;
      if (enabled !== 'yes') return out;
      out += `; step 14: ${await clickStep('withdraw-site')}; step 15: ${await clickStep('withdraw-desk')}`;
      const saved = await hashes();
      await setStore(null);
      await open(url);
      let taken = 0;
      for (const h of saved) if ((await pasteHash(h)).startsWith('paste-ok')) taken++;
      return `${out}; ${saved.length} hashes pasted, ${taken} taken; locked ${await lockedNow()}; withdraw-site ${await rowOf('withdraw-site')}, withdraw-desk ${await rowOf('withdraw-desk')}`;
    },
  },
  'share-disagree': {
    // T13 under the node rule: after the withdrawals a later note; rpc.xlayer.tech answers the site share as 0 while
    // xlayerrpc.okx.com answers the real share. The nodes disagree, so the row says so and the withdrawal stops; the
    // row never reads done. The mutant reads the share from one host, so the row reads done
    soft: true, mutant: 'share-nodes',
    caught: /^the visitor sent a later note in 0x[0-9a-f]{64}; withdraw-site done: [^;]*; button enabled no; /,
    pass: /^the visitor sent a later note in 0x[0-9a-f]{64}; withdraw-site node-disagrees: The nodes disagree on this share \(xlayerrpc\.okx\.com reports share \d+, not what the other reads gave\)\. Read the chain again\.; button enabled no; ended in node-disagrees; eth_sendTransaction was not requested; The nodes disagree on this share .*; forged [1-9]\d*$/,
    run: async (mutant, url) => {
      let out = await laterNote();
      const data = lower(callData('siteBalance', W.site));
      const st = { forged: 0 };
      net.edit = (m, req, json, h) => (h === XL && isCall(req, data, W.desk) && json && json.result ? (st.forged++, { ...json, result: '0x' + abi.word(0n) }) : null);
      await open(url);
      out += `; withdraw-site ${await rowOf('withdraw-site')}; button enabled ${await enabledOf('withdraw-site')}`;
      await reject();
      return `${out}; ${await clickStep('withdraw-site', true)}; forged ${st.forged}`;
    },
  },
  'later-free': {
    // T13 and session 2: a later note after steps 14 and 15 makes both shares ready again, and the name and a file chunk
    // still go: nothing waits on the withdrawal rows. The mutant puts the withdrawal rows before the name and the files
    soft: true, mutant: 'later-wait',
    caught: /; bind: ended in locked; eth_sendTransaction was not requested; Step 14 is not verified/,
    pass: /^the visitor sent a later note in 0x[0-9a-f]{64}; withdraw-site ready, withdraw-desk ready; bind: ended in done; eth_sendTransaction was requested; .*; file: ended in rejected; eth_sendTransaction was requested; .*$/,
    run: async (mutant, url) => {
      let out = await laterNote();
      await open(url);
      out += `; withdraw-site ${await ev(`document.getElementById('row-withdraw-site').dataset.state`)}, withdraw-desk ${await ev(`document.getElementById('row-withdraw-desk').dataset.state`)}`;
      const b = await clickStep('bind', true);
      out += `; bind: ${b}`;
      if (!/^ended in done;/.test(b)) return out;
      await pickFile(FILE_A);
      await reject();
      return `${out}; file: ${await clickStep('file', true)}`;
    },
  },
  // ---- round 6b: a failed step 1 (H1) and a pending withdrawal, soft probes, each inside its own snapshot
  'step1-reverted': {
    // H1: the owner's mint(NAND, 2) is sent while anvil mines nothing; the stranger's buy-out of the rest of the supply,
    // priced above it, is mined ahead of it in the same block, so the purchase reverts "supply cap". The page halts on
    // the failed receipt; after a reload the history is complete with the reverted purchase skipped, row 1 reads ready,
    // its next eth_call is refused, nothing is held and the owner paid the reverted gas alone. The mutant counts a
    // failed transaction as its step (the ok filter of okTxs taken out), so row 1 reads done
    soft: true, mutant: 'ok-filter',
    caught: /; after the reload: 1 hash saved, locked (yes|no), row 1 done: /,
    pass: /^the owner's purchase (0x[0-9a-f]{64}) in block (\d+) at index \d+ \(status 0x0\); the stranger's buy-out of \d+ NAND transistors 0x[0-9a-f]{64} in block \2 at index \d+ \(status 0x1\), the buy-out ahead; (\d+) of \3 minted; step 1: ended in failed; eth_sendTransaction was requested; Transaction \1 failed on chain in block \2\. Its gas was spent and its value came back\. The flow stops here; read the chain again before deciding\.; after the reload: 1 hash saved, locked no, row 1 ready: ; step 1: ended in sim-refused; eth_sendTransaction was not requested; The node refused this call \(supply cap\), so nothing was sent\. Every transaction this account has sent is known here and none of them is a step that succeeded on chain, so no step of this session is done and nothing was bought\.; the owner holds 0 NAND and 0 circuits; the owner balance fell by (\d+) wei, the gas of the reverted purchase \4 wei$/,
    run: async (mutant, url) => {
      const nand = await uintAt(transistors, SEL.NAND);
      const before = await balance(OWNER);
      must((await hashes()).length === 0, 'the probe starts with saved hashes');
      await anvil('anvil_impersonateAccount', [STRANGER]);
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdWallet = []; (() => { const b = document.getElementById('go-desk-mint'); b.disabled = false; b.click(); })(); true`);
        await waitFor(`document.getElementById('row-desk-mint').dataset.state === 'pending'`, 60000, 'the purchase did not go pending');
        const sent = await hashes();
        must(sent.length === 1, `${sent.length} hashes saved for the pending purchase`);
        const own = sent[0];
        const body = await anvil('eth_getTransactionByHash', [own]);
        must(body && !body.blockNumber, `the purchase ${own} is not pending in the pool`);
        // the buy-out is priced above the purchase, so anvil (transactions ordered by fees) mines it ahead
        const price = BigInt(body.maxFeePerGas ?? body.gasPrice) * 2n + 10n ** 9n;
        const rest = (await uintAt(transistors, SUPPLY_CAP)) - (await uintAt(transistors, MINTED));
        must(rest > 2n, `${rest} NAND transistors left before the buy-out`);
        const cost = rest * (await uintAt(transistors, SEL.mintPrice)) + (await uintAt(transistors, SEL.protocolFee));
        await anvil('anvil_setBalance', [STRANGER, abi.toQuantity(cost + 1500000n * price + 10n ** 19n)]);
        const buy = await strangerTx(transistors, callData('mint', nand, rest), cost, price);
        await anvil('evm_mine', []);
        const orc = await anvil('eth_getTransactionReceipt', [own]);
        const brc = await anvil('eth_getTransactionReceipt', [buy]);
        must(orc && brc, `after one evm_mine: purchase receipt ${orc ? 'yes' : 'none (unknown)'}, buy-out receipt ${brc ? 'yes' : 'none (unknown)'}`);
        await anvil('evm_setAutomine', [true]);
        const ob = BigInt(orc.blockNumber);
        const bb = BigInt(brc.blockNumber);
        const oi = BigInt(orc.transactionIndex);
        const bi = BigInt(brc.transactionIndex);
        const ahead = bb === ob && bi < oi;
        let out = `the owner's purchase ${own} in block ${ob} at index ${oi} (status ${orc.status}); the stranger's buy-out of ${rest} NAND transistors ${buy} in block ${bb} at index ${bi} (status ${brc.status}), the buy-out ${ahead ? 'ahead' : 'not ahead'}; ${await uintAt(transistors, MINTED)} of ${await uintAt(transistors, SUPPLY_CAP)} minted`;
        must(ahead, `anvil did not mine the buy-out ahead of the purchase in one block: ${out}`);
        await waitFor(`document.body.dataset.busy === '0' && document.getElementById('row-desk-mint').dataset.state !== 'pending'`, 120000, 'the purchase click did not end');
        out += `; step 1: ${await outcome('desk-mint')}`;
        await open(url);
        const saved = await hashes();
        out += `; after the reload: ${saved.length} hash${saved.length === 1 ? '' : 'es'} saved, locked ${await lockedNow()}, row 1 ${await rowOf('desk-mint')}`;
        await reject();
        out += `; step 1: ${await clickStep('desk-mint', true)}`;
        const circuits = await uintAt(P, callData('balanceOf721', OWNER));
        const fell = before - (await balance(OWNER));
        const gas = BigInt(orc.gasUsed) * BigInt(orc.effectiveGasPrice) + (orc.l1Fee ? BigInt(orc.l1Fee) : 0n);
        return `${out}; the owner holds ${await nandOf(OWNER)} NAND and ${circuits} circuits; the owner balance fell by ${fell} wei, the gas of the reverted purchase ${gas} wei`;
      } finally {
        await anvilRaw('anvil_dropAllTransactions', []);
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
  'withdraw-pending': {
    // a withdrawal sent and not yet mined, then a reload: a click on the same withdrawal row ends pending-blocks and the
    // wallet is not asked; once it is mined the row reads done. The mutant (the one reload-pending catches) takes out
    // the block of a pending saved transaction, so the click after the reload asks the wallet for a second withdrawal
    soft: true, mutant: 'pending',
    caught: /^withdrawal 0x[0-9a-f]{64} pending; after the reload: withdraw-site pending; ended in rejected; eth_sendTransaction was requested; /,
    pass: /^withdrawal (0x[0-9a-f]{64}) pending; after the reload: withdraw-site pending; ended in pending-blocks; eth_sendTransaction was not requested; Transaction \1 is still pending\. No step is sent while a saved transaction is pending\. Wait for it, then read the chain again\.; after mining: withdraw-site done: Withdrawn in \1\.$/,
    run: async (mutant, url) => {
      const before = await hashes();
      await anvil('evm_setAutomine', [false]);
      try {
        await ev(`window.__fdWallet = []; (() => { const b = document.getElementById('go-withdraw-site'); b.disabled = false; b.click(); })(); true`);
        await waitFor(`document.getElementById('row-withdraw-site').dataset.state === 'pending'`, 60000, 'the withdrawal did not go pending');
        const sent = (await hashes()).filter((h) => !before.includes(h));
        must(sent.length === 1, `${sent.length} new hashes saved for the pending withdrawal`);
        await open(url);
        const row = await ev(`document.getElementById('row-withdraw-site').dataset.state`);
        await reject();
        const out = `withdrawal ${sent[0]} pending; after the reload: withdraw-site ${row}; ${await clickStep('withdraw-site', true)}`;
        if (mutant) {
          // the pending withdrawal of the mutant run leaves the pool before the snapshot is reverted
          const drop = await anvilRaw('anvil_dropTransaction', [sent[0]]);
          if (drop.error) await anvil('anvil_dropAllTransactions', []);
          return out;
        }
        await anvil('evm_setAutomine', [true]);
        await anvil('evm_mine', []);
        await open(url);
        return `${out}; after mining: withdraw-site ${await rowOf('withdraw-site')}`;
      } finally {
        await anvil('evm_setAutomine', [true]);
      }
    },
  },
});
// the impersonation is node state, not chain state; it is set again after every revert in case a revert drops it
const reimpersonate = async () => {
  for (const a of [OWNER, VISITOR]) await anvil('anvil_impersonateAccount', [a]);
};
const probeLog = [];
async function probe(name) {
  const p = PROBES[name];
  return check(`probe ${name}`, async () => {
    must(mutantIds.includes(p.mutant), `no mutant build ${p.mutant} in ${MUTANTS}`);
    const store = await getStore();
    // red: the mutant, inside a snapshot
    const snap = await anvil('evm_snapshot', []);
    let red;
    try {
      await open(`/m/${p.mutant}`);
      red = await p.run(true, `/m/${p.mutant}`);
    } finally {
      resetNet();
      await anvil('evm_setAutomine', [true]);
      await anvil('evm_revert', [snap]);
      await reimpersonate();
      await ev(`document.body && (document.body.dataset.ready = "old"); true`).catch(() => {});
      await s('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
      await waitFor(`document.body && document.body.dataset.ready === '1'`, 60000, 'console did not reload');
      await setStore(store);
    }
    must(!p.pass.test(red), `mutant ${p.mutant} passes probe ${name}: the probe does not bite (${red})`);
    must(p.caught.test(red), `mutant ${p.mutant} failed probe ${name}, but not as expected (${p.caught}): ${red}`);
    log(`MUTANT ${p.mutant} caught by probe ${name}: ${red}`);
    probeLog.push({ probe: name, mutant: p.mutant, red });
    // green: the real console
    const snap2 = p.keep ? null : await anvil('evm_snapshot', []);
    let green;
    try {
      await open('/');
      green = await p.run(false, '/');
    } finally {
      resetNet();
      await ev(`window.__fdRejectSend = false; window.__fdAddWei = 0; window.__fdSwapCtor = false; true`).catch(() => {});
      if (!p.keep) {
        await anvil('evm_revert', [snap2]);
        await reimpersonate();
        await setStore(store);
      }
      await open('/');
    }
    must(p.pass.test(green), `${name} on the real console: ${green}`);
    probeLog[probeLog.length - 1].green = green;
    return green;
  }, Boolean(p.soft));
}

// ------------------------------------------------------------------ session 1

const T0 = Date.now();
await check('setup: fork, accounts, cap', async () => {
  const client = await anvil('web3_clientVersion');
  const chain = await anvil('eth_chainId');
  const bn = BigInt(await anvil('eth_blockNumber'));
  must(lower(client).startsWith('anvil') && chain === '0xc4', `not the anvil fork of chain 196: ${client} ${chain}`);
  must(bn === BigInt(S1.forkBlock), `fork at block ${bn}, session1.json at ${S1.forkBlock}`);
  for (const a of [OWNER, VISITOR]) must((await anvil('eth_getCode', [a, 'latest'])) === '0x', `${a} has code`);
  await anvil('anvil_setBalance', [OWNER, abi.toQuantity(CAP)]);
  await anvil('anvil_setBalance', [VISITOR, '0x0']);
  await anvil('evm_mine', []);
  await anvil('anvil_impersonateAccount', [OWNER]);
  await anvil('anvil_impersonateAccount', [VISITOR]);
  must((await balance(OWNER)) === CAP, 'owner balance is not the cap');
  transistors = await addrAt(P, SEL.transistors);
  must(lower(S1.processor) === P && lower(S1.transistors) === transistors, 'session1.json names another processor');
  return `anvil ${client}, chain 196 at block ${bn}; owner ${OWNER} (keccak of a public label, impersonated, no key) funded with exactly ${CAP} wei (0.35 OKB), no code; visitor ${VISITOR} at 0; site key ${SITE_KEY} (throwaway, from a public label); console build ${PAGE} with creation code keccak ${CFG.creationKeccak}; ${mutantIds.length} mutant builds`;
});
await check('console starts and reads the fees', async () => {
  await open('/');
  await shot('s1-start');
  const fees = await ev(`document.getElementById('amt-desk-mint').textContent + ' | ' + document.getElementById('amt-desk-tapeout').textContent + ' | ' + document.getElementById('amt-desk-open').textContent`);
  // round 6: step 1 buys both NAND transistors, 2 x mintPriceWei + protocolFeeWei = 2 x transistorCostWei - protocolFeeWei
  const step1 = 2n * BigInt(S1.mintPriceWei) + BigInt(S1.protocolFeeWei);
  must(step1 === 2n * BigInt(S1.transistorCostWei) - BigInt(S1.protocolFeeWei), `session1.json: 2 x mintPriceWei + protocolFeeWei is ${step1}, not 2 x transistorCostWei - protocolFeeWei`);
  must(fees.includes(`(${step1} wei)`) && fees.includes(`(${S1.tapeoutFeeWei} wei)`) && fees.includes(`(${S1.openFeeWei} wei)`), `amounts on screen ${fees}`);
  return `amounts on screen equal session1.json (step 1 = 2 x mintPriceWei ${S1.mintPriceWei} + protocolFeeWei ${S1.protocolFeeWei} = ${step1} wei): ${fees}`;
});
// round 3: the build fingerprint on screen is the sha256 of the configuration and of the code block of this build file,
// so sessions 2 and 3 can open the file session 1 used
await check('build fingerprint on screen equals the build file', async () => {
  const conf = /<script type="application\/json" id="fd-config">([\s\S]*?)<\/script>/.exec(pageHtml);
  const gz = /id="fd-code" data-gzip-sha256="([0-9a-f]{64})"/.exec(pageHtml);
  must(conf && gz, 'the build file has no configuration or code block');
  const want = `configuration sha256 ${sha256Hex(utf8(conf[1]))}, code block sha256 ${gz[1]}`;
  const foot = await ev(`document.getElementById('foot-addresses').textContent`);
  must(foot.includes(want), `the foot reads ${foot.slice(-300)}; the build file gives ${want}`);
  return want;
});

// step 1 and its probes
for (const n of ['fee-one-wei-over', 'node-fee-forged', 'node-unreadable', 'node-revert', 'node-disagree-silent', 'node-all-silent']) await probe(n);
for (const n of ['node-nand-forged', 'click-during-connect', 'storage-write-fails']) await probe(n);
await probe('nand-sent-before-1'); // round 5 T1: a NAND sent in before step 1
await probe('t11-before'); // round 6 T11: the rest of the NAND supply bought before step 1
await probe('t11-after'); // round 6 T11: the rest of the NAND supply bought right after step 1, steps 2 to 6 go on
await probe('step1-reverted'); // round 6b H1: a buy-out mined ahead of step 1 in its block, step 1 reverts
await probe('node-one-silent'); // this is step 1 itself, with one node not answering
await check('step 1 desk-mint', async () => {
  must((await uintAt(transistors, callData('balanceOf1155', OWNER, 0n))) === 2n, 'the owner does not hold two NAND');
  must((await uintAt(transistors, callData('owed', OWNER))) === 0n, 'owed(owner) is not 0: the payment was not exact');
  return 'the owner holds two NAND transistors from one purchase, owed(owner) 0 (exact payment)';
});
await probe('second-click-mint');
await probe('foreign-nand-cleared'); // round 5: storage cleared and a NAND sent in
// step 2
await probe('sim-refused');
await probe('receipt-forged-once');
await probe('receipt-null-fresh');
await probe('receipt-null-silent'); // round 5 G2: a null fresh receipt, then no answer
// round 4: a node disagreement after a send says the transaction was sent and its hash is saved, never "nothing was sent"
await check('after a send, a node disagreement says the transaction was sent', async () => {
  const e = probeLog.find((x) => x.probe === 'receipt-null-fresh');
  must(e && e.green, 'probe receipt-null-fresh has no green line');
  must(!/nothing was sent/i.test(e.green), `the text after the send says nothing was sent: ${e.green}`);
  must(/Transaction 0x[0-9a-f]{64} was sent and its hash is saved\. Nothing more is sent from this page: reload it and read the chain again/.test(e.green), `the text after the send does not say it was sent: ${e.green}`);
  return e.green;
}, true);
await probe('pending-nonce-forged');
await doStep('desk-tapeout');
await probe('storage-cleared');
await probe('storage-cleared-counts');
await probe('gate-facts-one-host');
// step 3, after the wallet account and network are switched during a click
await probe('wallet-account-changed');
await probe('wallet-chain-changed');
await probe('stranger-opens-desk'); // round 5 T3: the desk container opened by another account
await probe('opening-split'); // round 5 G1: the nodes disagree on the desk opening in the refresh
await doStep('desk-open');
await probe('second-click-open');
await probe('units-decide'); // round 6 T1: storage cleared after step 3, the held NAND counted by units
await probe('cancel-exit'); // round 4: a stuck step 5 (round 6), a wallet cancel at its nonce, the cancel pasted, step 5 sent
await probe('nand-sent-between-3-4'); // round 5 T1: a NAND sent in between steps 3 and 5
// steps 4 and 5: step 4 reads done from step 1 and sends nothing (round 6)
await check('step 4 site-mint reads done from step 1 and sends nothing', async () => {
  await open('/');
  const before = (await hashes()).length;
  const row = await ev(`document.getElementById('row-site-mint').dataset.state`);
  must(row === 'done', `row 4 reads ${row} before the click`);
  const out = await clickStep('site-mint', true);
  must(/^ended in already-done; eth_sendTransaction was not requested; The site transistor was bought in step 1 with the desk transistor\. Nothing was sent\.$/.test(out), out);
  const saved = (await hashes()).length;
  must(saved === before, `${saved - before} hashes saved by row 4`);
  must((await nandOf(OWNER)) === 1n, 'the owner does not hold the NAND for the site circuit');
  return `row 4 done before the click; ${out}; no hash saved; the owner holds 1 NAND for step 5`;
});
await probe('reload-pending'); // this is step 5 itself, sent, reloaded while pending, then mined
await probe('nand-cleared-after-5'); // round 6 T1: a NAND sent in, storage cleared after step 5, every hash pasted
await probe('stranger-opens-site'); // round 5 T3: the site container opened by another account while step 6 is in flight
await doStep('site-open');
await probe('recover-after-6');
await probe('recover-after-6-counts');
await doStep('site-key');
// step 8
await probe('ctor-swap');
await probe('deploy-body-null'); // round 5 F3: a null deploy body after the retry
await probe('deploy-null-silent'); // round 5 G2: a null deploy body, then no answer
await doStep('deploy');
// round 3: the hand-over tie checked on the journey's own deploy
await check('deploy address: receipt, console address function and cast compute-address agree', async () => {
  const dep = (await sessionTxs()).find((t) => t.to === null);
  const nonce = BigInt(dep.tx.nonce);
  const got = lower(dep.rc.contractAddress);
  const r = spawnSync('cast', ['compute-address', OWNER, '--nonce', String(nonce)], { encoding: 'utf8' });
  const m = /0x[0-9a-fA-F]{40}/.exec(String(r.stdout));
  must(r.status === 0 && m, `cast compute-address failed: ${r.status} ${r.stdout} ${r.stderr}`);
  must(lower(m[0]) === got, `cast computes ${m[0]} for nonce ${nonce}, the receipt names ${got}`);
  must(createAddress(OWNER, nonce) === got, `the console computes ${createAddress(OWNER, nonce)} for nonce ${nonce}, the receipt names ${got}`);
  return `deploy ${dep.hash} at nonce ${nonce}: the receipt, createAddress and cast compute-address all give ${got}`;
});
await probe('deploy-receipt-forged');
await probe('deploy-receipt-null');
await probe('saved-body-silent'); // round 5 G2: a null saved body, then no answer for its receipt
await probe('desk-readback-disagrees');
await probe('desk-twin-silent');
await doStep('handover');
await probe('recover-after-9');
await probe('circuit-sent-in'); // round 5 T2: a circuit sent in after step 9
await doStep('switch-on');
await probe('switch-on-again');
await probe('consent-elsewhere');
await doStep('consent');
await probe('consent-hash-lost');
await probe('fund-visitor-held');
await probe('fund-endpoint-forged');
await probe('fund-elsewhere');
await doStep('fund');

// the session's transactions as the chain has them
async function sessionTxs() {
  const out = [];
  for (const h of await hashes()) {
    const tx = await anvil('eth_getTransactionByHash', [h]);
    const rc = await anvil('eth_getTransactionReceipt', [h]);
    // a saved hash without a receipt is unknown here, never a revert
    if (!tx || !rc) throw new Error(`saved hash ${h}: ${tx ? 'no receipt (unknown)' : 'not known to anvil (unknown)'}`);
    out.push({ hash: h, tx, rc, to: tx.to ? lower(tx.to) : null, sel: lower(tx.input).slice(0, 10), value: BigInt(tx.value), gas: BigInt(rc.gasUsed), cost: BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice), block: BigInt(rc.blockNumber) });
  }
  return out.sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0));
}
const W = {};
await check('step 13 note from the visitor (harness)', async () => {
  const txs = await sessionTxs();
  const dep = txs.find((t) => t.to === null);
  W.desk = lower(dep.rc.contractAddress);
  const tapes = txs.filter((t) => t.sel === SEL.tapeout);
  W.deskId = mintedTokenIds(tapes[0].rc, P, OWNER)[0];
  W.siteId = mintedTokenIds(tapes[1].rc, P, OWNER)[0];
  W.siteContainer = await addrAt(CFG.hub, callData('accountOf', P, W.siteId));
  W.site = lower(abi.decode.bytes32(await call(CFG.hub, callData('endpointOf', W.siteContainer))));
  const acc = abi.decode.accepting(await call(W.desk, callData('accepting', W.site)));
  must(acc.ok && lower(acc.key) === SITE_KEY, `the desk does not accept for the site: ${JSON.stringify(acc, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
  const count0 = await uintAt(CFG.hub, callData('inboxCount', W.site));
  const note = new Uint8Array(410);
  note.set([0x54, 0x53, 0x02, 0x01]);
  // the visitor holds exactly the 3 x postage the console sent: the note carries its own gas limit and gas price,
  // and they must fit what is left after the postage
  const vBal = await balance(VISITOR);
  const vNonce = BigInt(await anvil('eth_getTransactionCount', [VISITOR, 'latest']));
  const price = await legacyPrice();
  const GAS = 700000n;
  must(acc.floor + GAS * price <= vBal, `the visitor holds ${vBal} wei, less than the postage ${acc.floor} plus ${GAS} gas at ${price} wei`);
  const h = await anvil('eth_sendTransaction', [{ from: VISITOR, to: W.desk, data: abi.encodeSubmit(W.site, abi.ZERO32, note, SITE_KEY), value: abi.toQuantity(acc.floor), gas: abi.toQuantity(GAS), gasPrice: abi.toQuantity(price) }]);
  const rc = await minedReceipt(h, 'the note');
  must(rc.status === '0x1', `the note reverted on chain (status ${rc.status}, gasUsed ${rc.gasUsed})`);
  must((await uintAt(CFG.hub, callData('inboxCount', W.site))) === count0 + 1n, 'the note is not in the site inbox');
  W.note = { hash: h, gas: BigInt(rc.gasUsed), floor: acc.floor };
  await open('/');
  const row = await ev(`document.getElementById('row-note').dataset.state + ': ' + document.getElementById('line-note').textContent`);
  must(row.startsWith('done'), `console row 13 ${row}`);
  return `visitor (balance ${vBal} wei, nonce ${vNonce}) sent desk.submit (410-byte note, postage ${acc.floor} wei, gas limit ${GAS} at ${price} wei) in ${h}, gasUsed ${rc.gasUsed}, visitor keeps ${await balance(VISITOR)} wei; site inbox ${count0} -> ${count0 + 1n}; console row 13 ${row}`;
});
await probe('withdraw-endpoint-forged');
await probe('share-silent'); // round 6 T13: one node does not answer the share reads
await probe('share-null-silent'); // round 6 T13: a null share, then no answer
await probe('withdraw-pending'); // round 6b: a pending withdrawal blocks a second send of its row
await doStep('withdraw-site');
await doStep('withdraw-desk');

await check('session 1: fee fields equal session1.json', async () => {
  const txs = await sessionTxs();
  const mints = txs.filter((t) => t.to === transistors && t.sel === SEL.mint);
  const tapes = txs.filter((t) => t.to === P && t.sel === SEL.tapeout);
  const opens = txs.filter((t) => t.to === CFG.opener && t.sel === SEL.open);
  must(mints.length === 1 && tapes.length === 2 && opens.length === 2, `${mints.length} mints, ${tapes.length} tape-outs, ${opens.length} openings`);
  // round 6: the rehearsal buys one NAND per circuit (two protocol fees); the console buys both in step 1 (one fee)
  const step1 = 2n * BigInt(S1.mintPriceWei) + BigInt(S1.protocolFeeWei);
  must(lower(mints[0].tx.input) === lower(callData('mint', 0n, 2n)), `step 1 calldata ${mints[0].tx.input} is not mint(NAND, 2)`);
  must(mints[0].value === step1, `step 1 value ${mints[0].value}, 2 x mintPriceWei + protocolFeeWei ${step1}`);
  for (const t of tapes) must(t.value === BigInt(S1.tapeoutFeeWei), `tape-out value ${t.value}, tapeoutFeeWei ${S1.tapeoutFeeWei}`);
  for (const t of opens) must(t.value === BigInt(S1.openFeeWei), `opening value ${t.value}, openFeeWei ${S1.openFeeWei}`);
  const fees = [...mints, ...tapes, ...opens].reduce((a, t) => a + t.value, 0n);
  const want = BigInt(S1.feesTwoCircuitsWei) - BigInt(S1.protocolFeeWei);
  must(fees === want, `fees ${fees}, feesTwoCircuitsWei - protocolFeeWei ${want}`);
  return `step 1 mint(NAND, 2) value ${step1} = 2 x mintPriceWei ${S1.mintPriceWei} + protocolFeeWei ${S1.protocolFeeWei}; tapeoutFeeWei ${S1.tapeoutFeeWei} (2), openFeeWei ${S1.openFeeWei} (2); console fees ${fees} = feesTwoCircuitsWei ${S1.feesTwoCircuitsWei} - protocolFeeWei = sum of the five values sent`;
});
await check('session 1: 14 transactions (13 console, 1 harness)', async () => {
  const txs = await sessionTxs();
  must(txs.every((t) => t.rc.status === '0x1' && lower(t.tx.from) === OWNER), 'a saved transaction failed or is not from the owner');
  const kinds = txs.map((t) => (t.to === null ? 'deploy' : t.tx.input === '0x' ? 'fund' : t.sel));
  must(txs.length === 13, `${txs.length} console transactions saved: ${kinds.join(' ')}`);
  // round 6: one purchase in step 1, so the journey sends one transaction fewer than the rehearsal
  must(txs.length + 1 === Number(S1.transactions) - 1, `13 + 1 is not session1.json transactions ${S1.transactions} - 1`);
  return `13 console transactions (${kinds.join(' ')}) plus the visitor's note = ${txs.length + 1} = session1.json transactions ${S1.transactions} - 1 (one purchase in step 1)`;
});
let realGas = '';
await check('session 1: real gas within the rehearsal allowance', async () => {
  const txs = await sessionTxs();
  const total = txs.reduce((a, t) => a + t.gas, 0n) + W.note.gas;
  const dep = txs.find((t) => t.to === null);
  must(total <= BigInt(S1.gasAllowed), `total gasUsed ${total} over gasAllowed ${S1.gasAllowed}`);
  must(dep.gas <= BigInt(S1.deployGasAllowed), `deploy gasUsed ${dep.gas} over deployGasAllowed ${S1.deployGasAllowed}`);
  for (const t of txs) log(`gas ${t.to === null ? 'deploy' : t.tx.input === '0x' ? 'fund' : t.sel} ${t.hash}: gasUsed ${t.gas}, ceiling in the console config ${t.to === null ? CFG.gas.deploy : ''}`);
  realGas = `total gasUsed ${total} for ${txs.length + 1} transactions (allowance ${S1.gasAllowed}); deploy ${dep.gas} (allowance ${S1.deployGasAllowed}); per step ${txs.map((t) => t.gas).join(', ')}, note ${W.note.gas}`;
  return realGas;
});
await check('session 1: deploy input is the forge creation code and cast abi-encode of the arguments', async () => {
  const txs = await sessionTxs();
  const dep = txs.find((t) => t.to === null);
  const code = ARTIFACT.bytecode.object;
  must(CFG.creationCode === code, 'the console build carries another creation code than the forge artifact');
  const k = '0x' + hexOf(keccak_256(bytesOf(code)));
  must(k === CFG.creationKeccak, `creation keccak ${k}, build ${CFG.creationKeccak}`);
  const enc = spawnSync('cast', ['abi-encode', 'constructor(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,bytes32)', CFG.hub, OWNER, P, String(W.deskId), '2000', '500000000000000', '60', String(CFG.codeRule.length), String(CFG.codeRule.prefixLength), CFG.codeRule.prefix], { encoding: 'utf8' });
  must(enc.status === 0, `cast abi-encode failed: ${enc.stderr}`);
  must(lower(dep.tx.input) === code + enc.stdout.trim().slice(2), 'the deploy input is not creationCode followed by cast abi-encode of the arguments');
  return `deploy input (${(dep.tx.input.length - 2) / 2} bytes) = forge creation code (keccak ${k}) + cast abi-encode(hub, owner, processor, ${W.deskId}, 2000, 500000000000000, 60, ${CFG.codeRule.length}, ${CFG.codeRule.prefixLength}, ${CFG.codeRule.prefix})`;
});
await check('session 1: the owner balance is the cap less what the chain says left it', async () => {
  const txs = await sessionTxs();
  let got = 0n;
  for (const t of txs) {
    if (t.sel === SEL.withdrawSite || t.sel === SEL.withdrawDesk) {
      for (const l of t.rc.logs) if (lower(l.address) === W.desk) got += BigInt('0x' + l.data.slice(-64));
    }
  }
  const spent = txs.reduce((a, t) => a + t.value + t.cost, 0n);
  const now = await balance(OWNER);
  must(now === CAP - spent + got, `owner balance ${now}, expected ${CAP} - ${spent} + ${got}`);
  must((await balance(W.desk)) === 0n, 'the desk still holds OKB');
  const vis = await balance(VISITOR);
  return `owner ${now} wei = cap ${CAP} - values and gas ${spent} + withdrawn ${got}; desk balance 0; visitor keeps ${vis} wei; desk holds circuit #${W.deskId}: ${(await addrAt(P, callData('ownerOf', W.deskId))) === W.desk}`;
});
await check('session 1 screen', async () => {
  await open('/');
  const states = await ev(`[...document.querySelectorAll('#steps > li')].map((li) => li.id.slice(4) + ' ' + li.dataset.state).join(', ')`);
  const notDone = states.split(', ').filter((x) => !x.endsWith(' done'));
  must(states.split(', ').length === 15 && !notDone.length, `rows not done: ${notDone.join(', ')}`);
  await shot('s1-done');
  return states;
});
await probe('t13-tokens'); // round 6 T13: a later note and a NAND sent in after steps 14 and 15
await probe('share-disagree'); // round 6 T13: the nodes disagree on the site share after a later note

// ------------------------------------------------------------------ session 2

await check('session 2: name check cpuAt(12)', async () => {
  const cpu = await addrAt(CFG.factory, callData('cpuAt', BigInt(CFG.cpuIndex)));
  must(cpu === P, `cpuAt(${CFG.cpuIndex}) is ${cpu}`);
  return `factory ${CFG.factory} cpuAt(${CFG.cpuIndex}) = processor ${P}; site name ${siteName(W.siteId, CFG.cpuIndex)}`;
});
await probe('bind-container-forged');
await probe('later-free'); // round 6 T13: a later note, then the name and a file chunk still go
await check('session 2: bind the gateway name', async () => {
  const name = siteName(W.siteId, CFG.cpuIndex);
  const fee = await uintAt(CFG.binding, SEL.monthlyFee);
  const paid0 = await uintAt(CFG.binding, callData('containerPaidUntil', W.siteContainer));
  const t0 = BigInt((await anvil('eth_getBlockByNumber', ['latest', false])).timestamp);
  const out = await clickStep('bind');
  must(/^ended in done; eth_sendTransaction was requested; /.test(out), out);
  const live = await boolAt(CFG.binding, callData('isLive', utf8(name), W.siteContainer));
  const cLive = await boolAt(CFG.binding, callData('isContainerLive', W.siteContainer));
  const paid1 = await uintAt(CFG.binding, callData('containerPaidUntil', W.siteContainer));
  must(live && cLive, `isLive ${live}, isContainerLive ${cLive}`);
  return `${name}: monthlyFee ${fee} wei, months 1, value ${fee}; isLive true, isContainerLive true; containerPaidUntil ${paid0} -> ${paid1} (block time ${t0}, +${paid1 - t0} s from then); console: ${out.slice(0, 300)}`;
});
async function publish(file, label) {
  const bytes = fs.readFileSync(file);
  const sha = sha256Hex(new Uint8Array(bytes));
  const before = (await hashes()).length;
  const { root } = await s('DOM.getDocument', { depth: 1 });
  const { nodeId } = await s('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-pick' });
  await s('DOM.setFileInputFiles', { files: [file], nodeId });
  await waitFor(`document.getElementById('file-line').textContent.includes(${JSON.stringify(sha)})`, 30000, 'the console did not read the file');
  await fill('file-sha', sha);
  const n = Math.ceil(bytes.length / 24000);
  let out = '';
  let clicks = 0;
  for (; clicks < n + 1; clicks++) {
    if (/Read back \d+ bytes/.test(out)) break;
    out = await clickStep('file');
    must(/^ended in done; eth_sendTransaction was requested; /.test(out), `chunk ${clicks + 1}: ${out}`);
  }
  must(clicks === n && /Read back \d+ bytes in \d+ chunks; sha256 [0-9a-f]{64} equals the file/.test(out), `${clicks} clicks for ${n} chunks: ${out}`);
  // the read-back done here, from anvil, as the kernel does it
  const info = decodeFileInfo(await call(CFG.registry, callData('fileInfo', W.siteContainer, utf8('index.html'))));
  const back = new Uint8Array(Number(info.size));
  for (let o = 0; o < back.length; o += 98304) {
    const seg = dynAt(bytesOf(await call(CFG.registry, callData('readRange', W.siteContainer, utf8('index.html'), BigInt(o), 98304n))), 0);
    back.set(seg, o);
  }
  const got = sha256Hex(back);
  must(info.size === BigInt(bytes.length) && info.sha256 === sha && got === sha && Number(info.chunkCount) === n, `${label}: fileInfo size ${info.size} sha ${info.sha256} chunks ${info.chunkCount}, read back ${got}; file ${bytes.length} bytes ${sha}`);
  const fileTxs = [];
  for (const h of (await hashes()).slice(before)) {
    const rc = await anvil('eth_getTransactionReceipt', [h]);
    fileTxs.push(BigInt(rc.gasUsed));
  }
  must(fileTxs.length === n, `${fileTxs.length} new transactions for ${n} chunks`);
  return `${label}: ${bytes.length} bytes, sha256 ${sha}, ${n} chunks in ${n} clicks; read back from the fork through fileInfo and readRange: size ${info.size}, chunkCount ${info.chunkCount}, sha256 ${got} equals the file; gasUsed per chunk ${fileTxs.join(', ')}, total ${fileTxs.reduce((a, b) => a + b, 0n)}`;
}
await probe('bind-hash-lost');
await probe('recover-after-bind');
await probe('file-container-forged');
await check('session 2: publish the built page', () => publish(FILE_A, 'page'));
await check('session 2: replace it with another build and read back the new bytes', async () => {
  const a = fs.readFileSync(FILE_A);
  const b = fs.readFileSync(FILE_B);
  must(!a.equals(b), 'the replacement file is the same as the page');
  const r = await publish(FILE_B, 'replacement');
  return `${r} (the old file had ${a.length} bytes)`;
});
await check('session 2 screen', async () => {
  await shot('s2-done');
  must(!pageErrors.length, `page errors: ${pageErrors.join(' | ')}`);
  return `no page errors; ${shotsTaken.length} screenshots`;
});

// ------------------------------------------------------------------ summary

if (softFailed.length) console.error(`CONSOLE FAIL [soft checks]: ${softFailed.join(', ')}`);
const summary = { failed, softFailed, results, probes: probeLog, realGas, shots: shotsTaken, seconds: Math.round((Date.now() - T0) / 1000), rpcCalls: net.methods };
fs.writeFileSync(path.join(OUT, 'console-journey.json'), JSON.stringify(summary, null, 2));
const lines = ['## Owner console journey', '', ...results.map((r) => `- ${r.name}: ${r.result}${r.detail ? ` (${String(r.detail).slice(0, 400)})` : ''}`), ''];
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
console.log(lines.join('\n'));
ws.close();
chrome.kill('SIGKILL');
server.close();
process.exit(failed || softFailed.length ? 1 : 0);
