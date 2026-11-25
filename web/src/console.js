// Front Desk owner console. The owner's session steps on X Layer, one click and one wallet signature each: two
// circuits bought, taped out and opened, the site key, the desk deployed and read back, the hand-over, the switch-on,
// the consent message, the visitor's postage, the two withdrawals, then the gateway name and the site files.
// Before a send each step reads its fee and state from the node, checks the call with eth_call, checks the plan against
// the cap and the balance, asks every node again (the node rule of the note page), and reads the wallet last. After a
// send it reads the receipt and the balance before and after on every node that answers, and stops the flow on any
// difference. It never resends. The browser keeps transaction hashes and nothing else. Every chain value is shown
// with textContent; a failed read is unknown, never zero.
import { IMPL_SLOT, decode, decodeRevert, formatOkb, toQuantity } from './abi.js';
import { createRpc, RevertError, RpcDownError, RpcError, revertDataOf } from './rpc.js';
import {
  SEL, TOPICS, callData, deskArgs, consentPayload, checksummedOrNull, expectedDrop, FeeUnknown, mintedTokenIds,
  withdrawnAmount, chunksOf, CHUNK, CHUNKS_MAX, SEGMENT, decodeFileInfo, dynAt, bytesOf, sha256Hex, keccakHex, siteName,
  NETLIST, XLAYER_CHAIN_BIT, utf8,
} from './console-abi.js';

const CFG = JSON.parse(document.getElementById('fd-config').textContent);
const $ = (id) => document.getElementById(id);
const lower = (s) => String(s).toLowerCase();
const CHAIN_HEX = '0x' + CFG.chainId.toString(16);
const rpc = createRpc(CFG.rpc, { chainId: CHAIN_HEX });
const CAP = BigInt(CFG.capWei);
const FLOOR = BigInt(CFG.floorWei);
const PATH = 'index.html';
const CTYPE = 'text/html; charset=utf-8';
const ZERO_ADDR = '0x' + '0'.repeat(40);

// ------------------------------------------------------------------ small helpers

class Stop extends Error {
  constructor(state, text) {
    super(text);
    this.name = 'Stop';
    this.state = state;
  }
}

const okb = (wei) => (wei === null || wei === undefined ? 'unknown' : `${formatOkb(wei)} OKB`);
const signedOkb = (wei) => (wei < 0n ? `-${formatOkb(-wei)} OKB` : `${formatOkb(wei)} OKB`);
const okbWei = (wei) => (wei === null || wei === undefined ? 'unknown' : `${formatOkb(wei)} OKB (${wei} wei)`);
const q = (n) => '0x' + BigInt(n).toString(16);
const msgOf = (e) => (e && e.message ? e.message : String(e));

function setStatus(state, text) {
  const el = $('status');
  el.dataset.state = state;
  el.textContent = text;
  document.body.dataset.state = state;
}

function hexQty(v) {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]+$/.test(v)) throw new Error(`answer ${String(v).slice(0, 40)} is not a hex number`);
  return BigInt(v);
}

const ec = (r, to, data, block = 'latest') => r.call('eth_call', [{ to, data }, block]);
const rUint = (to, data) => async (r) => decode.uint(await ec(r, to, data)).toString();
const rAddr = (to, data) => async (r) => lower(decode.address(await ec(r, to, data)));
const rBool = (to, data) => async (r) => String(decode.bool(await ec(r, to, data)));
const rB32 = (to, data) => async (r) => lower(decode.bytes32(await ec(r, to, data)));
const rSlot = (to) => async (r) => lower(decode.address(await r.call('eth_getStorageAt', [to, IMPL_SLOT, 'latest'])));
const rBalance = (a, block) => async (r) => hexQty(await r.call('eth_getBalance', [a, block])).toString();
const rCodeHash = (a) => async (r) => {
  const code = await r.call('eth_getCode', [a, 'latest']);
  if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) throw new Error('code answer is not hex');
  return code === '0x' ? 'none' : keccakHex(bytesOf(code));
};

async function readVia(r, reads) {
  const out = {};
  for (const [name, read] of reads) out[name] = await read(r);
  return out;
}

// ------------------------------------------------------------------ the node rule

// Every configured node is asked on its own, with a fresh client, for the same reads. With `expected` each node's
// answers must equal what the step was planned with; without it the nodes that answer must give the same answers. A
// node that does not answer (network error, timeout, refused by the browser, bad JSON, another chain, a node-side
// refusal) does not block and is named. A revert or an answer that cannot be read, from a node that did answer, is a
// disagreement. A node that disagreed and then did not answer a later read still disagrees. No answer at all stops.
async function onNodes(reads, expected) {
  const nodes = CFG.rpc.map((url) => ({ host: new URL(url).host, rpc: createRpc([url], { chainId: CHAIN_HEX }) }));
  const want = expected ? { ...expected } : {};
  const silent = [];
  let confirmed = 0;
  for (const node of nodes) {
    const differs = [];
    try {
      for (const [name, read] of reads) {
        const v = String(await read(node.rpc));
        if (!(name in want)) want[name] = v;
        else if (v !== want[name]) differs.push(`${name} ${v.slice(0, 120)}`); // guard: node value
      }
    } catch (e) {
      if (e instanceof RevertError) differs.push(`a refusal to answer (${decodeRevert(e.data).name})`); // guard: a node revert is a disagreement
      else if (e instanceof RpcDownError || e instanceof RpcError) {
        silent.push(node.host); // guard: a node that does not answer is named and not counted
        if (!differs.length) continue; // guard: a node that disagreed and then went silent still disagrees
      } else differs.push(`an answer that could not be read (${msgOf(e)})`); // guard: an unreadable node answer is a disagreement
    }
    if (differs.length) {
      throw new Stop('node-disagrees', `${node.host} reports ${differs.join(', ')}, not what the other reads gave. The nodes disagree, so nothing was sent. Read the chain again before you retry.`);
    }
    confirmed++;
  }
  if (confirmed === 0) { // guard: at least one node confirms
    throw new Stop('node-unconfirmed', `No X Layer node confirmed this step (${silent.join(' and ')} did not answer), so nothing was sent. Try again in a moment.`);
  }
  const line = `Checked on ${confirmed} of ${nodes.length} node${nodes.length === 1 ? '' : 's'}${silent.length ? `; ${silent.join(' and ')} did not answer` : ''}`;
  $('w-nodes').textContent = line;
  return { values: want, line };
}

// ------------------------------------------------------------------ state

const S = {
  providers: [],
  provider: null,
  account: null,
  busy: false,
  stopped: null, // set when a check after a send failed: nothing more is sent from this page until it is reloaded
  txs: [], // saved transactions with a receipt: { hash, kind, tx, receipt, ok, block, index }
  pending: [], // saved transactions not included yet: { hash, kind }
  unknown: [], // saved hashes no node knows, or that are not this console's
  pasted: [], // circuit token ids the owner pasted (kept in memory, the storage holds hashes)
  ids: [], // circuit token ids: [desk, site]
  desk: null, // the deployed desk whose read-back passed
  deskFailed: null, // { address, text } of a deployed desk whose read-back failed
  chain: {},
  lock: null,
  sticky: {}, // the last result of a click, per step: { state, text }
  file: null, // { bytes, sha, name }
  fileDone: null,
  transistors: null,
  nandId: null,
};

const storeKey = () => `front-desk-console/${CFG.chainId}/${S.account}`;
function savedHashes() {
  try {
    const v = JSON.parse(localStorage.getItem(storeKey()) || '[]');
    return Array.isArray(v) ? v.filter((h) => typeof h === 'string' && /^0x[0-9a-f]{64}$/.test(h)) : [];
  } catch {
    return [];
  }
}
function saveHash(h) {
  const all = savedHashes();
  if (!all.includes(h)) all.push(h);
  localStorage.setItem(storeKey(), JSON.stringify(all));
}

const ok = (kind) => S.txs.filter((t) => t.ok && t.kind === kind);

/** What a saved transaction of this account did, from its target and selector. Null when it is not a console step. */
function kindOf(tx) {
  if (!tx || lower(tx.from) !== S.account) return null;
  const input = lower(tx.input || tx.data || '0x');
  const s = input.slice(0, 10);
  const to = tx.to ? lower(tx.to) : null;
  if (to === null) return 'deploy';
  if (input === '0x') return 'fund';
  if (S.transistors && to === S.transistors && s === SEL.mint) return 'mint';
  if (to === CFG.processor && s === SEL.tapeout) return 'tapeout';
  if (to === CFG.opener && s === SEL.open) return 'open';
  if (to === CFG.hub && s === SEL.publishKey) return 'key';
  if (to === CFG.processor && s === SEL.safeTransferFrom) return 'handover';
  if (to === CFG.hub && s === SEL.hubSend) return 'consent';
  if (s === SEL.switchOn) return 'switch-on';
  if (s === SEL.withdrawSite) return 'withdraw-site';
  if (s === SEL.withdrawDesk) return 'withdraw-desk';
  if (to === CFG.binding && s === SEL.bind) return 'bind';
  if (to === CFG.registry && (s === SEL.putFile || s === SEL.appendChunk)) return 'file';
  return null;
}

