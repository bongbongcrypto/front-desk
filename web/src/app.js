// Front Desk demo page. Reads the desk and the TapeSend hub over JSON-RPC, seals the visitor's note in the browser,
// checks it with eth_call, sends submit through the visitor's EIP-1193 wallet, shows the receipt with the digest the
// hub stored, and opens desk notes in the public demo inbox. Every chain-supplied or visitor string is rendered with
// textContent. A failed read is shown as unknown, never as zero.
import { FN, TOPIC, IMPL_SLOT, ZERO32, calldata, encodeSubmit, decode, decodeDelivered, decodeSent, decodeRevert, formatOkb, formatOkbUp, formatUnits, parseOkb, split, digestMatches, toQuantity } from './abi.js';
import { explainRevert } from './explain.js';
import { createRpc, RevertError, RpcDownError, RpcError, revertDataOf } from './rpc.js';
import { seal, open, encodeNote, deskNoteBody, digestOf, endpoint, publicKeyOf, toHex, fromHex, SealError } from '../seal.js';
import { sha256 } from '@noble/hashes/sha2.js';

const CFG = JSON.parse(document.getElementById('fd-config').textContent);
const $ = (id) => document.getElementById(id);
const lower = (s) => String(s).toLowerCase();
const short = (h) => (typeof h === 'string' && h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : String(h));
const CHAIN_HEX = '0x' + CFG.chainId.toString(16);
const rpc = createRpc(CFG.rpc, { chainId: CHAIN_HEX });
// each configured node on its own (no failover), so a send is checked on every node that answers, not on one node's word
const NODES = CFG.rpc.map((url) => ({ host: new URL(url).host, rpc: createRpc([url], { chainId: CHAIN_HEX }) }));
// the network the receipt names: X Layer on the published page, the CI fork on a test build
const NET = CFG.networkLabel || (CFG.test ? 'CI fork' : 'X Layer');
// sender used to check a note before any wallet is connected; no key exists for it, so it never sends
const PREVIEW_FROM = '0x000000000000000000000000000000000000f00d';
const DEMO_SECRET = CFG.demoKeyLabel ? sha256(new TextEncoder().encode(CFG.demoKeyLabel)) : null;
const DEMO_PUB = DEMO_SECRET ? publicKeyOf(DEMO_SECRET) : null;
const TEST_SENDERS = new Set((CFG.testSenders || []).map(lower));
// demo key copy and the demo inbox exist on a page whose config has a demo key; without one they are taken out, and
// the page says what is true for it: the note opens with the site owner's key
if (!DEMO_SECRET) for (const el of document.querySelectorAll('[data-demo]')) el.remove(); // guard: no demo copy without a demo key

const S = {
  site: null, // bytes32 endpoint of the demo site
  deskEndpoint: null,
  deskContainer: null,
  bps: null,
  floor: null,
  implOk: false,
  canSend: false,
  providers: [],
  account: null,
  provider: null,
  sealed: null,
  lastSend: null, // { hash, sealed, receipt } of the latest send, kept until it is settled
  busy: false,
};

// ------------------------------------------------------------------ small helpers

function setStatus(state, text) {
  const el = $('status');
  el.dataset.state = state;
  el.textContent = text;
  document.body.dataset.state = state;
}

function setText(id, text) {
  $(id).textContent = text;
}

function okb(wei) {
  return `${formatOkb(wei)} OKB`;
}

async function ethCall(to, data, { from, value, block = 'latest', override } = {}) {
  const tx = { to, data };
  if (from) tx.from = from;
  if (value !== undefined) tx.value = toQuantity(value);
  const params = override ? [tx, block, override] : [tx, block];
  return rpc.call('eth_call', params);
}

const desk = (name, ...args) => ethCall(CFG.desk, calldata(name, ...args));
const hub = (name, ...args) => ethCall(CFG.hub, calldata(name, ...args));

function explainError(e) {
  if (e instanceof RevertError) return explainRevert(decodeRevert(e.data));
  if (e instanceof RpcDownError) return { state: 'rpc-down', text: `Could not reach X Layer. Tried ${e.tried.join(' and ')}. Try again in a moment.` };
  if (e instanceof RpcError) return { state: 'rpc-refused', text: `The X Layer node refused the request: ${e.message}` };
  if (e instanceof SealError) return { state: 'seal-error', text: `The note could not be sealed: ${e.message}` };
  return { state: 'failed', text: `Something went wrong: ${e && e.message ? e.message : String(e)}` };
}

function showError(e) {
  const x = explainError(e);
  setStatus(x.state, x.text);
  $('retry').hidden = x.state !== 'rpc-down';
  return x;
}

function updateSendButton() {
  $('send').disabled = !(S.canSend && S.implOk && !S.busy);
  $('seal').disabled = !(S.canSend && !S.busy);
  // the note, reply and postage are locked while a seal or send runs, so the screen never shows other values than
  // the ones being sealed and sent
  for (const id of ['note', 'reply', 'postage', 'wallet-pick']) $(id).disabled = S.busy;
}

