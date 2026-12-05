// Session runner: drives the UNMODIFIED built owner console and note page in headless Chrome, with the page's wallet
// calls bridged over CDP to the Node signer (runner/sign.mjs). GitHub Actions only.
//   MODE=rehearsal|mainnet STATE=<dir> OUT=<dir> CONSOLE_HTML=web/dist/console.html SIGNER_RPC=<url>
//   SIGNER_KEY=<hex> EXPECTED_ADDRESS=<0x..> SPEND_CAP_WEI=<wei> SESSION_BUDGET_WEI=<wei> node runner/session.mjs <phase>
//   optional: SITE_KEY_DECISION=derive|0x<64 hex> (row 7), REBUILD_HASHES=<hashes> (rebuild), ACCEPT_CONSOLE_SHA=<sha>,
//   MAX_GAS_PRICE_WEI=<wei> (the ceiling of a replacement's gas price, default 200000000 = 0.2 gwei)
// Phases: preflight (sends nothing) | session1 (rows 1-9) | note (rows 10-12, the note page built for the desk, the
// visitor's note) | withdraw (rows 14-15) | session2 (gateway name, the note page published as the site file) |
// rebuild (sends nothing: the ledger rebuilt from transaction hashes checked on the chain, after a lost runner).
// A row is clicked when it reads ready; the run halts on the first row that is neither done nor ready after its
// click, prints its line and exits 2. A signer refusal exits 3. Every sending phase first prices the rest of the
// session (fees read from the chain, gas at the per-step ceilings) and halts when the balance or the session budget
// cannot pay it. Before that, a transaction of an earlier run is mined, sent again, or (sending phases, after the wait)
// replaced at a higher price up to MAX_GAS_PRICE_WEI. Rehearsal only: REROUTE_RPC sends the two X Layer hosts of the
// page to a fork; RUNNER_CRASH_AT=<step>:before-broadcast|after-broadcast|after-step kills the process there;
// RUNNER_FAULT=note:out-of-gas signs the visitor's note with 90 % of the gas estimate, so it is mined and fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readKey, addressOf, visitorKey, tap10KeyPair, createSigner, openLedger, rpcCall, priceRule, spendOf } from './sign.mjs';
import { rulesFrom, readFees } from './rules.mjs';
import { scanFiles, writeResult } from './scan.mjs';
import { restOfSession, noteConfig, rebuildLedger, fdConfigOf } from './state.mjs';
import { SEL, callData, checksum, mintedTokenIds, hexOf, sha256Hex } from '../web/src/console-abi.js';
import { decode } from '../web/src/abi.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const lower = (s) => String(s).toLowerCase();
const PHASE = process.argv[2];
const ROWS = {
  preflight: [],
  session1: [['desk-mint', 1], ['desk-tapeout', 2], ['desk-open', 3], ['site-mint', 4], ['site-tapeout', 5], ['site-open', 6], ['site-key', 7], ['deploy', 8], ['handover', 9]],
  note: [['switch-on', 10], ['consent', 11], ['fund', 12]],
  withdraw: [['withdraw-site', 14], ['withdraw-desk', 15]],
  session2: [['bind', 'B']],
  rebuild: [],
};
const READ_ONLY = PHASE === 'preflight' || PHASE === 'rebuild';
const die = (m) => (console.error(`runner: ${m}`), process.exit(1));
if (!(PHASE in ROWS)) die(`phase must be one of ${Object.keys(ROWS).join(', ')}`);
const MODE = env.MODE;
if (MODE !== 'rehearsal' && MODE !== 'mainnet') die('MODE must be rehearsal or mainnet');