async function loadSaved() {
  const txs = [];
  const pending = [];
  const unknown = [];
  const confirm = [];
  const keys = {};
  for (const h of savedHashes()) {
    const tx = await rpc.call('eth_getTransactionByHash', [h]);
    const kind = kindOf(tx);
    if (!tx || !kind || lower(tx.hash) !== h) {
      unknown.push(h);
      continue;
    }
    if (!tx.blockNumber) {
      pending.push({ hash: h, kind });
      continue;
    }
    const r = await rpc.call('eth_getTransactionReceipt', [h]);
    if (!r || !r.blockNumber) {
      pending.push({ hash: h, kind });
      continue;
    }
    if (lower(r.transactionHash) !== h || lower(r.from) !== S.account) {
      unknown.push(h);
      continue;
    }
    keys[h] = receiptKey(r);
    confirm.push([h, async (n) => receiptKey(await n.call('eth_getTransactionReceipt', [h]))]);
    txs.push({ hash: h, kind, tx, receipt: r, ok: r.status === '0x1', block: BigInt(r.blockNumber), index: BigInt(r.transactionIndex || '0x0') });
  }
  // every saved receipt (status, logs, contract address) is the one every answering node reports, because the token
  // ids, the desk address and the done steps are taken from them
  if (confirm.length) await onNodes(confirm, keys); // guard: saved receipts are confirmed on every node
  txs.sort((a, b) => (a.block === b.block ? (a.index < b.index ? -1 : 1) : a.block < b.block ? -1 : 1));
  S.txs = txs;
  S.pending = pending;
  S.unknown = unknown;
  // circuit token ids: the tape-out receipts in chain order (desk, then site). A pasted token id explains a held
  // circuit for the lock, but it never takes the desk or the site role: the paste order says nothing about the role.
  const ids = [];
  for (const t of ok('tapeout')) {
    const m = mintedTokenIds(t.receipt, CFG.processor, S.account);
    if (m.length === 1 && !ids.includes(m[0])) ids.push(m[0]);
  }
  S.ids = ids.slice(0, 2); // guard: circuit roles come from tape-out receipts, never from a pasted token id
}

/** The circuits this page knows of: the two roles from the receipts, then pasted token ids. */
const known = () => [...S.ids, ...S.pasted.filter((p) => !S.ids.includes(p))];

// ------------------------------------------------------------------ chain reads for the screen

async function refresh() {
  const c = { unknown: 0 };
  const tryR = async (f) => {
    try {
      return await f();
    } catch {
      c.unknown++;
      return null;
    }
  };
  const P = CFG.processor;
  if (!S.transistors) S.transistors = await tryR(() => rAddr(P, SEL.transistors)(rpc));
  if (S.nandId === null && S.transistors) S.nandId = await tryR(async () => BigInt(await rUint(S.transistors, SEL.NAND)(rpc)));
  const T = S.transistors;
  const u = async (to, data) => (to ? tryR(async () => BigInt(await rUint(to, data)(rpc))) : null);
  c.mintPrice = await u(T, SEL.mintPrice);
  c.protocolFee = await u(T, SEL.protocolFee);
  c.transistorCost = c.mintPrice !== null && c.protocolFee !== null ? c.mintPrice + c.protocolFee : null;
  c.tapeoutFee = await u(P, SEL.TAPEOUT_FEE);
  c.openFee = await u(CFG.opener, SEL.FEE);
  c.gasPrice = await tryR(async () => hexQty(await rpc.call('eth_gasPrice', [])));
  if (S.account) {
    try {
      await loadSaved();
      c.savedRead = true;
    } catch {
      c.unknown++;
      c.savedRead = false;
    }
    const A = S.account;
    c.balance = await tryR(async () => BigInt(await rBalance(A, 'latest')(rpc)));
    c.nand = T && S.nandId !== null ? await u(T, callData('balanceOf1155', A, S.nandId)) : null;
    c.circuitsHeld = await u(P, callData('balanceOf721', A));
    c.holders = [];
    for (const id of known()) c.holders.push(await tryR(() => rAddr(P, callData('ownerOf', id))(rpc)));
    const [deskId, siteId] = S.ids;
    if (deskId !== undefined) c.deskOpened = await tryR(async () => (await rBool(CFG.opener, callData('isOpened', P, deskId))(rpc)) === 'true');
    if (siteId !== undefined) {
      c.siteOpened = await tryR(async () => (await rBool(CFG.opener, callData('isOpened', P, siteId))(rpc)) === 'true');
      c.siteKey = await tryR(async () => decode.keyFor(await ec(rpc, CFG.hub, callData('keyFor', P, siteId))));
      c.siteContainer = await tryR(() => rAddr(CFG.hub, callData('accountOf', P, siteId))(rpc));
      if (c.siteContainer) c.siteEp = await tryR(() => rB32(CFG.hub, callData('endpointOf', c.siteContainer))(rpc));
    }
    // the desk: the latest deployed address whose read-back passes
    S.desk = null;
    S.deskFailed = null;
    const deployed = ok('deploy').map((t) => lower(t.receipt.contractAddress || '')).filter((a) => /^0x[0-9a-f]{40}$/.test(a)).reverse();
    for (const a of deployed) {
      try {
        await deskReadBack(a);
        S.desk = a;
        break;
      } catch (e) {
        if (e instanceof Stop && e.state === 'readback-failed') {
          if (!S.deskFailed) S.deskFailed = { address: a, text: e.message };
        } else c.unknown++;
      }
    }
    if (S.desk) {
      const D = S.desk;
      c.deskHolder = deskId !== undefined ? await tryR(() => rAddr(P, callData('ownerOf', deskId))(rpc)) : null;
      c.deskEp = await tryR(() => rB32(D, SEL.deskEndpoint)(rpc));
      c.deskBalance = await u(D, SEL.deskBalance);
      c.deliveries = await u(D, SEL.deliveries);
      if (c.siteEp) {
        c.siteOf = await tryR(async () => decode.siteOf(await ec(rpc, D, callData('siteOf', c.siteEp))));
        c.siteBalance = await u(D, callData('siteBalance', c.siteEp));
        c.accepting = await tryR(async () => decode.accepting(await ec(rpc, D, callData('accepting', c.siteEp))));
      }
    }
    if (c.siteContainer) {
      c.live = await tryR(async () => (await rBool(CFG.binding, callData('isContainerLive', c.siteContainer))(rpc)) === 'true');
      c.paidUntil = await u(CFG.binding, callData('containerPaidUntil', c.siteContainer));
      c.monthlyFee = await u(CFG.binding, SEL.monthlyFee);
      c.fileInfo = await tryR(async () => decodeFileInfo(await ec(rpc, CFG.registry, callData('fileInfo', c.siteContainer, utf8(PATH)))));
    }
    S.lock = lockReason(c);
  }
  S.chain = c;
  render();
  return c;
}

// Lost storage: after a tape-out the NAND is spent, so a cleared browser would show step 1 as undone. When the account
// holds a circuit or a transistor that no saved hash explains, every paid step stays locked until the owner pastes the
// step's transaction hash or a circuit token id that is checked on chain.
function lockReason(c) {
  if (c.savedRead === false || c.circuitsHeld === null || c.nand === null || c.holders.some((h) => h === null)) {
    return 'The circuits and transistors this account holds could not be read, so paid steps are locked. Read the chain again.';
  }
  const explained = c.holders.filter((h) => h === S.account).length;
  if (c.circuitsHeld > BigInt(explained)) {
    return `This account holds ${c.circuitsHeld} circuit${c.circuitsHeld === 1n ? '' : 's'} of this processor and the saved transactions explain ${explained}. Paid steps are locked until you paste the tape-out transaction hash or the circuit token id below.`;
  }
  const spare = BigInt(Math.max(0, ok('mint').length - known().length));
  if (c.nand > spare) {
    return `This account holds ${c.nand} NAND transistor${c.nand === 1n ? '' : 's'} and the saved transactions explain ${spare}. Paid steps are locked until you paste the purchase transaction hash below.`;
  }
  return null;
}

// ------------------------------------------------------------------ the desk read-back

async function deskReadBack(address) {
  const deskId = S.ids[0];
  if (deskId === undefined) throw new Stop('readback-failed', 'The desk circuit token id is not known, so the desk cannot be read back.');
  const D = address;
  const reads = [
    ['code', rCodeHash(D)],
    ['owner', rAddr(D, SEL.owner)],
    ['hub', rAddr(D, SEL.hub)],
    ['deskCircuits', rAddr(D, SEL.deskCircuits)],
    ['deskTokenId', rUint(D, SEL.deskTokenId)],
    ['deskShareBps', rUint(D, SEL.deskShareBps)],
    ['minPostage', rUint(D, SEL.minPostage)],
    ['rateInterval', rUint(D, SEL.rateInterval)],
    ['circuitCodeLength', rUint(D, SEL.deskCodeLength)],
    ['circuitCodePrefixLength', rUint(D, SEL.circuitCodePrefixLength)],
    ['circuitCodePrefix', rB32(D, SEL.circuitCodePrefix)],
    ['retired', rBool(D, SEL.retired)],
    ['deskContainer', rAddr(D, SEL.deskContainer)],
    ['hubAccount', rAddr(CFG.hub, callData('accountOf', CFG.processor, deskId))],
  ];
  const { values } = await onNodes(reads, null);
  const want = {
    owner: S.account, hub: CFG.hub, deskCircuits: CFG.processor, deskTokenId: deskId.toString(), deskShareBps: String(CFG.desk.shareBps),
    minPostage: String(CFG.desk.minPostageWei), rateInterval: String(CFG.desk.rateInterval), circuitCodeLength: String(CFG.codeRule.length),
    circuitCodePrefixLength: String(CFG.codeRule.prefixLength), circuitCodePrefix: lower(CFG.codeRule.prefix), retired: 'false',
  };
  const bad = [];
  if (values.code === 'none') bad.push('no code at the address');
  for (const [k, v] of Object.entries(want)) if (values[k] !== v) bad.push(`${k} is ${values[k]}, not ${v}`);
  if (values.deskContainer !== values.hubAccount) bad.push(`deskContainer ${values.deskContainer} is not hub.accountOf(processor, ${deskId}) ${values.hubAccount}`);
  if (bad.length) { // guard: read-back
    throw new Stop('readback-failed', `The desk at ${D} does not read back as deployed: ${bad.join('; ')}. Do not hand the circuit to it: a desk with a wrong owner would keep it for good.`);
  }
  return values;
}