// ------------------------------------------------------------------ load

async function load() {
  $('retry').hidden = true;
  S.canSend = false;
  updateSendButton();
  setText('impl-built', short(CFG.hubImplementation));
  setText('postmark-net', NET);
  if (CFG.test) {
    $('test-label').textContent = CFG.test;
    $('test-label').hidden = false;
  }
  setText('foot-addresses', `Hub ${CFG.hub}. Desk ${CFG.desk || 'not deployed yet'}. Chain ${CFG.chainId}.`);
  try {
    const chain = await rpc.call('eth_chainId');
    if (lower(chain) !== CHAIN_HEX) {
      setStatus('rpc-wrong-chain', `The node answered for chain ${parseInt(chain, 16)}, not X Layer (${CFG.chainId}). Nothing is read from it.`);
      return;
    }
    const slot = await rpc.call('eth_getStorageAt', [CFG.hub, IMPL_SLOT, 'latest']);
    const impl = decode.address(slot);
    setText('impl-read', short(impl));
    S.implOk = lower(impl) === lower(CFG.hubImplementation);
    $('impl-warning').hidden = S.implOk;

    if (!CFG.desk || !CFG.site) {
      setText('count-deliveries', 'desk not deployed yet');
      setText('count-inbox', 'demo site not set yet');
      setText('floor', 'not set');
      setText('share-site', 'not set');
      setText('share-desk', 'not set');
      setStatus('not-configured', 'This demo is not switched on yet. The desk and the demo site are set when the desk is deployed. Nothing can be sent until then.');
      return;
    }

    const [kf, dEp, dCont, bps, retired, deliveries] = await Promise.all([
      hub('keyFor', CFG.site.circuits, BigInt(CFG.site.tokenId)).then(decode.keyFor),
      desk('deskEndpoint').then(decode.bytes32),
      desk('deskContainer').then(decode.address),
      desk('deskShareBps').then(decode.uint),
      desk('retired').then(decode.bool),
      desk('deliveries').then(decode.uint),
    ]);
    // the page sends to the endpoint pinned in its config; a node that reports another one for the site is not followed
    if (lower(kf.endpoint) !== lower(CFG.site.endpoint)) {
      setStatus('site-mismatch', `The hub reports endpoint ${kf.endpoint} for this site, not ${CFG.site.endpoint} that this page was built for. Nothing is read for it and nothing can be sent.`);
      return;
    }
    S.site = lower(CFG.site.endpoint);
    S.deskEndpoint = dEp;
    S.deskContainer = dCont;
    S.bps = bps;
    setText('count-deliveries', deliveries.toString());

    const [acc, site, count] = await Promise.all([
      desk('accepting', S.site).then(decode.accepting),
      desk('siteOf', S.site).then(decode.siteOf),
      hub('inboxCount', S.site).then(decode.uint),
    ]);
    setText('count-inbox', count.toString());
    S.floor = acc.floor;
    setText('floor', acc.floor > 0n ? formatOkb(acc.floor) : 'not set');
    if (!$('postage').value && acc.floor > 0n) $('postage').value = formatOkb(acc.floor);
    updateSplit();

    let reason = null;
    if (retired) reason = explainRevert({ name: 'DeskRetired' });
    else if (lower(site.circuits) === '0x' + '0'.repeat(40)) reason = explainRevert({ name: 'UnknownSite' });
    else if (lower(site.circuits) !== lower(CFG.site.circuits) || site.tokenId !== BigInt(CFG.site.tokenId)) {
      reason = { state: 'site-mismatch', text: 'The desk holds this endpoint for another site than the one this page was built for. Nothing can be sent.' };
    } else if (!site.on) reason = explainRevert({ name: 'SiteOff' });
    else if (!kf.usable) reason = explainRevert({ name: 'NoUsableKey' });
    else if (lower(kf.current) !== lower(site.holder)) reason = explainRevert({ name: 'SiteHolderChanged' });
    else if (!acc.ok) reason = { state: 'not-accepting', text: 'The desk is not accepting notes for this site right now.' };

    S.canSend = !reason;
    if (reason) setStatus(reason.state, reason.text);
    else if (!S.implOk) setStatus('impl-differs', 'The hub implementation differs from the one this page was built against. You can read the inbox. Sending is paused.');
    else setStatus('ready', 'The desk is accepting notes for this site. Write one below.');
    updateSendButton();
    loadInbox().catch(inboxError);
  } catch (e) {
    showError(e);
  } finally {
    document.body.dataset.ready = '1';
  }
}

function postageWei() {
  return parseOkb($('postage').value);
}

function updateSplit() {
  if (S.bps === null) return;
  try {
    const p = postageWei();
    const { siteShare, deskShare } = split(p, S.bps);
    setText('share-site', `${okb(siteShare)} (${(Number(10000n - S.bps) / 100).toString()}%, takes the rounding)`);
    setText('share-desk', `${okb(deskShare)} (${(Number(S.bps) / 100).toString()}%, rounded down)`);
  } catch {
    setText('share-site', 'enter a postage');
    setText('share-desk', 'enter a postage');
  }
}