// the key first: read, removed from the environment, kept in memory
const key = readKey('SIGNER_KEY');
const vkey = visitorKey(key);
const secrets = [hexOf(key), hexOf(vkey)];
const REROUTE = env.REROUTE_RPC || '';
const CRASH = env.RUNNER_CRASH_AT || '';
const FAULT = env.RUNNER_FAULT || '';
const RPC = env.SIGNER_RPC || 'https://rpc.xlayer.tech';
if (MODE === 'mainnet' && (REROUTE || CRASH || FAULT || RPC !== 'https://rpc.xlayer.tech')) die('mainnet mode takes no REROUTE_RPC, RUNNER_CRASH_AT, RUNNER_FAULT or other SIGNER_RPC');
if (FAULT && FAULT !== 'note:out-of-gas') die('RUNNER_FAULT must be note:out-of-gas');
const OWNER = addressOf(key);
const VISITOR = addressOf(vkey);
if (lower(env.EXPECTED_ADDRESS || '') !== OWNER) die(`the key belongs to ${checksum(OWNER)}, not to EXPECTED_ADDRESS`);
if (!/^[1-9][0-9]{0,24}$/.test(env.SPEND_CAP_WEI || '')) die('SPEND_CAP_WEI must be a whole number of wei');
if (!/^[1-9][0-9]{0,24}$/.test(env.SESSION_BUDGET_WEI || '')) die('SESSION_BUDGET_WEI must be a whole number of wei');
const CAP = BigInt(env.SPEND_CAP_WEI);
// the most a replacement of a waiting transaction may pay a gas unit: 0.2 gwei by default, 5 x the mainnet price rule
// of 2026-12-06 (40000001 wei)
const MAX_GAS_PRICE = env.MAX_GAS_PRICE_WEI || '200000000';
if (!/^[1-9][0-9]{0,17}$/.test(MAX_GAS_PRICE)) die('MAX_GAS_PRICE_WEI must be a whole number of wei below 1 OKB a gas unit');
const BUDGET = BigInt(env.SESSION_BUDGET_WEI); // every run of the session together, the owner's account
const VISITOR_CAP = 2000000000000000n; // 0.002 OKB: the postage and its gas, from the 3 x floor the owner sends
const STATE = path.resolve(env.STATE || 'runner-state');
const OUT = path.resolve(env.OUT || 'runner-out');
const RUN = env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}.${env.GITHUB_RUN_ATTEMPT || 1}` : `local-${Date.now()}`;
const PORT = 8091; // fixed: localStorage belongs to the origin, and a resumed run must open the same one
for (const d of [STATE, OUT, path.join(OUT, 'shots')]) fs.mkdirSync(d, { recursive: true });
const LOG = path.join(OUT, `session-${PHASE}.log`);
const log = (line) => {
  console.log(line);
  fs.appendFileSync(LOG, line + '\n');
};

// exit: the files are scanned for every secret this process holds; the upload gate copies the clean ones alone
let exiting = false;
function finish(code) {
  if (exiting) return;
  exiting = true;
  try {
    const r = scanFiles([STATE, OUT], secrets);
    writeResult(env.SCAN_RESULT || path.join(path.dirname(OUT), `scan-${PHASE}.json`), r);
    if (r.leaks.length) {
      console.error(`LEAK: a secret is in ${r.leaks.join(', ')}`);
      code = 4;
    }
  } catch (e) {
    console.error(`the leak scan failed: ${e.message}`);
    code = code || 4;
  }
  try { chrome && chrome.kill('SIGKILL'); } catch {} // prettier-ignore
  process.exit(code);
}
const halt = (text, code = 2) => {
  log(`HALT: ${text}`);
  finish(code);
  throw new Error('halted');
};
process.on('SIGINT', () => finish(130));
process.on('SIGTERM', () => finish(143));
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, (e) => exiting || (console.error(`runner error: ${e && e.stack ? e.stack : e}`), finish(1)));

// ------------------------------------------------------------------ state, console file, signers

const consoleFile = path.join(STATE, 'console.html');
if (!fs.existsSync(consoleFile)) {
  if (!env.CONSOLE_HTML || !fs.existsSync(env.CONSOLE_HTML)) die('no console.html in the state and no CONSOLE_HTML build');
  fs.copyFileSync(env.CONSOLE_HTML, consoleFile);
}
const consoleHtml = fs.readFileSync(consoleFile);
const consoleSha = sha256Hex(new Uint8Array(consoleHtml));
// the state's console file sets the signer's allow-list (rules.mjs), so on mainnet it must carry the same fd-config
// as the console this job built from main, and the same bytes unless ACCEPT_CONSOLE_SHA names the state's file
if (MODE === 'mainnet' && !(env.CONSOLE_HTML && fs.existsSync(env.CONSOLE_HTML))) die('mainnet mode needs CONSOLE_HTML, the console built in this job');
if (env.CONSOLE_HTML && fs.existsSync(env.CONSOLE_HTML)) {
  const builtHtml = fs.readFileSync(env.CONSOLE_HTML);
  const built = sha256Hex(new Uint8Array(builtHtml));
  if (built === consoleSha) log(`console sha256 ${consoleSha} (state and this build agree)`);
  else {
    if (MODE === 'mainnet' && fdConfigOf(builtHtml) !== fdConfigOf(consoleHtml)) die(`the console file of the state (${consoleSha}) carries another fd-config than the console built from this commit (${built}); the state is not used`);
    if (MODE === 'mainnet' && lower(env.ACCEPT_CONSOLE_SHA || '') !== consoleSha) die(`the console file of the state is ${consoleSha} and this job built ${built} with the same fd-config; give accept_console_sha=${consoleSha} to keep the session's file`);
    log(`console sha256 ${consoleSha} from the state; this job built ${built} with the same fd-config, which is not used: a session keeps its console file`);
  }
}
const CFG = JSON.parse(fdConfigOf(consoleHtml) ?? die('the console file has no fd-config'));
if (CFG.chainId !== 196 || !CFG.creationCode) die('the console build is not a chain 196 build with the desk creation code');
// row 7: the owner's decision on the site key, given once (derive: the runner signs the TAP-10 key text; or a public
// key made elsewhere) and kept in the state
const skFile = path.join(STATE, 'site-key.json');
let SK = fs.existsSync(skFile) ? JSON.parse(fs.readFileSync(skFile, 'utf8')) : null;
if (env.SITE_KEY_DECISION) {
  const v = env.SITE_KEY_DECISION.trim();
  const d = v === 'derive' ? { decision: 'derive' } : /^0x[0-9a-fA-F]{64}$/.test(v) ? { decision: 'pasted', publicKey: lower(v) } : die('SITE_KEY_DECISION must be derive or 0x and 64 hex digits');
  if (SK && JSON.stringify(SK) !== JSON.stringify(d)) die(`the state holds the site key decision ${JSON.stringify(SK)}; this run gives another`);
  SK = d;
  fs.writeFileSync(skFile, JSON.stringify(d, null, 2) + '\n');
}
const call = (m, p) => rpcCall(RPC, m, p);
const ethCall = (to, data) => call('eth_call', [{ to, data }, 'latest']);
const ledger = openLedger(path.join(STATE, 'ledger.json'));
const transistors = lower(decode.address(await ethCall(CFG.processor, SEL.transistors)));
const readUint = async (to, data) => decode.uint(await ethCall(to, data));
const rules = rulesFrom({ CFG, transistors, owner: OWNER, visitor: VISITOR, desk: () => ledger.deskOf(OWNER), read: readUint });
const crashAt = (when) => (e) => {
  if (CRASH === `${e.step}:${when}`) {
    log(`REHEARSAL CRASH ${when} of ${e.hash} (step ${e.step})`);
    process.kill(process.pid, 'SIGKILL');
  }
};
const signerOf = (k, cap, readOnly, gasPercent = 130n) => createSigner({ key: k, rpcUrl: RPC, capWei: cap, budgetWei: k === key ? BUDGET : VISITOR_CAP, ledger, rules, run: RUN, phase: PHASE, readOnly, maxGasPriceWei: MAX_GAS_PRICE, gasPercent, onSigned: crashAt('before-broadcast'), onBroadcast: crashAt('after-broadcast'), log });
const ownerS = signerOf(key, CAP, READ_ONLY);
const visitorS = signerOf(vkey, VISITOR_CAP, PHASE !== 'note', FAULT === 'note:out-of-gas' ? 90n : 130n);
log(`runner ${MODE} ${PHASE}, run ${RUN}: owner ${checksum(OWNER)}, visitor ${checksum(VISITOR)}, cap ${CAP} wei, session budget ${BUDGET} wei, replacement price ceiling ${MAX_GAS_PRICE} wei, console ${consoleSha}`);
if (PHASE === 'rebuild') {
  try {
    const n = await rebuildLedger({ call, ledger, hashes: env.REBUILD_HASHES || '', owner: OWNER, visitor: VISITOR, CFG, transistors, run: RUN, log });
    log(`rebuild: ${n} transaction(s) added; the ledger explains owner nonce ${ledger.nonceCount(OWNER)} and visitor nonce ${ledger.nonceCount(VISITOR)}`);
  } catch (e) {
    halt(`rebuild: ${e.message}`);
  }
}
// a transaction signed in an earlier run is mined, or sent again as the same bytes, before anything else; one still
// waiting after 3 minutes is replaced at a higher price (same nonce, step, target, value and data; at most 3 times,
// never above MAX_GAS_PRICE_WEI). A phase that sends nothing never sends or replaces it
for (const s of [ownerS, visitorS]) {
  const { open, held } = await s.settle();
  if (held) halt(held);
  if (open.length) halt(`saved transaction ${open[0].hash} (step ${open[0].step}, nonce ${open[0].nonce}) is not mined; nothing is sent until it is`);
}