// ------------------------------------------------------------------ steps

const STEPS = [
  { id: 'desk-mint', kind: 'mint', paid: true, gas: 'mint' },
  { id: 'desk-tapeout', kind: 'tapeout', paid: true, gas: 'tapeout' },
  { id: 'desk-open', kind: 'open', paid: true, gas: 'open' },
  { id: 'site-mint', kind: 'mint', paid: true, gas: 'mint' },
  { id: 'site-tapeout', kind: 'tapeout', paid: true, gas: 'tapeout' },
  { id: 'site-open', kind: 'open', paid: true, gas: 'open' },
  { id: 'site-key', kind: 'key', gas: 'key' },
  { id: 'deploy', kind: 'deploy', gas: 'deploy' },
  { id: 'handover', kind: 'handover', gas: 'handover' },
  { id: 'switch-on', kind: 'switch-on', gas: 'switchOn' },
  { id: 'consent', kind: 'consent', gas: 'consent' },
  { id: 'fund', kind: 'fund', paid: true, gas: 'fund' },
  { id: 'note', kind: null },
  { id: 'withdraw-site', kind: 'withdraw-site', gas: 'withdraw' },
  { id: 'withdraw-desk', kind: 'withdraw-desk', gas: 'withdraw' },
  { id: 'bind', kind: 'bind', gas: 'bind' },
  { id: 'file', kind: 'file', gas: 'chunk' },
];
const STEP = Object.fromEntries(STEPS.map((s) => [s.id, s]));
const SESSION1 = STEPS.slice(0, 15).map((s) => s.id);

/** The step's state from the chain reads and the saved transactions: { state, text, amount }. */
function stepState(id) {
  const c = S.chain;
  const [deskId, siteId] = S.ids;
  const st = (state, text = '', amount) => ({ state, text, amount });
  if (!S.account) return st('not-yet', 'Connect the wallet.');
  const pend = S.pending.find((p) => p.kind === STEP[id].kind);
  if (pend) return st('pending', `Transaction ${pend.hash} is waiting to be included. It is not sent again.`);
  switch (id) {
    case 'desk-mint':
      if (known().length >= 1 || ok('mint').length >= 1) return st('done', S.ids.length ? `Spent on the desk circuit #${deskId}.` : 'Bought.', c.transistorCost);
      return st('ready', '', c.transistorCost);
    case 'desk-tapeout':
      if (S.ids.length >= 1) return st('done', `Desk circuit #${deskId}.`, c.tapeoutFee);
      if (known().length >= 1) return st('done', 'A pasted circuit is counted. Paste its tape-out transaction hash to use it as the desk circuit.', c.tapeoutFee);
      if (ok('mint').length < 1 && !(c.nand > 0n)) return st('not-yet', 'Step 1 comes before this one.', c.tapeoutFee);
      return st('ready', '', c.tapeoutFee);
    case 'desk-open':
      if (deskId === undefined) return st('not-yet', 'The desk circuit is taped out in step 2.', c.openFee);
      if (c.deskOpened === true) return st('done', `Container of #${deskId} opened.`, c.openFee);
      return st(c.deskOpened === null ? 'unknown' : 'ready', '', c.openFee);
    case 'site-mint':
      if (known().length >= 2 || ok('mint').length >= 2) return st('done', S.ids.length >= 2 ? `Spent on the site circuit #${siteId}.` : 'Bought.', c.transistorCost);
      if (c.deskOpened !== true) return st('not-yet', 'The desk container is opened in step 3.', c.transistorCost);
      return st('ready', '', c.transistorCost);
    case 'site-tapeout':
      if (S.ids.length >= 2) return st('done', `Site circuit #${siteId}.`, c.tapeoutFee);
      if (known().length >= 2) return st('done', 'A pasted circuit is counted. Paste its tape-out transaction hash to use it as the site circuit.', c.tapeoutFee);
      if (ok('mint').length < 2 && !(c.nand > 0n && known().length === 1)) return st('not-yet', 'Step 4 comes before this one.', c.tapeoutFee);
      return st('ready', '', c.tapeoutFee);
    case 'site-open':
      if (siteId === undefined) return st('not-yet', 'The site circuit is taped out in step 5.', c.openFee);
      if (c.siteOpened === true) return st('done', `Container of #${siteId} opened.`, c.openFee);
      return st(c.siteOpened === null ? 'unknown' : 'ready', '', c.openFee);
    case 'site-key':
      if (c.siteOpened !== true) return st('not-yet', 'The site container is opened in step 6.', 0n);
      if (c.siteKey && c.siteKey.usable && c.siteKey.key !== '0x' + '0'.repeat(64)) return st('done', `Key ${c.siteKey.key} is published.`, 0n);
      return st('ready', '', 0n);
    case 'deploy':
      if (S.desk) return st('done', `Desk ${S.desk}, read back: owner, hub, circuit, token, share, postage, interval and code rule as deployed.`, 0n);
      if (S.deskFailed) return st('readback-failed', S.deskFailed.text, 0n);
      if (c.deskOpened !== true) return st('not-yet', 'The desk container is opened in step 3.', 0n);
      if (!CFG.creationCode) return st('not-yet', 'This build carries no desk creation code.', 0n);
      return st('ready', '', 0n);
    case 'handover':
      if (!S.desk) return st('not-yet', 'The desk is deployed and read back in step 8.', 0n);
      if (c.deskHolder === S.desk) return st('done', `The desk holds circuit #${deskId}.`, 0n);
      return st('ready', 'Undone by the desk owner\'s retire(to) alone, which ends that desk.', 0n);
    case 'switch-on':
      if (!S.desk || c.siteOpened !== true || !(c.siteKey && c.siteKey.usable)) return st('not-yet', 'Steps 7 and 8 come before this one.', 0n);
      if (c.siteOf && c.siteOf.on && lower(c.siteOf.holder) === S.account) return st('done', `Site ${c.siteEp} is on, floor ${okb(c.siteOf.floor)}.`, 0n);
      return st('ready', `Floor ${okb(FLOOR)}.`, 0n);
    case 'consent':
      if (!S.desk || c.siteOpened !== true) return st('not-yet', 'Step 8 comes before this one.', 0n);
      if (ok('consent').length) return st('done', `Sent in ${ok('consent')[0].hash}.`, 0n);
      return st('ready', '', 0n);
    case 'fund': {
      const v = c.accepting ? 2n * c.accepting.floor : null;
      if (ok('fund').length) return st('done', `Sent in ${ok('fund')[0].hash}.`, v);
      if (!(c.siteOf && c.siteOf.on)) return st('not-yet', 'The site is switched on in step 10.', v);
      return st('ready', '', v);
    }
    case 'note':
      if (c.deliveries > 0n) return st('done', `The desk delivered ${c.deliveries} note${c.deliveries === 1n ? '' : 's'}.`, c.accepting ? c.accepting.floor : null);
      return st('waiting', 'Waiting for the visitor to send a note from the note page.', c.accepting ? c.accepting.floor : null);
    case 'withdraw-site':
      if (ok('withdraw-site').length) return st('done', `Withdrawn in ${ok('withdraw-site')[0].hash}.`, 0n);
      if (!(c.siteBalance > 0n)) return st('not-yet', 'Nothing to withdraw yet.', 0n);
      return st('ready', `${okb(c.siteBalance)} to withdraw.`, 0n);
    case 'withdraw-desk':
      if (ok('withdraw-desk').length) return st('done', `Withdrawn in ${ok('withdraw-desk')[0].hash}.`, 0n);
      if (!(c.deskBalance > 0n)) return st('not-yet', 'Nothing to withdraw yet.', 0n);
      return st('ready', `${okb(c.deskBalance)} to withdraw.`, 0n);
    case 'bind':
      if (siteId === undefined || c.siteOpened !== true) return st('not-yet', 'The site container is opened in step 6.', null);
      if (ok('bind').length && c.live === true) return st('done', `${siteName(siteId, CFG.cpuIndex)} is live, paid until ${c.paidUntil}.`, null);
      return st('ready', `Name ${siteName(siteId, CFG.cpuIndex)}.`, monthsOrNull() !== null && typeof c.monthlyFee === 'bigint' ? BigInt(monthsOrNull()) * c.monthlyFee : null);
    case 'file':
      if (siteId === undefined || c.siteOpened !== true) return st('not-yet', 'The site container is opened in step 6.', 0n);
      if (!S.file) return st('not-yet', 'Pick the file and paste its sha256.', 0n);
      if (S.file.sha !== lower($('file-sha').value.trim())) return st('not-yet', `The file's sha256 is ${S.file.sha}; it does not equal the one pasted.`, 0n);
      if (S.fileDone === S.file.sha) return st('done', S.fileDoneText || 'Read back equal to the file.', 0n);
      return st('ready', `${S.file.bytes.length} bytes in ${Math.ceil(S.file.bytes.length / CHUNK)} chunks.`, 0n);
    default:
      return st('unknown');
  }
}