// ------------------------------------------------------------------ wallet (EIP-6963, then window.ethereum)

function addProvider(info, provider) {
  if (!provider || typeof provider.request !== 'function') return;
  if (S.providers.some((p) => p.provider === provider || (info.uuid && p.info.uuid === info.uuid))) return;
  S.providers.push({ info, provider });
  renderWallets();
}

function renderWallets() {
  const pick = $('wallet-pick');
  const keep = pick.value; // a rebuilt list keeps the wallet picked before
  pick.replaceChildren();
  S.providers.forEach((p, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = String(p.info.name || 'Wallet');
    pick.append(o);
  });
  if (keep && Number(keep) < S.providers.length) pick.value = keep;
  pick.hidden = S.providers.length < 2;
  if (S.account) return;
  document.body.dataset.wallet = S.providers.length ? 'found' : 'none';
  if (!CFG.desk || !CFG.site) {
    setText('wallet-line', S.providers.length ? 'Wallet found. Sending opens when the desk is deployed.' : 'No wallet found. Sending needs a wallet on X Layer, once the desk is deployed.');
    return;
  }
  setText('wallet-line', S.providers.length
    ? 'Wallet found. Connect it to send. You can also seal and check a note without one.'
    : 'No wallet found. You can still seal a note and check it with the desk. Sending needs a wallet on X Layer.');
}

function discoverWallets() {
  window.addEventListener('eip6963:announceProvider', (ev) => {
    const d = ev.detail;
    if (d && d.info) addProvider(d.info, d.provider);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  setTimeout(() => {
    if (!S.providers.length && window.ethereum) addProvider({ name: 'Browser wallet' }, window.ethereum);
    renderWallets();
  }, 400);
}

async function ensureChain(p) {
  let id = lower(await p.request({ method: 'eth_chainId' }));
  if (id === CHAIN_HEX) return true;
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
  } catch (e) {
    if (e && e.code === 4902) {
      await p.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: CHAIN_HEX, chainName: 'X Layer', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: CFG.rpc, blockExplorerUrls: ['https://www.oklink.com/x-layer'] }],
      });
    } else {
      setStatus('wrong-network', 'The wallet is on another network. Switch it to X Layer (chain 196) to send. Nothing was sent.');
      return false;
    }
  }
  id = lower(await p.request({ method: 'eth_chainId' }));
  if (id !== CHAIN_HEX) {
    setStatus('wrong-network', 'The wallet is on another network. Switch it to X Layer (chain 196) to send. Nothing was sent.');
    return false;
  }
  return true;
}

const picked = () => S.providers[Number($('wallet-pick').value || 0)] || S.providers[0];

// a change of the wallet choice drops the connection: Send then connects the wallet picked now, never the old one
function dropConnection() {
  S.account = null;
  S.provider = null;
  renderWallets();
}

async function connect() {
  if (!S.providers.length) {
    setStatus('no-wallet', 'No wallet found in this browser. Seal and check works without one. Sending needs a wallet on X Layer.');
    return false;
  }
  const chosen = picked();
  try {
    const accounts = await chosen.provider.request({ method: 'eth_requestAccounts' });
    if (!Array.isArray(accounts) || !/^0x[0-9a-fA-F]{40}$/.test(accounts[0] || '')) throw new Error('the wallet gave no account');
    S.provider = chosen.provider;
    S.account = lower(accounts[0]);
    document.body.dataset.wallet = 'connected';
    setText('wallet-line', `Connected: ${S.account}`);
    return await ensureChain(S.provider);
  } catch (e) {
    if (e && e.code === 4001) setStatus('rejected', 'The wallet request was rejected. Nothing was sent.');
    else setStatus('wallet-error', `The wallet did not connect: ${e && e.message ? e.message : String(e)}`);
    return false;
  }
}

// ------------------------------------------------------------------ seal and check

async function sealNote(from) {
  const text = $('note').value.trim();
  if (!text) {
    setStatus('empty', 'Write a note to seal.');
    return null;
  }
  const value = postageWei(); // throws with a plain message on bad input
  const reply = $('reply').value.trim();
  const acc = decode.accepting(await desk('accepting', S.site));
  if (/^0x0{64}$/.test(acc.key)) {
    const x = explainRevert({ name: 'NoUsableKey' });
    setStatus(x.state, x.text);
    return null;
  }
  const siteKey = fromHex(acc.key, 32);
  const recipients = [siteKey];
  if (DEMO_PUB && toHex(DEMO_PUB) !== lower(acc.key)) recipients.push(DEMO_PUB);
  const content = encodeNote({ body: deskNoteBody({ visitor: from, reply, text }), ts: Date.now() });
  // the desk endpoint the note is sealed from is kept with it, so each node is asked for it again before the send
  const deskFrom = S.deskEndpoint;
  const payload = seal({ content, recipients, to: S.site, from: deskFrom, hub: CFG.hub, ref: ZERO32, chainId: CFG.chainId });
  const digest = digestOf(fromHex(ZERO32), payload);
  const sealed = { payload, digest, key: acc.key, floor: acc.floor, deskFrom, from, value, data: encodeSubmit(S.site, ZERO32, payload, acc.key), slots: recipients.length };
  S.sealed = sealed;
  $('sealed').hidden = false;
  setText('sealed-size', `${payload.length} bytes`);
  setText('sealed-digest', digest);
  setText('sealed-as', from === PREVIEW_FROM ? `a preview from ${from}. Your wallet address replaces it when you send.` : from);
  setText('sealed-slots', recipients.length === 2 ? "2: the site owner's key and the public demo key" : "1: the site owner's key");
  setText('sealed-hex', toHex(payload));
  setText('sim-result', 'checking');
  return sealed;
}