/** The rest of the session priced now: every fee read from the chain, gas at the console's per-step ceilings and the
 *  runner's price rule. Halts when the balance or what is left of the session budget cannot pay it. */
async function priceTheRest() {
  const fees = await readFees(readUint, CFG, transistors);
  const gasPrice = await priceRule(call);
  const chunks = fs.existsSync(notePage) ? Math.ceil(fs.statSync(notePage).size / 24000) : 6;
  const r = restOfSession({ ledger, owner: OWNER, fees, CFG, gasPrice, chunks });
  const bal = BigInt(await call('eth_getBalance', [OWNER, 'latest']));
  const spent = spendOf(ledger.charged(OWNER)); // once per nonce, as the signer counts it
  log(`the rest of the session: ${r.left.join(', ') || 'no row'} and ${r.fileLeft} file chunk(s), ${r.values} wei in fees and transfers plus ${r.gas} gas at ${gasPrice} wei, ${r.total} wei (fees now: ${Object.entries(fees).map(([k, v]) => `${k} ${v}`).join(', ')}); balance ${bal} wei; spent so far ${spent} wei of the ${BUDGET} wei session budget`);
  if (r.total > bal) halt(`the rest of the session may cost ${r.total} wei and the balance is ${bal} wei: nothing is sent`);
  if (spent + r.total > BUDGET) halt(`the session has spent ${spent} wei and the rest may cost ${r.total} wei, over the session budget of ${BUDGET} wei: nothing is sent`);
}