function monthsOrNull() {
  const t = $('months').value.trim();
  if (!/^\d{1,3}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 120 ? n : null;
}

// ------------------------------------------------------------------ plans

// A plan says what one click sends: { to, data, value, reads, expected, after, received }. `reads` are asked of the
// failover client (the values the step is planned with), then of every node on its own before the wallet is asked.
// A plan with `done` sends nothing: the chain says the step is done. `notYet` names what is missing.
async function planFor(id) {
  const P = CFG.processor;
  const A = S.account;
  const [deskId, siteId] = S.ids;
  const fee = (pre, k) => BigInt(pre[k]);
  switch (id) {
    case 'desk-mint':
    case 'site-mint': {
      const desk = id === 'desk-mint';
      if (known().length >= (desk ? 1 : 2)) return { done: `The ${desk ? 'desk' : 'site'} circuit exists (#${known()[desk ? 0 : 1]}). Nothing was sent.` };
      if (!desk && S.chain.deskOpened !== true) return { notYet: 'The desk container is opened in step 3.' };
      const T = S.transistors;
      if (!T || S.nandId === null) throw new Stop('unknown', 'The transistor contract could not be read. Read the chain again.');
      const reads = [
        ['transistors', rAddr(P, SEL.transistors)],
        ['nandId', rUint(T, SEL.NAND)], // guard: the transistor id in the calldata is confirmed on every node
        ['protocolFee', rUint(T, SEL.protocolFee)],
        ['mintPrice', rUint(T, SEL.mintPrice)],
        ['nand', rUint(T, callData('balanceOf1155', A, S.nandId))],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.transistors !== T) throw new Stop('unknown', `The processor now names transistors ${pre.transistors}, not ${T}. Reload the page.`);
      if (pre.nandId !== S.nandId.toString()) throw new Stop('unknown', `The transistor contract now names NAND id ${pre.nandId}, not ${S.nandId}. Reload the page.`);
      if (desk && BigInt(pre.nand) >= 1n) return { done: 'This account holds a NAND transistor for the desk circuit. It is not bought again. Nothing was sent.' }; // guard: a held transistor is not bought again (desk)
      if (!desk && BigInt(pre.nand) >= 1n) return { done: 'This account holds a NAND transistor for the site circuit. It is not bought again. Nothing was sent.' }; // guard: a held transistor is not bought again (site)
      const value = fee(pre, 'mintPrice') + fee(pre, 'protocolFee'); // one transistor: amount x mintPrice + one protocolFee per call
      return { to: T, data: callData('mint', S.nandId, 1n), value, reads, expected: pre, label: `${okbWei(value)} for one NAND transistor` };
    }
    case 'desk-tapeout':
    case 'site-tapeout': {
      const desk = id === 'desk-tapeout';
      if (known().length >= (desk ? 1 : 2)) return { done: `The ${desk ? 'desk' : 'site'} circuit exists. Nothing was sent.` };
      const reads = [
        ['tapeoutFee', rUint(P, SEL.TAPEOUT_FEE)],
        ['nand', rUint(S.transistors, callData('balanceOf1155', A, S.nandId))],
      ];
      const pre = await readVia(rpc, reads);
      if (BigInt(pre.nand) < 1n) return { notYet: 'This account holds no NAND transistor. The purchase step comes before this one.' };
      const value = fee(pre, 'tapeoutFee');
      return {
        to: P, data: callData('tapeout', NETLIST, 0n, 1n), value, reads, expected: pre, label: `${okbWei(value)} for the tape-out`,
        after: async (rc) => {
          const m = mintedTokenIds(rc, P, A);
          if (m.length !== 1) halt('receipt-odd', `The tape-out receipt shows ${m.length} circuits minted to this account, not 1. The flow stops here.`);
          return `Circuit #${m[0]}.`;
        },
      };
    }
    case 'desk-open':
    case 'site-open': {
      const desk = id === 'desk-open';
      const tid = desk ? deskId : siteId;
      if (tid === undefined) return { notYet: `The ${desk ? 'desk' : 'site'} circuit is not taped out yet.` };
      const reads = [
        ['openFee', rUint(CFG.opener, SEL.FEE)],
        ['opened', rBool(CFG.opener, callData('isOpened', P, tid))],
        ['holder', rAddr(P, callData('ownerOf', tid))],
      ];
      const pre = await readVia(rpc, reads);
      if (desk && pre.opened === 'true') return { done: `The container of the desk circuit #${tid} is already opened. It is not paid again. Nothing was sent.` }; // guard: an opened container is not paid again (desk)
      if (!desk && pre.opened === 'true') return { done: `The container of the site circuit #${tid} is already opened. It is not paid again. Nothing was sent.` }; // guard: an opened container is not paid again (site)
      if (pre.holder !== A) return { notYet: `Circuit #${tid} is held by ${pre.holder}, not this account.` };
      const value = fee(pre, 'openFee');
      return {
        to: CFG.opener, data: callData('open', P, tid), value, reads, expected: pre, label: `${okbWei(value)} to open the container of #${tid}`,
        after: async () => {
          const { values } = await onNodes([['opened', rBool(CFG.opener, callData('isOpened', P, tid))]], null);
          if (values.opened !== 'true') halt('receipt-odd', `The container of #${tid} does not read as opened after the transaction.`);
          return `Container of #${tid} opened.`;
        },
      };
    }
    case 'site-key': {
      if (siteId === undefined) return { notYet: 'The site circuit is not taped out yet.' };
      const key = lower($('site-key').value.trim());
      if (!/^0x[0-9a-f]{64}$/.test(key) || /^0x0+$/.test(key)) return { notYet: 'Paste the site key: 0x and 64 hex digits, not zero.' };
      const reads = [
        ['opened', rBool(CFG.opener, callData('isOpened', P, siteId))],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['key', async (r) => { const k = decode.keyFor(await ec(r, CFG.hub, callData('keyFor', P, siteId))); return `${k.usable} ${lower(k.key)}`; }],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.key.startsWith('true ')) return { done: `The site already has a usable key (${pre.key.slice(5)}). It is not replaced from here. Nothing was sent.` };
      if (pre.opened !== 'true' || pre.holder !== A) return { notYet: 'The site container must be opened and held by this account.' };
      return {
        to: CFG.hub, data: callData('publishKey', P, siteId, 1n, 0n, key, XLAYER_CHAIN_BIT), value: 0n, reads, expected: pre, label: `key ${key}`,
        after: async () => {
          const { values } = await onNodes([['key', reads[2][1]]], null);
          if (values.key !== `true ${key}`) halt('receipt-odd', `The hub reports the site key as ${values.key}, not usable ${key}.`);
          return `Key ${key} is usable.`;
        },
      };
    }
    case 'deploy': {
      if (S.desk) return { done: `The desk ${S.desk} is deployed and reads back. Nothing was sent.` };
      if (!CFG.creationCode) return { notYet: 'This build carries no desk creation code.' };
      if (deskId === undefined) return { notYet: 'The desk circuit is named by its tape-out receipt: tape it out, or paste that transaction hash.' };
      // DeployDesk.check as reads: hub implementation, the hub's code rule, the desk circuit exists, is held by this
      // account and is opened
      const reads = [
        ['implementation', rSlot(CFG.hub)],
        ['codeLength', rUint(CFG.hub, SEL.circuitCodeLength)],
        ['prefixLength', rUint(CFG.hub, SEL.circuitCodePrefixLength)],
        ['prefix', rB32(CFG.hub, SEL.circuitCodePrefix)],
        ['deskKey', async (r) => { const k = decode.keyFor(await ec(r, CFG.hub, callData('keyFor', P, deskId))); return `${lower(k.current)} ${k.opened}`; }],
      ];
      const pre = await readVia(rpc, reads);
      const bad = [];
      if (pre.implementation !== CFG.hubImplementation) bad.push(`hub implementation ${pre.implementation} is not ${CFG.hubImplementation}`);
      if (pre.codeLength !== String(CFG.codeRule.length) || pre.prefixLength !== String(CFG.codeRule.prefixLength) || pre.prefix !== lower(CFG.codeRule.prefix)) bad.push(`hub code rule ${pre.codeLength}, ${pre.prefixLength}, ${pre.prefix} is not the pinned one`);
      if (pre.deskKey !== `${A} true`) bad.push(`desk circuit #${deskId} reads as holder and opened: ${pre.deskKey}`);
      if (bad.length) throw new Stop('deploy-refused', `The deploy gates do not hold: ${bad.join('; ')}. Nothing was sent.`);
      const data = CFG.creationCode + deskArgs({
        hub: CFG.hub, owner: A, circuits: P, tokenId: deskId, shareBps: CFG.desk.shareBps, minPostage: CFG.desk.minPostageWei,
        rateInterval: CFG.desk.rateInterval, codeLength: CFG.codeRule.length, prefixLength: CFG.codeRule.prefixLength, prefix: CFG.codeRule.prefix,
      });
      return {
        to: null, data, value: 0n, reads, expected: pre, label: `the desk, owner ${A}, circuit #${deskId}`,
        after: async (rc) => {
          const a = lower(rc.contractAddress || '');
          if (!/^0x[0-9a-f]{40}$/.test(a)) halt('receipt-odd', 'The deploy receipt names no contract address.');
          try {
            await deskReadBack(a);
          } catch (e) {
            if (e instanceof Stop && e.state === 'readback-failed') {
              S.deskFailed = { address: a, text: e.message };
              halt('readback-failed', e.message);
            }
            throw e;
          }
          S.desk = a;
          return `Desk ${a}, read back as deployed.`;
        },
      };
    }
    case 'handover': {
      if (!S.desk) return { notYet: 'The desk is deployed and read back in step 8.' };
      const D = S.desk;
      await deskReadBack(D); // the read-back again, right before the circuit leaves the account
      const reads = [['holder', rAddr(P, callData('ownerOf', deskId))], ['deskCode', rCodeHash(D)]];
      const pre = await readVia(rpc, reads);
      if (pre.holder === D) return { done: `The desk already holds circuit #${deskId}. Nothing was sent.` };
      if (pre.holder !== A) return { notYet: `Circuit #${deskId} is held by ${pre.holder}, not this account.` };
      return {
        to: P, data: callData('safeTransferFrom', A, D, deskId), value: 0n, reads, expected: pre, label: `circuit #${deskId} to the desk ${D}`,
        after: async () => {
          const { values } = await onNodes([['holder', reads[0][1]]], null);
          if (values.holder !== D) halt('receipt-odd', `Circuit #${deskId} reads as held by ${values.holder}, not the desk.`);
          return `The desk holds circuit #${deskId}.`;
        },
      };
    }
    case 'switch-on': {
      if (!S.desk || siteId === undefined) return { notYet: 'Steps 7 and 8 come before this one.' };
      const D = S.desk;
      const reads = [
        ['site', async (r) => { const k = decode.keyFor(await ec(r, CFG.hub, callData('keyFor', P, siteId))); return `${k.opened} ${lower(k.current)} ${k.usable}`; }],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['minPostage', rUint(D, SEL.minPostage)],
        ['siteEp', async (r) => rB32(CFG.hub, callData('endpointOf', await rAddr(CFG.hub, callData('accountOf', P, siteId))(r)))(r)],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.site !== `true ${A} true`) return { notYet: `The site must be opened, held by this account and have a usable key (reads ${pre.site}).` };
      if (pre.holder !== A) return { notYet: `Site circuit #${siteId} is held by ${pre.holder}.` };
      if (FLOOR < BigInt(pre.minPostage)) throw new Stop('switch-refused', `The floor ${okb(FLOOR)} is below the desk minimum ${okb(BigInt(pre.minPostage))}. Nothing was sent.`);
      return {
        to: D, data: callData('switchOn', P, siteId, FLOOR), value: 0n, reads, expected: pre, label: `site #${siteId}, floor ${okbWei(FLOOR)}`,
        after: async () => {
          const { values } = await onNodes([['siteOf', async (r) => { const s = decode.siteOf(await ec(r, D, callData('siteOf', pre.siteEp))); return `${s.on} ${lower(s.holder)} ${s.floor} ${lower(s.circuits)} ${s.tokenId}`; }]], null);
          if (values.siteOf !== `true ${A} ${FLOOR} ${P} ${siteId}`) halt('receipt-odd', `The desk reads the site as ${values.siteOf}.`);
          return `Site ${pre.siteEp} is on, floor ${okb(FLOOR)}.`;
        },
      };
    }
    case 'consent': {
      if (!S.desk || siteId === undefined) return { notYet: 'Step 8 comes before this one.' };
      if (ok('consent').length) return { done: `The consent message was sent in ${ok('consent')[0].hash}. Nothing was sent.` };
      const D = S.desk;
      const reads = [
        ['deskEp', rB32(D, SEL.deskEndpoint)],
        ['siteContainer', rAddr(CFG.hub, callData('accountOf', P, siteId))],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.holder !== A) return { notYet: `Site circuit #${siteId} is held by ${pre.holder}.` };
      const countRead = rUint(CFG.hub, callData('inboxCount', pre.deskEp));
      const count0 = BigInt(await countRead(rpc));
      return {
        to: CFG.hub, data: callData('hubSend', P, siteId, pre.deskEp, '0x' + '0'.repeat(64), consentPayload(CFG.consent)), value: 0n, reads, expected: pre,
        label: `public message to the desk endpoint ${pre.deskEp}`,
        after: async () => {
          const { values } = await onNodes([
            ['count', countRead],
            ['sender', async (r) => lower(decode.inboxAt(await ec(r, CFG.hub, callData('inboxAt', pre.deskEp, count0))).from)],
          ], null);
          if (values.count !== String(count0 + 1n) || values.sender !== pre.siteContainer) halt('receipt-odd', `The desk inbox reads ${values.count} entries, entry ${count0} from ${values.sender}; expected ${count0 + 1n} entries and the site container ${pre.siteContainer}.`);
          return `In the desk inbox as entry ${count0}, from the site container.`;
        },
      };
    }
    case 'fund': {
      if (!S.desk || !S.chain.siteEp) return { notYet: 'The site is switched on in step 10.' };
      if (ok('fund').length) return { done: `The visitor was funded in ${ok('fund')[0].hash}. It is not paid again. Nothing was sent.` };
      const visitor = checksummedOrNull($('visitor').value);
      if (!visitor) return { notYet: 'Paste the visitor account in its checksummed form (mixed case, EIP-55).' };
      if (visitor === A) return { notYet: 'The visitor account must be another account than this one.' };
      const reads = [
        ['accepting', async (r) => { const x = decode.accepting(await ec(r, S.desk, callData('accepting', S.chain.siteEp))); return `${x.ok} ${x.floor}`; }],
        ['visitorBalance', rBalance(visitor, 'latest')],
        ['visitorNonce', async (r) => hexQty(await r.call('eth_getTransactionCount', [visitor, 'latest'])).toString()],
      ];
      const pre = await readVia(rpc, reads);
      const [okFlag, floorText] = pre.accepting.split(' ');
      if (okFlag !== 'true') return { notYet: 'The desk does not accept notes for the site yet.' };
      const value = 2n * BigInt(floorText); // two postages at the site's floor
      // a saved hash is not the sole record of the funding: a visitor that holds two postages or has sent a
      // transaction is not funded again, whatever this browser has stored
      if (BigInt(pre.visitorBalance) >= value || BigInt(pre.visitorNonce) > 0n) return { done: `The visitor account holds ${okbWei(BigInt(pre.visitorBalance))} and has sent ${pre.visitorNonce} transaction${pre.visitorNonce === '1' ? '' : 's'}, so it is not funded again. Nothing was sent.` }; // guard: a funded visitor is not paid again
      return {
        to: visitor, data: '0x', value, reads, expected: pre, label: `${okbWei(value)} to ${visitor}`,
        verifyReads: (bn) => [['visitorBefore', rBalance(visitor, q(bn - 1n))], ['visitorAfter', rBalance(visitor, q(bn))]],
        after: async (rc, values) => {
          const got = BigInt(values.visitorAfter) - BigInt(values.visitorBefore);
          if (got !== value) halt('balance-mismatch', `The visitor balance rose by ${signedOkb(got)} (${got} wei), not by ${okbWei(value)}. The flow stops here.`);
          return `The visitor received ${okb(value)}.`;
        },
      };
    }
    case 'withdraw-site':
    case 'withdraw-desk': {
      if (!S.desk) return { notYet: 'The desk is not deployed.' };
      const D = S.desk;
      const site = id === 'withdraw-site';
      if (site && !S.chain.siteEp) return { notYet: 'The site endpoint could not be read.' };
      const balRead = site ? rUint(D, callData('siteBalance', S.chain.siteEp)) : rUint(D, SEL.deskBalance);
      const reads = [['amount', balRead], ['owner', rAddr(D, SEL.owner)]];
      const pre = await readVia(rpc, reads);
      const amount = BigInt(pre.amount);
      if (amount === 0n) return { notYet: 'Nothing to withdraw.' };
      if (!site && pre.owner !== A) return { notYet: `The desk owner is ${pre.owner}, not this account.` };
      const topic = site ? TOPICS.SiteWithdrawn : TOPICS.DeskWithdrawn;
      return {
        to: D, data: site ? callData('withdrawSite', S.chain.siteEp, A) : callData('withdrawDesk', A), value: 0n, reads, expected: pre,
        label: `${okbWei(amount)} back to this account`,
        received: (receipt) => {
          const got = withdrawnAmount(receipt, D, topic);
          if (got !== amount) halt('receipt-odd', `The desk logged a withdrawal of ${got === null ? 'nothing' : okbWei(got)}, not the ${okbWei(amount)} read before.`);
          return amount;
        },
        after: async () => {
          const { values } = await onNodes([['left', balRead]], null);
          if (values.left !== '0') halt('receipt-odd', `The desk still reads ${values.left} wei for this share.`);
          return `${okb(amount)} withdrawn.`;
        },
      };
    }
    case 'bind': {
      if (siteId === undefined || S.chain.siteOpened !== true) return { notYet: 'The site container is opened in step 6.' };
      const months = monthsOrNull();
      if (months === null) return { notYet: 'Write the months as a whole number from 1 to 120.' };
      const container = await rAddr(CFG.hub, callData('accountOf', P, siteId))(rpc);
      const name = siteName(siteId, CFG.cpuIndex);
      const paidRead = rUint(CFG.binding, callData('containerPaidUntil', container));
      const reads = [
        ['bindingImplementation', rSlot(CFG.binding)],
        ['cpu', rAddr(CFG.factory, callData('cpuAt', BigInt(CFG.cpuIndex)))],
        ['monthlyFee', rUint(CFG.binding, SEL.monthlyFee)],
        ['container', rAddr(CFG.hub, callData('accountOf', P, siteId))],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['paidUntil', paidRead],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.bindingImplementation !== CFG.bindingImplementation) throw new Stop('bind-refused', `DomainBinding runs implementation ${pre.bindingImplementation}, not ${CFG.bindingImplementation}. Nothing was sent.`);
      if (pre.cpu !== P) throw new Stop('bind-refused', `Factory index ${CFG.cpuIndex} is ${pre.cpu}, not the processor ${P}, so the name ${name} would point elsewhere. Nothing was sent.`);
      if (pre.holder !== A) return { notYet: `Site circuit #${siteId} is held by ${pre.holder}.` };
      if (ok('bind').length && S.chain.live === true) return { done: `${name} is bound and live. Nothing was sent.` };
      const value = BigInt(months) * BigInt(pre.monthlyFee);
      return {
        to: CFG.binding, data: callData('bind', utf8(name), container, BigInt(months)), value, reads, expected: pre,
        label: `${name} for ${months} month${months === 1 ? '' : 's'}, ${okbWei(value)}`,
        after: async () => {
          const { values } = await onNodes([
            ['isLive', rBool(CFG.binding, callData('isLive', utf8(name), container))],
            ['isContainerLive', rBool(CFG.binding, callData('isContainerLive', container))],
            ['paidUntil', paidRead],
          ], null);
          if (values.isLive !== 'true' || values.isContainerLive !== 'true') halt('receipt-odd', `After the bind isLive is ${values.isLive} and isContainerLive is ${values.isContainerLive}.`);
          return `${name} is live; containerPaidUntil moved from ${pre.paidUntil} to ${values.paidUntil} (${BigInt(values.paidUntil) - BigInt(pre.paidUntil)} seconds for ${months} month${months === 1 ? '' : 's'}).`;
        },
      };
    }
    case 'file':
      return planFile();
    default:
      return { notYet: 'This step has no action here.' };
  }
}

async function planFile() {
  const P = CFG.processor;
  const A = S.account;
  const siteId = S.ids[1];
  if (siteId === undefined) return { notYet: 'The site circuit is not taped out yet.' };
  if (!S.file) return { notYet: 'Pick the file and paste its sha256.' };
  const sha = S.file.sha;
  if (sha !== lower($('file-sha').value.trim())) return { notYet: `The file's sha256 is ${sha}; it does not equal the one pasted. Nothing was sent.` };
  const bytes = S.file.bytes;
  const parts = chunksOf(bytes);
  if (!parts.length || parts.length > CHUNKS_MAX) return { notYet: `The file has ${bytes.length} bytes; the registry holds 1 to ${CHUNKS_MAX} chunks of ${CHUNK}.` };
  const container = await rAddr(CFG.hub, callData('accountOf', P, siteId))(rpc);
  const infoRead = async (r) => {
    const i = decodeFileInfo(await ec(r, CFG.registry, callData('fileInfo', container, utf8(PATH))));
    return `${i.size} ${i.sha256} ${i.chunkCount} ${i.contentType}`;
  };
  const reads = [
    ['registryImplementation', rSlot(CFG.registry)],
    ['chunkMax', rUint(CFG.registry, SEL.CHUNK_MAX)],
    ['chunksMax', rUint(CFG.registry, SEL.CHUNKS_MAX)],
    ['canEdit', rBool(CFG.registry, callData('canEdit', container, A))],
    ['info', infoRead],
  ];
  const pre = await readVia(rpc, reads);
  if (pre.registryImplementation !== CFG.registryImplementation) throw new Stop('file-refused', `SiteRegistry runs implementation ${pre.registryImplementation}, not ${CFG.registryImplementation}. Nothing was sent.`);
  if (pre.chunkMax !== String(CHUNK) || pre.chunksMax !== String(CHUNKS_MAX)) throw new Stop('file-refused', `SiteRegistry limits are ${pre.chunkMax} bytes and ${pre.chunksMax} chunks, not ${CHUNK} and ${CHUNKS_MAX}. Nothing was sent.`);
  if (pre.canEdit !== 'true') return { notYet: `This account cannot edit the site container ${container}.` };
  const [size, declared, count] = pre.info.split(' ');
  // resume: the registry holds a prefix of this very file (same declared sha256, whole chunks so far)
  let k = 0;
  const c = Number(count);
  if (declared === sha && c > 0 && c <= parts.length && BigInt(size) === BigInt(Math.min(c * CHUNK, bytes.length))) k = c;
  if (k === parts.length) {
    await fileReadBack(container);
    return { done: S.fileDoneText };
  }
  const replaces = k === 0 && c > 0;
  const data = k === 0
    ? callData('putFile', container, utf8(PATH), utf8(CTYPE), '0x' + sha, parts[0])
    : callData('appendChunk', container, utf8(PATH), BigInt(k), parts[k]);
  const want = Math.min((k + 1) * CHUNK, bytes.length);
  return {
    to: CFG.registry, data, value: 0n, reads, expected: pre, chunksLeft: parts.length - k,
    label: `chunk ${k + 1} of ${parts.length} (${parts[k].length} bytes)${replaces ? `, replacing the ${size}-byte file at ${PATH}` : ''}`,
    after: async (rc) => {
      const logs = (rc.logs || []).filter((l) => lower(l.address) === CFG.registry && lower(l.topics && l.topics[0]) === TOPICS.FileSet);
      if (logs.length !== 1 || lower(logs[0].topics[1]) !== '0x' + container.slice(2).padStart(64, '0')) halt('receipt-odd', `Chunk ${k + 1}: ${logs.length} FileSet records for the container.`);
      const h = String(logs[0].data).slice(2);
      const setSize = BigInt('0x' + h.slice(64, 128));
      const setHash = h.slice(128, 192);
      if (setSize !== BigInt(want) || setHash !== sha) halt('receipt-odd', `Chunk ${k + 1}: FileSet size ${setSize} and hash ${setHash}, not ${want} and ${sha}.`);
      if (k + 1 === parts.length) {
        await fileReadBack(container);
        return S.fileDoneText;
      }
      return `Chunk ${k + 1} of ${parts.length} stored; ${want} of ${bytes.length} bytes.`;
    },
  };
}

// the file read back the way the kernel reads it: fileInfo on every node that answers, then readRange in segments
async function fileReadBack(container) {
  const bytes = S.file.bytes;
  const sha = S.file.sha;
  const parts = chunksOf(bytes);
  const { values } = await onNodes([['info', async (r) => {
    const i = decodeFileInfo(await ec(r, CFG.registry, callData('fileInfo', container, utf8(PATH))));
    return `${i.size} ${i.sha256} ${i.chunkCount} ${i.contentType}`;
  }]], null);
  const [size, declared, count] = values.info.split(' ');
  const ctype = values.info.split(' ').slice(3).join(' ');
  const bad = [];
  if (BigInt(size) !== BigInt(bytes.length)) bad.push(`size ${size}, not ${bytes.length}`);
  if (declared !== sha) bad.push(`declared sha256 ${declared}`);
  if (Number(count) !== parts.length) bad.push(`chunkCount ${count}, not ${parts.length}`);
  if (ctype !== CTYPE) bad.push(`content type ${ctype}`);
  if (BigInt(size) > BigInt(CHUNK * CHUNKS_MAX)) bad.push('size over the registry limit');
  if (bad.length) halt('readback-failed', `${PATH} does not read back as sent: ${bad.join('; ')}.`);
  const back = new Uint8Array(bytes.length);
  for (let o = 0; o < bytes.length; o += SEGMENT) {
    const seg = dynAt(bytesOf(await ec(rpc, CFG.registry, callData('readRange', container, utf8(PATH), BigInt(o), BigInt(SEGMENT)))), 0);
    const n = Math.min(SEGMENT, bytes.length - o);
    if (seg.length !== n) halt('readback-failed', `readRange at ${o} gave ${seg.length} bytes, not ${n}.`);
    back.set(seg, o);
  }
  const got = sha256Hex(back);
  if (got !== sha) halt('readback-failed', `The bytes read back hash to ${got}, not ${sha}.`);
  S.fileDone = sha;
  S.fileDoneText = `Read back ${bytes.length} bytes in ${parts.length} chunks; sha256 ${got} equals the file.`;
  $('file-line').textContent = S.fileDoneText;
}

// ------------------------------------------------------------------ one click, one transaction

function halt(state, text) {
  S.stopped = text;
  throw new Stop(state, text);
}

function plannedSpend(id, value, gasPrice) {
  const c = S.chain;
  const est = {
    'desk-mint': c.transistorCost, 'site-mint': c.transistorCost, 'desk-tapeout': c.tapeoutFee, 'site-tapeout': c.tapeoutFee,
    'desk-open': c.openFee, 'site-open': c.openFee, fund: c.accepting ? 2n * c.accepting.floor : 2n * FLOOR,
  };
  const gasOf = (s) => BigInt(CFG.gas[s.gas]) * gasPrice;
  if (!SESSION1.includes(id)) return value + gasOf(STEP[id]);
  let total = 0n;
  for (const sid of SESSION1.slice(SESSION1.indexOf(id))) {
    const s = STEP[sid];
    if (!s.kind) continue;
    if (sid !== id && stepState(sid).state === 'done') continue;
    const v = sid === id ? value : est[sid] === undefined ? 0n : est[sid];
    if (v === null) return null;
    total += v + gasOf(s);
  }
  return total;
}

function txFor(plan, forWallet) {
  const tx = { from: S.account, data: plan.data, value: toQuantity(plan.value) };
  if (plan.to) tx.to = plan.to;
  if (forWallet) tx.chainId = CHAIN_HEX;
  return tx;
}

async function ensureChain(p) {
  let id = lower(await p.request({ method: 'eth_chainId' }));
  if (id === CHAIN_HEX) return true;
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
  } catch {
    return false;
  }
  id = lower(await p.request({ method: 'eth_chainId' }));
  return id === CHAIN_HEX;
}