async function simulate(sealed, from, override) {
  try {
    const out = await ethCall(CFG.desk, sealed.data, { from, value: sealed.value, override });
    const idx = decode.uint(out);
    setText('sim-result', `The desk would accept this note (simulated inbox index ${idx}).`);
    return { ok: true, idx };
  } catch (e) {
    const x = explainError(e);
    setText('sim-result', `The desk would refuse this note. ${x.text}`);
    setStatus(x.state, x.text);
    return { ok: false, x };
  }
}

async function estimateGas(sealed, from, override) {
  try {
    const tx = { from, to: CFG.desk, data: sealed.data, value: toQuantity(sealed.value) };
    const [g, price] = await Promise.all([
      rpc.call('eth_estimateGas', override ? [tx, 'latest', override] : [tx, 'latest']),
      rpc.call('eth_gasPrice'),
    ]);
    const gas = BigInt(g);
    const p = BigInt(price);
    setText('gas', `about ${gas} gas. At ${formatUnits(p, 9)} gwei that is about ${formatOkbUp(gas * p, 9)} OKB (node estimate, rounded up)`);
  } catch {
    setText('gas', 'estimate unavailable from the node');
  }
}

async function onSeal() {
  if (S.busy) return;
  S.busy = true;
  updateSendButton();
  try {
    const from = S.account || PREVIEW_FROM;
    // before a wallet is connected, the check runs with a balance override for the preview sender
    const override = S.account ? undefined : { [PREVIEW_FROM]: { balance: toQuantity(2n * 10n ** 18n) } };
    const sealed = await sealNote(from);
    if (!sealed) return;
    const r = await simulate(sealed, from, override);
    if (r.ok) {
      setStatus('sealed', `Sealed in this browser. Digest ${sealed.digest}. The desk would accept it.`);
      await estimateGas(sealed, from, override);
    }
  } catch (e) {
    if (e instanceof Error && /postage/i.test(e.message) && !(e instanceof RevertError)) setStatus('bad-postage', e.message);
    else showError(e);
  } finally {
    S.busy = false;
    updateSendButton();
  }
}

// ------------------------------------------------------------------ send and receipt

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForReceipt(hash) {
  for (let i = 0; i < 150; i++) {
    try {
      const r = await rpc.call('eth_getTransactionReceipt', [hash]);
      if (r && r.blockNumber) return r;
    } catch (e) {
      if (!(e instanceof RpcDownError || e instanceof RpcError)) throw e;
    }
    await sleep(2000);
  }
  return null;
}

async function enoughBalance(sealed) {
  let bal;
  try {
    bal = BigInt(await rpc.call('eth_getBalance', [S.account, 'latest']));
  } catch {
    return true; // unknown balance: the desk check that follows still runs and reports what the node says
  }
  if (bal >= sealed.value) return true;
  setStatus('low-balance', `This account holds ${okb(bal)} on X Layer. The postage is ${okb(sealed.value)}, plus gas. Add OKB to send.`);
  return false;
}

// right before the wallet is asked to send, the hub implementation is read again, then each node is asked on its own
// (nodesAgree), then the wallet's network and its account are read again, after the node answers, so a wallet change
// while a slow node answers still stops the send. A change, or a read that fails, stops the send: nothing is sent on a
// value that could not be confirmed. The line for the screen from nodesAgree is returned.
async function confirmBeforeSend(sealed) {
  let impl;
  try {
    impl = decode.address(await rpc.call('eth_getStorageAt', [CFG.hub, IMPL_SLOT, 'latest']));
  } catch (e) {
    setStatus('impl-unknown', `The hub implementation could not be read just before sending, so nothing was sent. ${explainError(e).text}`);
    return false;
  }
  setText('impl-read', short(impl));
  if (lower(impl) !== lower(CFG.hubImplementation)) {
    S.implOk = false;
    $('impl-warning').hidden = false;
    setStatus('impl-differs', 'The hub implementation changed after this page loaded. Nothing was sent. You can read the inbox. Sending is paused.');
    return false;
  }
  const checkedOn = await nodesAgree(sealed);
  if (!checkedOn) return false;
  if (!(await walletUnchanged(sealed))) return false; // guard: the wallet is read again after the node answers
  return checkedOn;
}