// ------------------------------------------------------------------ server, Chrome, CDP

const notePage = path.join(STATE, 'note', 'index.html');
const server = http.createServer((req, res) => {
  const send = (body) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  if (req.url === '/console.html') return send(consoleHtml);
  if (req.url === '/blank') return send('<!doctype html><title>runner</title>');
  if (req.url === '/note/index.html' && fs.existsSync(notePage)) return send(fs.readFileSync(notePage));
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const profile = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'runner-chrome-profile-'));
// Chrome starts after the key left the environment, so it inherits none
const chrome = spawn(env.CHROME || 'google-chrome', ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu', '--disable-extensions', 'about:blank'], { stdio: ['ignore', 'ignore', fs.openSync(path.join(OUT, 'chrome.log'), 'w')] });
const devPort = () => { try { return Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || null; } catch { return null; } }; // prettier-ignore
let port = null;
for (let i = 0; i < 150 && !(port = devPort()); i++) await new Promise((r) => setTimeout(r, 200));
if (!port) halt('Chrome did not open its debugging port', 1);
const ws = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl);
await new Promise((res, rej) => Object.assign(ws, { onopen: res, onerror: rej }));
let cid = 1;
const waiting = new Map();
const handlers = {};
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiting.has(m.id)) {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? w.rej(new Error(m.error.message)) : w.res(m.result);
  } else if (m.method && handlers[m.method]) Promise.resolve(handlers[m.method](m.params)).catch((e) => log(`handler ${m.method}: ${e.message}`));
};
const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = cid++;
  waiting.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
const s = (method, params) => cdp(method, params, sessionId);
handlers['Runtime.exceptionThrown'] = (p) => log(`page exception: ${p.exceptionDetails.text} ${p.exceptionDetails.exception?.description ?? ''}`.slice(0, 400));