// the wallet's network and account, read again as the last await before the wallet is asked to send
async function walletUnchanged() {
  let chain;
  let accounts;
  try {
    chain = lower(await S.provider.request({ method: 'eth_chainId' }));
    accounts = await S.provider.request({ method: 'eth_accounts' });
  } catch (e) {
    throw new Stop('wallet-error', `The wallet could not be read just before sending, so nothing was sent: ${msgOf(e)}`);
  }
  if (chain !== CHAIN_HEX) throw new Stop('wrong-network', 'The wallet moved to another network. Switch it back to X Layer (chain 196). Nothing was sent.');
  if (!Array.isArray(accounts) || lower(accounts[0] || '') !== S.account) throw new Stop('account-changed', 'The wallet account changed. Nothing was sent. Reload the page to read the new account.');
}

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

// the receipt fields the checks use, in one string so the nodes can be compared; a node without the receipt yet has
// not answered
function receiptKey(r) {
  if (r === null) throw new RpcError(0, 'no receipt yet');
  if (typeof r !== 'object' || !r.blockNumber) throw new Error('receipt answer is not a receipt');
  const pick = {};
  for (const k of 'transactionHash from to contractAddress status blockNumber gasUsed effectiveGasPrice l1Fee operatorFeeScalar operatorFeeConstant'.split(' ')) {
    if (r[k] !== undefined && r[k] !== null) pick[k] = lower(r[k]);
  }
  const logs = (Array.isArray(r.logs) ? r.logs : []).map((l) => [lower(l.address), (l.topics || []).map(lower), lower(l.data)]);
  pick.logs = keccakHex(utf8(JSON.stringify(logs)));
  return JSON.stringify(pick);
}