// the wallet's network and account, read again just before the send
async function walletUnchanged(sealed) {
  let chain;
  let accounts;
  try {
    chain = lower(await S.provider.request({ method: 'eth_chainId' }));
    accounts = await S.provider.request({ method: 'eth_accounts' });
  } catch (e) {
    setStatus('wallet-error', `The wallet could not be read just before sending, so nothing was sent: ${e && e.message ? e.message : String(e)}`);
    return false;
  }
  if (chain !== CHAIN_HEX) {
    setStatus('wrong-network', 'The wallet moved to another network before sending. Switch it back to X Layer (chain 196) and send again. Nothing was sent.');
    return false;
  }
  if (!Array.isArray(accounts) || lower(accounts[0] || '') !== lower(sealed.from)) {
    setStatus('account-changed', 'The wallet account changed after the note was sealed. Nothing was sent. Send again to seal it for the new account.');
    return false;
  }
  return true;
}

// every configured node is asked on its own for the hub implementation, whether the desk accepts notes for the site,
// the site's key and floor, and the desk endpoint. Each node that answers must equal what the note was sealed and
// priced with, so one node that lies cannot pick the key a note is sealed to, the desk endpoint it is sealed from, or
// the postage it pays, and a node that says the desk is closed stops the send. A node that does not answer (network
// error, timeout, refused by the browser, bad JSON, another chain, a node-side refusal) does not block and is named on
// screen: both hosts are run by one operator, so the check guards against one faulty host, and a send should not wait
// on both. No answer at all stops the send. A node that disagreed and then does not answer a later read still disagrees.
// Returns the line shown before the wallet is asked and on the receipt, or false when nothing may be sent.
async function nodesAgree(sealed) {
  const silent = [];
  let confirmed = 0;
  for (const node of NODES) {
    const differs = [];
    try {
      const impl = decode.address(await node.rpc.call('eth_getStorageAt', [CFG.hub, IMPL_SLOT, 'latest']));
      if (lower(impl) !== lower(CFG.hubImplementation)) differs.push(`hub implementation ${impl}`); // guard: node implementation
      if (!differs.length) {
        const acc = decode.accepting(await node.rpc.call('eth_call', [{ to: CFG.desk, data: calldata('accepting', S.site) }, 'latest']));
        if (!acc.ok) differs.push('the desk closed for this site'); // guard: node accepting
        if (lower(acc.key) !== lower(sealed.key)) differs.push(`site key ${acc.key}`); // guard: node key
        if (acc.floor !== sealed.floor || acc.floor !== S.floor) differs.push(`floor ${okb(acc.floor)}`); // guard: node floor
        // the note is sealed from the desk endpoint read at load; a node that reports another one disagrees
        const dEp = decode.bytes32(await node.rpc.call('eth_call', [{ to: CFG.desk, data: calldata('deskEndpoint') }, 'latest']));
        if (lower(dEp) !== lower(sealed.deskFrom)) differs.push(`desk endpoint ${dEp}`); // guard: node desk endpoint
      }
    } catch (e) {
      // a revert is an answer: the desk read of this site failed on this node while it worked at load
      if (e instanceof RevertError) differs.push(`a refusal to read the site (${decodeRevert(e.data).name})`); // guard: a node revert is a disagreement
      else if (e instanceof RpcDownError || e instanceof RpcError) {
        silent.push(node.host); // guard: a node that does not answer is named and not counted
        if (!differs.length) continue; // guard: a node that disagreed and then went silent still disagrees
      } else differs.push(`an answer that could not be read (${e && e.message ? e.message : String(e)})`); // guard: an unreadable node answer is a disagreement
    }
    if (differs.length) {
      setStatus('node-disagrees', `${node.host} reports ${differs.join(', ')}, not what this note was sealed and priced with. The nodes disagree, so nothing was sent. Reload the page to read the site again.`);
      return false;
    }
    confirmed++;
  }
  if (confirmed === 0) { // guard: at least one node confirms
    setStatus('node-unconfirmed', `No X Layer node confirmed the site key and floor just before sending (${silent.join(' and ')} did not answer), so nothing was sent. Try again in a moment.`);
    return false;
  }
  return `Checked on ${confirmed} of ${NODES.length} node${NODES.length === 1 ? '' : 's'}${silent.length ? `; ${silent.join(' and ')} did not answer` : ''}`;
}