// the wallet bridge: the page's provider posts { id, method, params } to the binding; the active signer answers with
// a result (addresses, chain id, a transaction hash) or an error. The key stays in this process.
let active = ownerS;
handlers['Runtime.bindingCalled'] = async (p) => {
  if (p.name !== '__fdRunnerSign') return;
  let msg, expr;
  try { msg = JSON.parse(p.payload); } catch { return; } // prettier-ignore
  try {
    const r = await active.request({ method: String(msg.method), params: Array.isArray(msg.params) ? msg.params : [] });
    expr = `window.__fdRunnerReply(${Number(msg.id)}, true, ${JSON.stringify(r ?? null)})`;
  } catch (e) {
    expr = `window.__fdRunnerReply(${Number(msg.id)}, false, ${JSON.stringify({ code: e.code ?? -32603, message: String(e.message).slice(0, 400) })})`;
  }
  await s('Runtime.evaluate', { expression: expr, contextId: p.executionContextId }).catch(() => {});
};
const SHIM = `(() => {
  const pending = new Map(); let n = 0;
  window.__fdRunnerReply = (id, ok, v) => { const w = pending.get(id); if (!w) return; pending.delete(id);
    if (ok) w.res(v); else w.rej(Object.assign(new Error(v.message), { code: v.code })); };
  const provider = { isFrontDeskRunner: true, on() {}, removeListener() {},
    request({ method, params }) { return new Promise((res, rej) => { const id = ++n; pending.set(id, { res, rej });
      window.__fdRunnerSign(JSON.stringify({ id, method, params: params || [] })); }); } };
  const info = Object.freeze({ uuid: '5f1c2d3e-0000-4000-8000-0000000072a1', name: 'Session runner', icon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E', rdns: 'runner.frontdesk' });
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  window.addEventListener('eip6963:requestProvider', announce); announce();
})();`;
await s('Page.enable');
await s('Runtime.enable');
await s('DOM.enable');
await s('Runtime.addBinding', { name: '__fdRunnerSign' });
await s('Page.addScriptToEvaluateOnNewDocument', { source: SHIM });
await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
if (REROUTE) {
  // rehearsal: the page's two X Layer hosts answer from the fork; mainnet never enables this
  const CORS = [{ name: 'access-control-allow-origin', value: '*' }, { name: 'access-control-allow-methods', value: 'POST' }, { name: 'access-control-allow-headers', value: 'content-type' }];
  handlers['Fetch.requestPaused'] = async ({ requestId, request }) => {
    if (request.method === 'OPTIONS') return s('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: CORS });
    let body = request.postData;
    if (body === undefined && request.hasPostData) body = (await s('Fetch.getRequestPostData', { requestId })).postData;
    try {
      const text = await (await fetch(REROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
      return s('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'application/json' }, ...CORS], body: Buffer.from(text).toString('base64') });
    } catch {
      return s('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' });
    }
  };
  await s('Fetch.enable', { patterns: CFG.rpc.map((u) => ({ urlPattern: u.replace(/\/$/, '') + '/*', requestStage: 'Request' })) });
  log(`rehearsal: ${CFG.rpc.join(' and ')} answer from ${REROUTE}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ev(expression) {
  const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}
async function waitFor(expr, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await ev(expr).catch(() => null);
    if (v) return v;
    await sleep(300);
  }
  halt(`${what} (page status: ${await statusText().catch(() => 'unknown')})`);
}
const J = JSON.stringify;
const statusText = () => ev(`(() => { const e = document.getElementById('status'); return e ? e.dataset.state + ': ' + e.textContent : 'no status'; })()`);
const fill = (id, v) => ev(`(() => { const e = document.getElementById(${J(id)}); e.value = ${J(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const click = (id) => ev(`(() => { const b = document.getElementById(${J(id)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
const rowOf = (id) => ev(`(() => { const r = document.getElementById('row-${id}'); return { state: r.dataset.state, line: document.getElementById('line-${id}').textContent }; })()`);
async function nav(url) {
  await ev(`document.body && (document.body.dataset.ready = 'old'); true`).catch(() => {});
  await s('Page.navigate', { url: `http://127.0.0.1:${PORT}${url}` });
}
let shotNo = 0;
async function shot(name) {
  const m = await s('Page.getLayoutMetrics');
  const h = Math.ceil((m.cssContentSize ?? m.contentSize).height);
  const r = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1280, height: h, scale: 1 } });
  fs.writeFileSync(path.join(OUT, 'shots', `${PHASE}-${String(++shotNo).padStart(2, '0')}-${name}.png`), Buffer.from(r.data, 'base64'));
}

// ------------------------------------------------------------------ session facts and state

const STORE = `front-desk-console/196/${OWNER}`;
async function facts() {
  const f = { desk: ledger.deskOf(OWNER) };
  for (const e of ledger.live(OWNER).filter((x) => /tapeout$/.test(x.step) && x.receipt && x.receipt.status === '0x1')) {
    const ids = mintedTokenIds(await call('eth_getTransactionReceipt', [e.hash]), CFG.processor, OWNER);
    f[e.step === 'desk-tapeout' ? 'deskId' : 'siteId'] = ids[0];
  }
  if (f.siteId !== undefined) {
    f.siteContainer = lower(decode.address(await ethCall(CFG.hub, callData('accountOf', CFG.processor, f.siteId))));
    f.siteEndpoint = lower(decode.bytes32(await ethCall(CFG.hub, callData('endpointOf', f.siteContainer))));
  }
  return f;
}
let sitePub = null;
async function siteKey(f) {
  if (sitePub) return sitePub;
  if (!SK) return null; // no decision from the owner: nothing is signed or derived
  if (SK.decision === 'pasted') return (sitePub = SK.publicKey);
  if (f.siteId === undefined) return null;
  const kp = tap10KeyPair(key, { tokenId: f.siteId, cpuIndex: CFG.cpuIndex, container: f.siteContainer, holder: OWNER, hub: CFG.hub });
  secrets.push(hexOf(kp.secretKey), hexOf(kp.signature));
  return (sitePub = '0x' + hexOf(kp.publicKey));
}
const noteFile = path.join(STATE, 'note.json');
// the phase the state ends in (restore.sh orders phases by it); preflight looks at a state and keeps its phase
const prevPhase = (() => { try { return JSON.parse(fs.readFileSync(path.join(STATE, 'results.json'), 'utf8')).phase || null; } catch { return null; } })(); // prettier-ignore
const PHASE_MARK = PHASE === 'preflight' && prevPhase ? prevPhase : PHASE;
async function saveState() {
  if (await ev(`location.pathname === '/console.html'`).catch(() => false)) {
    fs.writeFileSync(path.join(STATE, 'localStorage.json'), (await ev(`JSON.stringify(Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)])), null, 2)`)) + '\n');
  }
  const f = await facts();
  const n = (v) => (v === undefined || v === null ? null : String(v));
  const results = {
    mode: MODE, phase: PHASE_MARK, chainId: 196, owner: checksum(OWNER), visitor: checksum(VISITOR), consoleSha256: consoleSha, siteKeyDecision: SK ? SK.decision : null,
    desk: f.desk ? checksum(f.desk) : null, deskId: n(f.deskId), siteId: n(f.siteId), siteContainer: f.siteContainer ?? null, siteEndpoint: f.siteEndpoint ?? null,
    siteKey: f.siteId !== undefined ? await siteKey(f) : null,
    notePageSha256: fs.existsSync(notePage) ? sha256Hex(new Uint8Array(fs.readFileSync(notePage))) : null,
    note: fs.existsSync(noteFile) ? JSON.parse(fs.readFileSync(noteFile, 'utf8')) : null,
    transactions: ledger.entries.map((e) => ({ phase: e.phase, step: e.step, from: e.from, to: e.to, valueWei: e.value, nonce: e.nonce, hash: e.hash, status: e.receipt ? e.receipt.status : e.status, block: e.receipt ? String(BigInt(e.receipt.blockNumber)) : null, gasUsed: e.receipt ? String(BigInt(e.receipt.gasUsed)) : null, gasPriceWei: e.gasPrice, l1FeeWei: e.receipt && e.receipt.l1Fee ? String(BigInt(e.receipt.l1Fee)) : null })),
  };
  for (const d of [STATE, OUT]) fs.writeFileSync(path.join(d, 'results.json'), JSON.stringify(results, null, 2) + '\n');
}

// ------------------------------------------------------------------ the console

let restored = false;
async function openConsole() {
  active = ownerS;
  if (!restored) {
    // the saved localStorage of earlier runs, written before the console's own script runs
    await nav('/blank');
    await waitFor(`location.pathname === '/blank' && document.readyState === 'complete'`, 20000, 'the blank page did not load');
    const saved = path.join(STATE, 'localStorage.json');
    // parsed here and passed as a JSON string literal: the saved file is data, never page code
    const v = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, 'utf8')) : {};
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string')) halt('the saved localStorage is not an object of strings');
    log(`restored ${await ev(`(() => { localStorage.clear(); const v = JSON.parse(${J(J(v))}); for (const [k, x] of Object.entries(v)) localStorage.setItem(k, x); return Object.keys(v).length; })()`)} saved localStorage keys`);
    restored = true;
  }
  await nav('/console.html');
  await waitFor(`location.pathname === '/console.html' && document.body && document.body.dataset.ready === '1'`, 120000, 'the console did not finish loading');
  if ((await ev('document.body.dataset.state')) === 'boot-error') halt('the console did not start');
  await fill('visitor', checksum(VISITOR));
  const sk = await siteKey(await facts());
  if (sk) await fill('site-key', sk);
  if (!(await click('connect'))) halt('the connect button is disabled');
  await waitFor(`document.body.dataset.wallet === 'connected' && document.body.dataset.busy === '0' && ['connected', 'locked'].includes(document.getElementById('status').dataset.state)`, 180000, 'the console did not connect');
  // a mined transaction of the ledger that this browser does not hold (a crash before the page saved it) is pasted
  const held = JSON.parse((await ev(`JSON.stringify([...JSON.parse(localStorage.getItem(${J(STORE)}) || '[]'), ...JSON.parse(localStorage.getItem(${J(STORE + '/set-aside')}) || '[]')])`)) || '[]');
  for (const e of ledger.live(OWNER).filter((x) => x.receipt && !held.includes(x.hash))) {
    await fill('paste', e.hash);
    if (!(await click('paste-use'))) halt(`the paste button is disabled for ${e.hash}`);
    await waitFor(`document.body.dataset.busy === '0' && document.getElementById('status').dataset.state.startsWith('paste-')`, 180000, `the paste of ${e.hash} did not end`);
    const st = await statusText();
    log(`pasted the ledger transaction ${e.hash} (step ${e.step}): ${st.slice(0, 300)}`);
    if (!st.startsWith('paste-ok')) halt(`the console did not take ${e.hash}: ${st}`);
  }
  if ((await ev('document.body.dataset.locked')) === '1') halt(`the console is locked: ${await statusText()}`);
}

// one row: done -> nothing; ready -> one click, then done or already-done, else halt. The file row shows the last
// chunk's result while its button stays ready for the next chunk, so it goes by the button (`again`).
async function row(id, n, again = false) {
  const before = await rowOf(id);
  const ready = again ? await ev(`!document.getElementById('go-${id}').disabled`) : before.state === 'ready';
  if (!again && before.state === 'done') {
    log(`step ${n} ${id}: done before this run: ${before.line}`);
    return;
  }
  if (id === 'site-key' && !SK) halt('row 7 publishes the site key, and the owner has not decided how it is made: dispatch session1 with site_key=derive (the runner signs the TAP-10 key text inside the job; the text says to sign it only on www.tapesend.com or in the official TapeSend app) or with site_key=<0x public key made elsewhere>. The published key is not replaced later.');
  if (!ready) halt(`step ${n} ${id} is ${before.state}: ${before.line || (await statusText())}`);
  if (id === 'site-key') {
    const sk = await siteKey(await facts());
    if (!sk) halt('the site circuit is not known, so the site key cannot be made');
    await fill('site-key', sk);
  }
  await saveState();
  ownerS.beginClick(id);
  if (!(await click('go-' + id))) halt(`step ${n} ${id}: the button is disabled`);
  await waitFor(`document.body.dataset.busy === '0'`, 15 * 60000, `step ${n} ${id} did not end in 15 minutes; it is not clicked again`);
  ownerS.endClick();
  await ownerS.reconcile();
  const after = await rowOf(id);
  await saveState();
  await shot(id);
  if (ownerS.state.refused) halt(`step ${n} ${id}: ${ownerS.state.refused}`, 3);
  if (!['done', 'already-done'].includes(after.state)) halt(`step ${n} ${id} ended in ${after.state}: ${after.line || (await statusText())}`);
  log(`step ${n} ${id}: ${after.state}: ${after.line}`);
  if (CRASH === `${id}:after-step`) {
    log(`REHEARSAL CRASH after step ${id}`);
    process.kill(process.pid, 'SIGKILL');
  }
}

// ------------------------------------------------------------------ phases

async function preflight() {
  for (const u of CFG.rpc) {
    const id = await rpcCall(u, 'eth_chainId').catch((e) => `no answer (${e.message})`);
    if (id !== '0xc4') halt(`${u} answers ${id}, not chain 196`);
    log(`${u} answers chain 196 to the runner directly`);
  }
  if ((await call('eth_chainId')) !== '0xc4') halt(`${RPC} is not chain 196`);
  const bal = BigInt(await call('eth_getBalance', [OWNER, 'latest']));
  const [latest, pending] = await Promise.all(['latest', 'pending'].map((b) => call('eth_getTransactionCount', [OWNER, b])));
  log(`owner balance ${bal} wei, nonce ${BigInt(latest)} (pending ${BigInt(pending)}), ledger ${ledger.nonceCount(OWNER)} nonces; cap for the remaining phases ${CAP} wei`);
  if (bal < CAP) halt(`the balance ${bal} wei is below the cap ${CAP} wei for the remaining phases`);
  if (latest !== pending || BigInt(latest) !== BigInt(ledger.nonceCount(OWNER))) halt('the account nonce does not equal the ledger count, or a transaction is waiting');
  await priceTheRest();
  await openConsole();
  if (!REROUTE) {
    // mainnet: the page itself reaches both hosts, no interception in between
    const got = await ev(`Promise.all(${J(CFG.rpc)}.map((u) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.json()).then((j) => j.result, (e) => String(e))))`);
    if (got.some((x) => x !== '0xc4')) halt(`the page reached the hosts with ${got.join(', ')}`);
    log(`the page reaches ${CFG.rpc.join(' and ')} itself: chain 196 from both`);
  }
  const r1 = await rowOf('desk-mint');
  if (r1.state === 'ready') {
    const T = transistors;
    const nand = decode.uint(await ethCall(T, SEL.NAND));
    const value = 2n * decode.uint(await ethCall(T, SEL.mintPrice)) + decode.uint(await ethCall(T, SEL.protocolFee));
    await call('eth_call', [{ from: OWNER, to: T, data: callData('mint', nand, 2n), value: '0x' + value.toString(16) }, 'latest']).catch((e) => halt(`mint(NAND, 2) for ${value} wei is refused by the node: ${e.message}`));
    log(`step 1 is ready and mint(NAND, 2) for ${value} wei passes eth_call`);
  } else if (r1.state !== 'done') halt(`step 1 desk-mint is ${r1.state}: ${r1.line}`);
  else log('step 1 is done (a resumed session)');
  await saveState();
  await shot('preflight');
}

async function buildNotePage(f) {
  if (!f.desk || f.siteId === undefined) halt('the desk and the site circuit are not known yet: run session1 first');
  const cfgFile = path.join(STATE, 'note', 'site.config.json');
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'site.config.json'), 'utf8'));
  const text = noteConfig(base, { desk: checksum(f.desk), circuits: CFG.processor, tokenId: f.siteId, endpoint: f.siteEndpoint }, MODE === 'rehearsal' ? 'Rehearsal on an X Layer fork' : false);
  if (fs.existsSync(notePage) && fs.readFileSync(cfgFile, 'utf8') === text) return log(`note page kept from the state: ${sha256Hex(new Uint8Array(fs.readFileSync(notePage)))}`);
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  fs.writeFileSync(cfgFile, text);
  const b = spawnSync(process.execPath, [path.join(ROOT, 'web', 'build.mjs'), '--config', cfgFile, '--out', notePage], { encoding: 'utf8' });
  log(`note page build: ${(b.stdout + b.stderr).trim()}`);
  if (b.status !== 0) halt('the note page did not build');
}

async function note() {
  await openConsole();
  for (const [id, n] of ROWS.note) await row(id, n);
  const f = await facts();
  await buildNotePage(f);
  // the note is skipped only after a delivery: the visitor's own note mined with status 1 (its receipt in the ledger).
  // A note mined with status 0 delivered nothing, so a new one is sent at the next nonce, within the visitor's cap and
  // budget; a waiting visitor transaction was settled above, and the signer refuses while one is waiting. A rejected
  // note is not waited for, so its receipt is read again here: one mined since the start counts as delivered (the
  // signer refuses the click when it lands after this read)
  await visitorS.reconcile();
  const notes = ledger.live(VISITOR).filter((e) => e.step === 'note');
  const delivered = notes.find((e) => e.receipt && e.receipt.status === '0x1');
  for (const e of notes.filter((x) => x !== delivered)) log(`the visitor's note ${e.hash} (nonce ${e.nonce}) ended with status ${e.receipt ? e.receipt.status : e.status}; it delivered nothing`);
  if (delivered) log(`the visitor's note ${delivered.hash} (nonce ${delivered.nonce}) is mined with status 1; it is not sent again`);
  else {
    active = visitorS;
    await nav('/note/index.html');
    await waitFor(`location.pathname === '/note/index.html' && document.body.dataset.ready === '1'`, 120000, 'the note page did not load');
    await waitFor(`document.getElementById('status').dataset.state === 'ready'`, 60000, 'the note page did not reach ready');
    await fill('note', env.NOTE_TEXT || 'Hello from an ordinary X Layer wallet. This note was sealed in the browser and delivered through Front Desk.');
    await shot('note-form');
    visitorS.beginClick('note');
    if (!(await click('send'))) halt('the send button of the note page is disabled');
    const end = await waitFor(`(() => { const s = document.getElementById('status').dataset.state; return ['clicked', 'checking', 'confirm', 'pending', 'sealed', 'connected', 'ready', 'loading'].includes(s) ? '' : s; })()`, 15 * 60000, 'the note send did not end');
    visitorS.endClick();
    await visitorS.reconcile();
    await shot('note-receipt');
    if (visitorS.state.refused) halt(`note: ${visitorS.state.refused}`, 3);
    if (end !== 'included') halt(`the note send ended in ${end}: ${await statusText()}`);
    const rec = await ev(`({ hash: document.getElementById('r-tx').textContent, inboxIndex: document.getElementById('r-index').textContent, block: document.getElementById('r-block').textContent, match: document.getElementById('r-match').dataset.match })`);
    fs.writeFileSync(noteFile, JSON.stringify(rec, null, 2) + '\n');
    log(`note sent by the visitor ${checksum(VISITOR)}: ${JSON.stringify(rec)}`);
    const li = `document.querySelector('#inbox-list li[data-index="${Number(rec.inboxIndex)}"] .bubble[data-opened="1"]')`;
    const end2 = Date.now() + 60000;
    while (Date.now() < end2 && !(await ev(`Boolean(${li})`).catch(() => false))) await sleep(500);
    log((await ev(`Boolean(${li})`).catch(() => false)) ? 'the demo inbox on the note page opened the note' : 'the demo inbox did not show the note opened within 60 s (evidence only, not a stop)');
    await ev(`(${li} || document.body).scrollIntoView(); true`).catch(() => {});
    await shot('note-inbox');
  }
  await openConsole();
  const r13 = await rowOf('note');
  await shot('console-after-note');
  if (r13.state !== 'done') halt(`step 13 note is ${r13.state}: ${r13.line}`);
  log(`step 13 note: ${r13.line}`);
}

async function withdraw() {
  await openConsole();
  const r13 = await rowOf('note');
  if (r13.state !== 'done') halt(`step 13 note is ${r13.state}: ${r13.line}`);
  for (const [id, n] of ROWS.withdraw) await row(id, n);
}

async function session2() {
  await openConsole();
  await row('bind', 'B');
  if (!fs.existsSync(notePage)) halt('the note page is not in the state: run the note phase first');
  const sha = sha256Hex(new Uint8Array(fs.readFileSync(notePage)));
  const { root } = await s('DOM.getDocument', { depth: 1 });
  const { nodeId } = await s('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-pick' });
  await s('DOM.setFileInputFiles', { files: [notePage], nodeId });
  await waitFor(`document.getElementById('file-line').textContent.includes(${J(sha)})`, 30000, 'the console did not read the file');
  await fill('file-sha', sha);
  const chunks = Math.ceil(fs.statSync(notePage).size / 24000);
  for (let i = 0; i <= chunks; i++) {
    const r = await rowOf('file');
    if (/Read back \d+ bytes in \d+ chunks; sha256 [0-9a-f]{64} equals the file/.test(r.line)) return log(`file: ${r.line}`);
    await row('file', `F${i + 1}`, true);
  }
  halt(`the file did not read back after ${chunks + 1} clicks`);
}

try {
  if (!READ_ONLY) await priceTheRest();
  if (PHASE === 'preflight') await preflight();
  else if (PHASE === 'rebuild') log('rebuild: the ledger is saved; the next phase pastes its mined transactions into the console');
  else if (PHASE === 'session1') {
    await openConsole();
    for (const [id, n] of ROWS.session1) await row(id, n);
  } else if (PHASE === 'note') await note();
  else if (PHASE === 'withdraw') await withdraw();
  else await session2();
  await saveState();
  log(`phase ${PHASE} complete`);
  finish(0);
} catch (e) {
  if (!exiting) {
    log(`runner error: ${e.message}`);
    finish(1);
  }
}