async function sendStep(id, plan) {
  const step = STEP[id];
  const gasPrice = S.chain.gasPrice;
  if (gasPrice === null || gasPrice === undefined) throw new Stop('plan-unknown', 'The gas price could not be read, so the planned spend is unknown. Nothing was sent.');
  const planned = plannedSpend(id, plan.value, gasPrice);
  if (planned === null) throw new Stop('plan-unknown', 'A fee of a later step could not be read, so the planned spend is unknown. Nothing was sent.');
  $('w-plan').textContent = okbWei(planned);
  if (planned > CAP) throw new Stop('over-cap', `The planned spend from this step on is ${okbWei(planned)}, over the cap of ${okb(CAP)}. Nothing was sent.`); // guard: the cap
  const bal = S.chain.balance;
  if (bal === null || bal === undefined) throw new Stop('plan-unknown', 'The account balance could not be read. Nothing was sent.');
  if (planned > bal) throw new Stop('low-balance', `The planned spend from this step on is ${okbWei(planned)} and the account holds ${okbWei(bal)}. Nothing was sent.`); // guard: the balance covers the plan
  try {
    await rpc.call('eth_call', [txFor(plan, false), 'latest']); // guard: the call is checked with eth_call before the wallet
  } catch (e) {
    if (e instanceof RevertError) {
      const r = decodeRevert(e.data);
      throw new Stop('sim-refused', `The node refused this call (${r.name === 'unknown' ? r.selector || 'no reason given' : r.name}), so nothing was sent.`);
    }
    throw e;
  }
  const { line } = await onNodes(plan.reads, plan.expected);
  setRow(id, 'confirm', `${line}. Confirm ${plan.label} in your wallet.`);
  await walletUnchanged();
  let hash;
  try {
    hash = await S.provider.request({ method: 'eth_sendTransaction', params: [txFor(plan, true)] });
  } catch (e) {
    if (e && e.code === 4001) throw new Stop('rejected', 'You rejected the transaction in the wallet. Nothing was sent.');
    const data = revertDataOf(e);
    throw new Stop('wallet-error', `The wallet did not send${data ? ` (refusal ${data.slice(0, 10)})` : ''}: ${msgOf(e)}`);
  }
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Stop('wallet-error', `The wallet returned no transaction hash (${String(hash).slice(0, 80)}).`);
  hash = lower(hash);
  S.pending.push({ hash, kind: step.kind });
  // the wallet has sent: a hash this browser cannot store stops the page, so no later click can send the step again
  try { saveHash(hash); } catch (e) { halt('stopped', `Transaction ${hash} was sent, but this browser could not store its hash (${msgOf(e)}). Nothing more is sent from this page. Keep the hash, and paste it after a reload.`); } // guard: a hash that cannot be stored stops the page
  setRow(id, 'pending', `Sent ${hash}. Waiting for X Layer to include it. It is not sent again.`);
  const receipt = await waitForReceipt(hash);
  if (!receipt) throw new Stop('pending', `Transaction ${hash} is not included yet, or the node could not tell. It is not sent again. Read the chain again later.`);
  try {
    return await verify(id, plan, hash, receipt);
  } catch (e) {
    // anything that goes wrong after a send stops the page: nothing more is sent until it is reloaded
    if (!S.stopped) S.stopped = e instanceof Stop ? e.message : `the check after ${hash} could not finish: ${msgOf(e)}`;
    throw e;
  }
}