async function onSend() {
  if (S.busy || !S.canSend || !S.implOk) return;
  S.busy = true;
  updateSendButton();
  let hash = null;
  try {
    // the wallet asked to send is the one connected, and it is the one picked now
    if (S.account && S.provider !== picked().provider) dropConnection();
    if (!S.account && !(await connect())) return;
    if (!(await ensureChain(S.provider))) return;
    // seal for the account the wallet will send from right now, so the claim in the note names the payer
    const now = await S.provider.request({ method: 'eth_accounts' });
    if (!Array.isArray(now) || !/^0x[0-9a-fA-F]{40}$/.test(now[0] || '')) {
      S.account = null;
      setStatus('wallet-error', 'The wallet shows no account now. Connect it again.');
      return;
    }
    if (lower(now[0]) !== S.account) {
      S.account = lower(now[0]);
      setText('wallet-line', `Connected: ${S.account}`);
    }
    const sealed = await sealNote(S.account);
    if (!sealed) return;
    if (!(await enoughBalance(sealed))) return;
    const sim = await simulate(sealed, S.account);
    if (!sim.ok) return;
    await estimateGas(sealed, S.account);
    const checkedOn = await confirmBeforeSend(sealed);
    if (!checkedOn) return;
    setStatus('confirm', `${checkedOn}. Confirm the transaction in your wallet.`);
    try {
      hash = await S.provider.request({
        method: 'eth_sendTransaction',
        params: [{ from: S.account, to: CFG.desk, data: sealed.data, value: toQuantity(sealed.value), chainId: CHAIN_HEX }],
      });
    } catch (e) {
      if (e && e.code === 4001) setStatus('rejected', 'You rejected the transaction in the wallet. Nothing was sent or charged.');
      else {
        const data = revertDataOf(e);
        if (data) showError(new RevertError(data));
        else setStatus('wallet-error', `The wallet did not send: ${e && e.message ? e.message : String(e)}`);
      }
      return;
    }
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`the wallet returned no transaction hash (${String(hash).slice(0, 80)})`);
    S.lastSend = { hash: lower(hash), sealed, receipt: null, checkedOn };
    startReceipt(S.lastSend);
    await settle(S.lastSend);
  } catch (e) {
    if (S.lastSend && hash && S.lastSend.hash === lower(hash)) sendUnknown(S.lastSend, e);
    else if (e instanceof Error && /postage/i.test(e.message) && !(e instanceof RevertError)) setStatus('bad-postage', e.message);
    else showError(e);
  } finally {
    S.busy = false;
    updateSendButton();
  }
}

// the transaction hash goes on screen as soon as the wallet returns it; later reads add to the receipt, never remove it
function startReceipt(send) {
  const box = $('receipt');
  box.classList.remove('show');
  for (const id of ['r-block', 'r-index', 'r-digest-hub', 'r-match', 'r-postage', 'r-site', 'r-desk', 'r-sender']) setText(id, 'not read yet');
  $('r-match').dataset.match = '';
  setText('r-digest-sealed', send.sealed.digest);
  setText('r-nodes', send.checkedOn);
  const a = $('r-tx');
  a.textContent = send.hash;
  if (CFG.explorerTx) a.href = CFG.explorerTx + send.hash;
  else a.removeAttribute('href');
  $('receipt-retry').hidden = true;
  box.hidden = false;
}

function sendUnknown(send, e) {
  const x = explainError(e);
  setStatus('receipt-unknown', `Transaction ${send.hash} was sent. Its result could not be read yet: ${x.text} Check again, or look it up on the explorer, before sending again.`);
  $('receipt-retry').hidden = false;
}

function receiptProblem(r, send) {
  if (lower(r.transactionHash || '') !== send.hash) return `the node answered with a receipt for ${String(r.transactionHash)}, not for this transaction.`;
  if (r.status !== '0x1' && r.status !== '0x0') return 'the node answered with a receipt without a clear status.';
  if (lower(r.to || '') !== lower(CFG.desk)) return 'the receipt names another contract than the desk.';
  if (lower(r.from || '') !== lower(send.sealed.from)) return 'the receipt names another sender than this wallet.';
  return null;
}

async function settle(send) {
  $('receipt-retry').hidden = true;
  if (!send.receipt) {
    setStatus('pending', `Sent. Waiting for ${NET} to include transaction ${send.hash}.`);
    const r = await waitForReceipt(send.hash);
    if (!r) {
      setStatus('pending-unknown', `Transaction ${send.hash} is not included yet, or the node could not tell. Check again, or look it up on the explorer, before sending again.`);
      $('receipt-retry').hidden = false;
      return;
    }
    // a receipt is kept when it is this transaction's, from this wallet to the desk, with a clear status;
    // anything else is unknown and is read again on "Check again"
    const bad = receiptProblem(r, send);
    if (bad) {
      sendUnknown(send, new Error(bad));
      return;
    }
    send.receipt = r;
  }
  const receipt = send.receipt;
  setText('r-block', BigInt(receipt.blockNumber).toString());
  if (receipt.status === '0x0') {
    let why = 'The reason could not be read.';
    try {
      await ethCall(CFG.desk, send.sealed.data, { from: send.sealed.from, value: send.sealed.value, block: receipt.blockNumber });
    } catch (e) {
      if (e instanceof RevertError) why = `Likely reason: ${explainRevert(decodeRevert(e.data)).text}`;
    }
    setStatus('failed', `The transaction failed and the postage was not charged. ${why}`);
    return;
  }
  await verifyDelivery(send);
}

async function verifyDelivery(send) {
  const { hash, receipt, sealed } = send;
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  let d = null;
  for (const l of logs) {
    if (lower(l.address) !== lower(CFG.desk)) continue;
    const x = decodeDelivered(l);
    if (x && lower(x.site) === lower(S.site)) d = x;
  }
  if (!d) {
    setStatus('failed', `Transaction ${hash} was included, but it holds no delivery record from the desk.`);
    return;
  }
  setText('r-index', d.inboxIndex.toString());
  setText('r-postage', okb(d.postage));
  setText('r-site', okb(d.siteShare));
  setText('r-desk', okb(d.deskShare));
  // read the inbox and the desk receipt at the block that included the note
  const at = { block: receipt.blockNumber };
  let entry = null;
  try {
    entry = decode.inboxAt(await ethCall(CFG.hub, calldata('inboxAt', S.site, d.inboxIndex), at));
  } catch (e) {
    if (!(e instanceof RevertError)) return sendUnknown(send, e); // a revert (OutOfRange) means no entry; anything else is unknown
  }
  let rc;
  try {
    rc = decode.receiptOf(await ethCall(CFG.desk, calldata('receiptOf', S.site, d.inboxIndex), at));
  } catch (e) {
    return sendUnknown(send, e);
  }
  // the desk receipt must name this wallet, this postage and the site share of the delivery record
  if (lower(rc.sender) !== lower(sealed.from) || rc.postage !== sealed.value || rc.siteShare !== d.siteShare) { // guard: desk receipt equals this send
    return sendUnknown(send, new Error(`the desk receipt names payer ${rc.sender} and postage ${okb(rc.postage)}, not this send.`));
  }
  const stored = entry ? entry.digest : null;
  const fromDesk = entry && lower(entry.from) === lower(S.deskContainer);
  // the delivery record must also name this wallet and this postage
  const sameDelivery = d.postage === sealed.value && lower(d.sender) === lower(sealed.from);
  const match = digestMatches(sealed.digest, stored) && fromDesk && sameDelivery;
  setText('r-digest-hub', stored || 'no inbox entry at this index');
  const m = $('r-match');
  m.dataset.match = match ? 'yes' : 'no';
  m.textContent = match
    ? 'Match. The inbox holds the note this browser sealed, from the desk.'
    : sameDelivery
      ? 'No match. The inbox entry at this index is not the note this browser sealed.'
      : 'No match. The delivery record names another payer or postage than this send.';
  setText('r-sender', TEST_SENDERS.has(lower(rc.sender)) ? `${rc.sender} (test send)` : rc.sender);
  $('receipt-retry').hidden = true;
  const box = $('receipt');
  box.scrollIntoView({ block: 'start' });
  desk('deliveries').then(decode.uint).then((n) => setText('count-deliveries', n.toString())).catch(() => setText('count-deliveries', 'could not read'));
  if (match) {
    setText('postmark-date', new Date().toISOString().slice(0, 10));
    box.classList.remove('show');
    void box.offsetWidth; // restart the postmark
    box.classList.add('show');
    setStatus('included', `Delivered. Inbox index ${d.inboxIndex}, digest ${sealed.digest}.`);
  } else {
    setStatus('digest-mismatch', `The transaction was included, but the inbox entry at index ${d.inboxIndex} does not match the sealed note.`);
  }
  await loadInbox(d.inboxIndex).catch(inboxError);
}

async function onRecheck() {
  if (S.busy || !S.lastSend) return;
  S.busy = true;
  updateSendButton();
  try {
    await settle(S.lastSend);
  } catch (e) {
    sendUnknown(S.lastSend, e);
  } finally {
    S.busy = false;
    updateSendButton();
  }
}

// an inbox read that fails is shown in the inbox, so it never hides the receipt's status line
function inboxError(e) {
  if (!$('inbox-list')) return;
  const li = document.createElement('li');
  li.className = 'entry';
  li.dataset.error = '1';
  li.textContent = `The inbox could not be read: ${explainError(e).text}`;
  $('inbox-list').append(li);
}

// ------------------------------------------------------------------ demo inbox

const NOTE_FROM = /^Front Desk note from (0x[0-9a-f]{40})$/m;
// Sent logs to one site in one block that the page reads at most; the desk lets one sender send once a minute
const MAX_BLOCK_LOGS = 500;