async function verify(id, plan, hash, receipt) {
  const bn = hexQty(receipt.blockNumber);
  if (bn < 1n) halt('receipt-odd', 'The receipt names block 0.');
  const reads = [
    ['receipt', async (r) => receiptKey(await r.call('eth_getTransactionReceipt', [hash]))],
    ['before', rBalance(S.account, q(bn - 1n))],
    ['after', rBalance(S.account, q(bn))],
    ...(plan.verifyReads ? plan.verifyReads(bn) : []),
  ];
  const { values, line } = await onNodes(reads, null);
  // the receipt the callbacks read (logs, contract address) is the one every answering node reported
  if (receiptKey(receipt) !== values.receipt) halt('receipt-odd', `The receipt the polling node gave for ${hash} is not the receipt every answering node confirmed. The flow stops here and nothing is sent again.`); // guard: polled receipt equals the confirmed one
  const rc = JSON.parse(values.receipt);
  if (rc.transactionHash !== hash || rc.from !== S.account) halt('receipt-odd', `The receipt is for ${rc.transactionHash} from ${rc.from}, not this transaction.`);
  if (plan.to ? rc.to !== lower(plan.to) : !rc.contractAddress) halt('receipt-odd', `The receipt names ${rc.to || rc.contractAddress}, not the step's contract.`);
  if (rc.blockNumber !== lower(receipt.blockNumber)) halt('receipt-odd', 'The nodes report another block for this receipt.');
  const failed = rc.status !== '0x1';
  let received = 0n;
  if (!failed && plan.received) received = plan.received(receipt);
  let exp;
  try {
    exp = expectedDrop(rc, failed ? 0n : plan.value, received);
  } catch (e) {
    if (e instanceof FeeUnknown) halt('fee-unknown', `${e.message}. The flow stops here and shows the numbers: the balance fell by ${BigInt(values.before) - BigInt(values.after)} wei.`);
    throw e;
  }
  const drop = BigInt(values.before) - BigInt(values.after);
  if (drop !== exp.drop) { // guard: the balance equation
    halt('balance-mismatch', `The balance fell by ${signedOkb(drop)} (${drop} wei) in block ${bn}, but this transaction accounts for ${signedOkb(exp.drop)} (${exp.drop} wei: value ${plan.value}, gas ${exp.gas}, l1 fee ${exp.l1}, received ${received}). The flow stops here and nothing is sent again.`);
  }
  if (failed) halt('failed', `Transaction ${hash} failed on chain in block ${bn}. Its gas was spent and its value came back. The flow stops here; read the chain again before deciding.`);
  S.pending = S.pending.filter((p) => p.hash !== hash);
  const text = plan.after ? await plan.after(receipt, values) : '';
  const cost = `${line}. Paid ${okbWei(plan.value)}, gas ${exp.gas} wei${exp.l1 ? `, l1 fee ${exp.l1} wei` : ''}; the balance fell by exactly that.`;
  return { text: `${text ? text + ' ' : ''}${cost}`, hash };
}

async function runStep(id) {
  if (S.busy) return; // guard: one step at a time
  S.busy = true;
  S.sticky[id] = { state: 'checking', text: 'Reading X Layer.' };
  setStatus('checking', `Step ${id}: reading X Layer.`);
  render();
  try {
    if (S.stopped) throw new Stop('stopped', `A check after an earlier send failed: ${S.stopped} Nothing more is sent from this page. Reload it to read the chain again.`);
    if (!S.account) throw new Stop('no-wallet', 'Connect the wallet before any step.');
    await refresh();
    if (S.unknown.length) throw new Stop('pending-blocks', `Saved transaction ${S.unknown[0]} is not known to the node, or is not a step of this console. Nothing is sent until it is looked up on the explorer.`);
    const pend = S.pending.find((p) => p.kind === STEP[id].kind);
    if (pend) throw new Stop('pending-blocks', `Transaction ${pend.hash} for this kind of step is still pending. It is not sent again. Wait for it, then read the chain again.`); // guard: a pending saved hash blocks a resend
    if (STEP[id].paid && S.lock) throw new Stop('locked', S.lock); // guard: lost storage locks every paid step
    const plan = await planFor(id);
    if (plan.done) throw new Stop('already-done', plan.done);
    if (plan.notYet) throw new Stop('not-yet', plan.notYet);
    const res = await sendStep(id, plan);
    S.sticky[id] = { state: 'done', text: res.text };
    setStatus('done', `Step ${id} done: ${res.text}`);
    await refresh();
  } catch (e) {
    const x = e instanceof Stop ? e
      : e instanceof RpcDownError ? new Stop('rpc-down', `Could not reach X Layer (${e.tried.join(' and ')}). Nothing was sent. Try again in a moment.`)
        : e instanceof RpcError ? new Stop('rpc-refused', `The X Layer node refused the request: ${e.message}. Nothing was sent.`)
          : e instanceof RevertError ? new Stop('sim-refused', `The node refused a read (${decodeRevert(e.data).name}).`)
            : new Stop('failed', `Something went wrong: ${msgOf(e)}`);
    S.sticky[id] = { state: x.state, text: x.message };
    setStatus(x.state, x.message);
  } finally {
    S.busy = false;
    render();
  }
}