async function loadInbox(focus) {
  if (!S.site) return;
  const count = decode.uint(await hub('inboxCount', S.site));
  setText('count-inbox', count.toString());
  const list = $('inbox-list');
  if (!list) return; // no demo key: no demo inbox
  list.replaceChildren();
  if (count === 0n) {
    const li = document.createElement('li');
    li.className = 'entry';
    li.textContent = 'No notes in this inbox yet.';
    list.append(li);
    return;
  }
  const lowest = count > 5n ? count - 5n : 0n;
  for (let i = count - 1n; i >= lowest; i--) {
    const li = document.createElement('li');
    li.className = 'entry';
    li.dataset.index = i.toString();
    list.append(li);
    const entry = decode.inboxAt(await hub('inboxAt', S.site, i));
    const meta = document.createElement('p');
    meta.className = 'meta';
    const isDesk = lower(entry.from) === lower(S.deskContainer);
    if (isDesk) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'Desk note';
      meta.append(tag);
    }
    meta.append(`#${i} · block ${entry.blockNumber} · ${new Date(Number(entry.timestamp) * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC · digest ${short(entry.digest)}`);
    li.append(meta);
    if (!isDesk) {
      const p = document.createElement('p');
      p.className = 'claim';
      p.textContent = `Sent directly by container ${entry.from}, not through the desk.`;
      li.append(p);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Open with the demo key';
    btn.addEventListener('click', () => openEntry(li, i, entry).catch((e) => showOpenError(li, e)));
    li.append(btn);
    if (focus !== undefined && i === BigInt(focus)) await openEntry(li, i, entry).catch((e) => showOpenError(li, e));
    if (i === 0n) break;
  }
}

function showOpenError(li, e) {
  const p = document.createElement('p');
  p.className = 'claim';
  p.dataset.payer = 'differs';
  p.textContent = `Could not open: ${e && e.message ? e.message : String(e)}`;
  li.append(p);
}

async function openEntry(li, i, entry) {
  const bn = toQuantity(entry.blockNumber);
  const logs = await rpc.call('eth_getLogs', [{ fromBlock: bn, toBlock: bn, address: CFG.hub, topics: [TOPIC.Sent[0], S.site] }]);
  if (Array.isArray(logs) && logs.length > MAX_BLOCK_LOGS) throw new Error(`the node answered ${logs.length} logs for one block; more than ${MAX_BLOCK_LOGS} are not read`);
  let sent = null;
  for (const l of logs || []) {
    const x = decodeSent(l);
    if (x && x.inboxIndex === i) sent = x;
  }
  if (!sent) throw new Error('the hub log for this entry was not found');
  if (!digestMatches(digestOf(fromHex(sent.ref), sent.payload), entry.digest)) throw new Error('the logged note does not match the inbox digest');
  for (const old of li.querySelectorAll('.bubble, .claim, .sealed-peek')) old.remove();
  const peek = document.createElement('p');
  peek.className = 'meta sealed-peek';
  peek.textContent = `Sealed, ${sent.payload.length} bytes: ${toHex(sent.payload.slice(0, 24))}…`;
  li.append(peek);
  if (!DEMO_SECRET) throw new Error('this page has no demo key');
  let opened;
  try {
    opened = open({ payload: sent.payload, secretKey: DEMO_SECRET, to: S.site, from: toHex(endpoint(entry.from)), hub: CFG.hub, ref: sent.ref, chainId: CFG.chainId });
  } catch (e) {
    if (e instanceof SealError && e.code === 'not-for-key') throw new Error('this note was not sealed to the demo key');
    throw e;
  }
  let body;
  try {
    const m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened.content));
    body = typeof m.body === 'string' ? m.body : '';
  } catch {
    throw new Error('the opened note is not a TAP-10 message');
  }
  const rc = decode.receiptOf(await desk('receiptOf', S.site, i));
  const claimed = NOTE_FROM.exec(body)?.[1] ?? null;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.dataset.opened = '1';
  bubble.textContent = body;
  li.append(bubble);
  const c = document.createElement('p');
  c.className = 'claim';
  if (claimed && lower(claimed) === lower(rc.sender)) {
    c.dataset.payer = 'matches';
    c.textContent = `From ${rc.sender}, the account that paid ${okb(rc.postage)}.${TEST_SENDERS.has(lower(rc.sender)) ? ' Test send.' : ''}`;
  } else {
    c.dataset.payer = 'differs';
    c.textContent = `Payer differs from the claimed sender. Paid by ${rc.sender}.`;
  }
  li.append(c);
  btnLabel(li);
}

function btnLabel(li) {
  const b = li.querySelector('button');
  if (b) b.textContent = 'Opened with the demo key';
}

// ------------------------------------------------------------------ wire up

$('postage').addEventListener('input', updateSplit);
$('seal').addEventListener('click', onSeal);
$('send').addEventListener('click', onSend);
$('connect').addEventListener('click', async () => {
  if (S.busy) return;
  S.busy = true;
  updateSendButton();
  try {
    if (await connect()) setStatus('connected', `Wallet connected on X Layer: ${S.account}.`);
  } finally {
    S.busy = false;
    updateSendButton();
  }
});
$('retry').addEventListener('click', load);
$('receipt-retry').addEventListener('click', onRecheck);
if ($('inbox-refresh')) $('inbox-refresh').addEventListener('click', () => loadInbox().catch(inboxError));
$('wallet-pick').addEventListener('change', dropConnection); // guard: a new wallet choice drops the connection
discoverWallets();
load();