// ------------------------------------------------------------------ recovery: a pasted hash or token id

async function onPaste() {
  if (S.busy || !S.account) return;
  const t = $('paste').value.trim();
  S.busy = true;
  render();
  try {
    if (/^0x[0-9a-fA-F]{64}$/.test(t)) {
      const h = lower(t);
      const tx = await rpc.call('eth_getTransactionByHash', [h]);
      const kind = kindOf(tx);
      if (!kind) throw new Stop('paste-bad', `Transaction ${h} is not a step of this console sent from ${S.account}.`);
      saveHash(h);
      await refresh();
      setStatus('paste-ok', `Transaction ${h} (${kind}) is saved and read from the chain.`);
    } else if (/^\d{1,20}$/.test(t)) {
      const id = BigInt(t);
      const { values } = await onNodes([['holder', rAddr(CFG.processor, callData('ownerOf', id))]], null);
      if (values.holder !== S.account) throw new Stop('paste-bad', `Circuit #${id} is held by ${values.holder}, not this account.`);
      if (!S.pasted.includes(id)) S.pasted.push(id);
      await refresh();
      setStatus('paste-ok', `Circuit #${id} is held by this account and counted as a held circuit for this page visit (token ids are not stored). A step that uses the desk or the site circuit needs that circuit's tape-out transaction hash.`);
    } else throw new Stop('paste-bad', 'Paste a transaction hash (0x and 64 hex digits) or a circuit token id (a whole number).');
  } catch (e) {
    const x = e instanceof Stop ? e : new Stop('paste-bad', `The pasted value could not be checked: ${msgOf(e)}`);
    setStatus(x.state, x.message);
  } finally {
    S.busy = false;
    render();
  }
}

// ------------------------------------------------------------------ the screen

function setRow(id, state, text) {
  S.sticky[id] = { state, text };
  render();
}

const BADGE = {
  done: 'done', ready: 'ready', 'not-yet': 'not yet', pending: 'pending', waiting: 'waiting', checking: 'checking', confirm: 'confirm in wallet',
  locked: 'locked', unknown: 'unknown', 'already-done': 'already done', 'node-disagrees': 'nodes disagree', 'node-unconfirmed': 'no node answered',
  'balance-mismatch': 'balance differs', 'readback-failed': 'read-back failed', 'sim-refused': 'refused', 'over-cap': 'over the cap',
  'low-balance': 'balance too low', 'fee-unknown': 'fee unknown', rejected: 'rejected', stopped: 'stopped', 'pending-blocks': 'pending',
};

function render() {
  const c = S.chain;
  for (const s of STEPS) {
    const row = $('row-' + s.id);
    if (!row) continue;
    const base = stepState(s.id);
    const sticky = S.sticky[s.id];
    // a click result stays on screen until the next click on that step; a done step from the chain wins over an old
    // refusal of a read
    const shown = sticky && !(base.state === 'done' && !['done', 'already-done', 'balance-mismatch', 'readback-failed'].includes(sticky.state)) ? sticky : base;
    row.dataset.state = shown.state;
    $('badge-' + s.id).textContent = BADGE[shown.state] || shown.state;
    $('line-' + s.id).textContent = shown.text || '';
    if (base.amount !== undefined && $('amt-' + s.id)) $('amt-' + s.id).textContent = base.amount === null ? 'amount unknown' : okbWei(base.amount);
    const btn = $('go-' + s.id);
    if (btn) btn.disabled = !(base.state === 'ready' && !S.busy && !S.stopped && !(s.paid && S.lock));
  }
  $('w-account').textContent = S.account || 'not connected';
  $('w-balance').textContent = c.balance === undefined ? 'unknown' : okbWei(c.balance);
  $('w-cap').textContent = okbWei(CAP);
  $('refresh').disabled = S.busy || !S.account;
  $('paste-use').disabled = S.busy || !S.account;
  $('connect').disabled = S.busy;
  document.body.dataset.busy = S.busy ? '1' : '0';
  document.body.dataset.locked = S.lock ? '1' : '0';
  const siteId = S.ids[1];
  $('bind-call').textContent = siteId === undefined ? 'binding.bind(name, container, months)' : `binding.bind("${siteName(siteId, CFG.cpuIndex)}", container, months)`;
}

// ------------------------------------------------------------------ wallet

function addProvider(info, provider) {
  if (!provider || typeof provider.request !== 'function') return;
  if (S.providers.some((p) => p.provider === provider)) return;
  S.providers.push({ name: String((info && info.name) || 'Browser wallet').slice(0, 60), provider });
}

async function connect() {
  if (S.busy) return;
  if (!S.providers.length && window.ethereum) addProvider({ name: 'Browser wallet' }, window.ethereum);
  if (!S.providers.length) {
    setStatus('no-wallet', 'No wallet found in this browser. The console reads without one; each step needs the owner wallet on X Layer.');
    return;
  }
  S.busy = true;
  render();
  try {
    const p = S.providers[0].provider;
    const accounts = await p.request({ method: 'eth_requestAccounts' });
    if (!Array.isArray(accounts) || !/^0x[0-9a-fA-F]{40}$/.test(accounts[0] || '')) throw new Error('the wallet gave no account');
    if (!(await ensureChain(p))) {
      setStatus('wrong-network', 'The wallet is on another network. Switch it to X Layer (chain 196).');
      return;
    }
    S.provider = p;
    S.account = lower(accounts[0]);
    document.body.dataset.wallet = 'connected'; // guard: the step lock stays held until the connection has read the chain
    setStatus('reading', 'Connected. Reading the session from X Layer.');
    const c = await refresh();
    const lockText = S.lock ? ` ${S.lock}` : '';
    setStatus(S.lock ? 'locked' : 'connected', `Connected as ${S.account}. ${c.unknown ? `${c.unknown} value${c.unknown === 1 ? '' : 's'} could not be read and show as unknown.` : 'Every value read.'}${lockText}`);
  } catch (e) {
    if (e && e.code === 4001) setStatus('rejected', 'The wallet request was rejected.');
    else setStatus('wallet-error', `The wallet did not connect: ${msgOf(e)}`);
  } finally {
    S.busy = false;
    render();
  }
}

async function onFile() {
  const f = $('file-pick').files && $('file-pick').files[0];
  S.file = null;
  S.fileDone = null;
  if (!f) {
    render();
    return;
  }
  const bytes = new Uint8Array(await f.arrayBuffer());
  S.file = { bytes, sha: sha256Hex(bytes), name: f.name };
  $('file-line').textContent = `${f.name}: ${bytes.length} bytes, sha256 ${S.file.sha}, ${Math.ceil(bytes.length / CHUNK)} chunks of at most ${CHUNK} bytes.`;
  render();
}

// ------------------------------------------------------------------ start

window.addEventListener('eip6963:announceProvider', (ev) => addProvider(ev.detail && ev.detail.info, ev.detail && ev.detail.provider));
window.dispatchEvent(new Event('eip6963:requestProvider'));
for (const s of STEPS) {
  const btn = $('go-' + s.id);
  if (btn) btn.addEventListener('click', () => runStep(s.id));
}
$('connect').addEventListener('click', connect);
$('refresh').addEventListener('click', async () => {
  if (S.busy) return;
  S.sticky = {};
  setStatus('reading', 'Reading X Layer.');
  const c = await refresh();
  setStatus(S.lock ? 'locked' : 'connected', `Read again. ${c.unknown ? `${c.unknown} value${c.unknown === 1 ? '' : 's'} could not be read.` : 'Every value read.'}${S.lock ? ` ${S.lock}` : ''}`);
});
$('paste-use').addEventListener('click', onPaste);
$('file-pick').addEventListener('change', onFile);
$('file-sha').addEventListener('input', render);
$('months').addEventListener('input', render);
$('foot-addresses').textContent = `Processor ${CFG.processor}. Opener ${CFG.opener}. Hub ${CFG.hub}. Factory ${CFG.factory}. DomainBinding ${CFG.binding}. SiteRegistry ${CFG.registry}. Chain ${CFG.chainId}. Desk creation code keccak256 ${CFG.creationKeccak || 'none in this build'}.`;
if (CFG.test) {
  $('test-label').textContent = CFG.test;
  $('test-label').hidden = false;
}
$('w-cap').textContent = okbWei(CAP);
setStatus('loading', 'Reading X Layer.');
refresh().then((c) => {
  setStatus('ready', `Fees read: transistor ${okb(c.transistorCost)}, tape-out ${okb(c.tapeoutFee)}, opening ${okb(c.openFee)}. Connect the owner wallet to start.`);
  document.body.dataset.ready = '1';
}, (e) => {
  setStatus('failed', `The console could not start: ${msgOf(e)}`);
  document.body.dataset.ready = '1';
});
