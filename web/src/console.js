// Front Desk owner console. The owner's session steps on X Layer, one click and one wallet signature each: both NAND
// transistors bought in one purchase, two circuits taped out and opened, the site key, the desk deployed and read back, the hand-over, the switch-on,
// the consent message, the visitor's postage, the two withdrawals, then the gateway name and the site files.
// Before a send each step reads its fee and state from the node, checks the call with eth_call, checks the plan against
// the cap and the balance, asks every node again (the node rule of the note page), and reads the wallet last. After a
// send it reads the receipt and the balance before and after on every node that answers, and stops the flow on any
// difference. It never resends. The browser keeps transaction hashes and nothing else. Every chain value is shown
// with textContent; a failed read is unknown, never zero.
import { IMPL_SLOT, ZERO32, decode, decodeRevert, formatOkb, toQuantity } from './abi.js';
import { createRpc, RevertError, RpcDownError, RpcError, revertDataOf } from './rpc.js';
import {
  SEL, TOPICS, callData, deskArgs, consentPayload, checksummedOrNull, expectedDrop, FeeUnknown, mintedTokenIds,
  withdrawnAmount, chunksOf, CHUNK, CHUNKS_MAX, SEGMENT, decodeFileInfo, dynAt, bytesOf, sha256Hex, keccakHex, siteName,
  NETLIST, XLAYER_CHAIN_BIT, utf8, createAddress,
} from './console-abi.js';
import { classifyTx, fundedTo, historyRoles, lostToForget, rolesOf } from './console-recognise.js';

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
      const fact = `${node.host} reports ${differs.join(', ')}, not what the other reads gave`;
      throw Object.assign(new Stop('node-disagrees', `${fact}. The nodes disagree, so nothing was sent. Read the chain again before you retry.`), { fact });
    }
    confirmed++;
  }
  if (confirmed === 0) { // guard: at least one node confirms
    const fact = `No X Layer node confirmed this read (${silent.join(' and ')} did not answer)`;
    throw Object.assign(new Stop('node-unconfirmed', `No X Layer node confirmed this step (${silent.join(' and ')} did not answer), so nothing was sent. Try again in a moment.`), { fact });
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
  txs: [], // saved transactions with a receipt, body and receipt confirmed on every node: { hash, kind, to, tid, desk, receipt, ok, block, index }
  pending: [], // saved transactions not included yet: { hash, kind }
  unknown: [], // saved hashes no node knows, or that are not this console's
  lost: [], // the saved hashes no node knows that are not set aside yet (their nonce is not used yet)
  keys: {}, // the confirmed key (body and receipt) of each saved transaction with a receipt
  tapeIds: [], // circuits minted by the saved tape-out receipts, in chain order; they name no role by themselves
  ids: [], // circuit roles [desk, site], each from a fact that fixes it (recovery)
  gate: null, // { ids, V, lock, text } from recovery(): the verified steps and the lock of each step
  desk: null, // the deployed desk of this build whose read-back passed
  deskTokenId: null, // the deskTokenId that desk reads back on every node
  deskEp: null, // the deskEndpoint that desk reads back on every node
  deskUnread: null, // { address, text } of a saved deploy whose read-back the nodes did not settle: every step is locked
  deskFailed: null, // { address, text } of a deployed desk whose read-back failed
  deskUntied: null, // { hash, address, nonce } of a saved deploy whose receipt names another address than its creation
  deskNonce: null, // the nonce of the saved deploy that made S.desk, from its body confirmed on every node
  chain: {},
  lock: null, // the account-wide lock text: holdings or facts not explained, or a history this browser does not hold in full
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
// the nonce kept next to each saved hash (public facts, nothing secret): the account nonce every answering node
// confirmed just before the send, which is the nonce the wallet uses while the owner keeps to one console tab and sends
// nothing else (brief section 9 item 4), or the nonce of a pasted body confirmed on every node. A pending body read
// from one host never changes it (review round 3, E1): a lower nonce would set a hash aside while it can still be mined
const nonceKey = () => `${storeKey()}/nonces`;
const asideKey = () => `${storeKey()}/set-aside`;
function savedNonces() {
  try {
    const v = JSON.parse(localStorage.getItem(nonceKey()) || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([h, n]) => /^0x[0-9a-f]{64}$/.test(h) && typeof n === 'string' && /^[0-9]{1,20}$/.test(n)));
  } catch {
    return {};
  }
}
function saveHash(h, nonce) {
  if (nonce !== undefined && nonce !== null) {
    const ns = savedNonces();
    ns[h] = String(nonce);
    localStorage.setItem(nonceKey(), JSON.stringify(ns));
  }
  const all = savedHashes();
  if (!all.includes(h)) all.push(h);
  localStorage.setItem(storeKey(), JSON.stringify(all));
}
// a saved hash whose nonce is used by another transaction moves to its own list: it is kept, and it no longer blocks
function setAside(hs) {
  let aside = [];
  try {
    aside = JSON.parse(localStorage.getItem(asideKey()) || '[]');
  } catch {}
  if (!Array.isArray(aside)) aside = [];
  localStorage.setItem(asideKey(), JSON.stringify([...aside, ...hs.filter((h) => !aside.includes(h))]));
  localStorage.setItem(storeKey(), JSON.stringify(savedHashes().filter((h) => !hs.includes(h))));
}

const okTxs = (kind) => S.txs.filter((t) => t.ok && t.kind === kind);
const visitorNow = () => checksummedOrNull($('visitor').value);

/** What a saved transaction of this account did, from a body every answering node confirmed, or null when it is not a
 *  step of this console. `classifyTx` (console-recognise.js) matches the facts fixed for the session: the account,
 *  the configured contracts, the creation code with the ten constructor words, the floor and the consent payload,
 *  with the target and the selector. It does not compare paid values (mint, tape-out, opening, bind), takes a plain
 *  transfer to any recipient as a funding (step 12 counts the one to the visitor, `fundedTo`), a self-transfer of 0
 *  as a wallet cancel, file chunks by selector, and a withdraw-site to any endpoint. The circuit roles and the desk
 *  are compared later, by `verifiedOf` and `historyComplete`. */
function classify(tx) {
  return classifyTx(tx, { ...CFG, account: S.account, transistors: S.transistors, nandId: S.nandId });
}

// guard: the desk is tied to the account and the confirmed deploy nonce, the last 20 bytes of keccak(rlp([account, nonce]))
const deskTied = (account, nonce, address) => typeof nonce === 'bigint' && lower(address) === createAddress(account, nonce);

// the body and the receipt of a saved transaction in one string, so the nodes can be compared: the target, the value,
// the nonce and a keccak of the calldata, then the receipt fields. A node that answers null for the transaction or its
// receipt says it knows no such mined transaction: that disagrees with a node that names one (a replaced or made-up
// hash), so it is never read as a node that did not answer. A node that does not answer at all is still silent.
function savedKey(tx, r) {
  if (tx === null || tx === undefined || r === null || r === undefined) throw new Error('this node answers null for this saved transaction or its receipt'); // guard: a null answer for a saved hash is a disagreement
  if (typeof tx !== 'object') throw new Error('transaction answer is not a transaction');
  const input = tx.input ?? tx.data;
  const body = { hash: lower(tx.hash), from: lower(tx.from), to: tx.to ? lower(tx.to) : null, value: lower(tx.value), nonce: lower(tx.nonce), input: keccakHex(bytesOf(input)) };
  return JSON.stringify({ body, receipt: receiptKey(r) });
}
// a null body is checked before the receipt is asked: a node that answers null and then does not answer the receipt
// read still answered null, so it disagrees and is never read as silent (bar line 2, round 5 G2)
const savedKeyOn = (h) => async (n) => {
  const tx = await n.call('eth_getTransactionByHash', [h]);
  if (tx === null || tx === undefined) return savedKey(tx, null); // guard: a null saved body is a disagreement before its receipt is asked
  const r = await n.call('eth_getTransactionReceipt', [h]);
  return savedKey(tx, r);
};

async function loadSaved() {
  const found = [];
  const pending = [];
  const unknown = [];
  const lost = [];
  const confirm = [];
  const keys = {};
  for (const h of savedHashes()) {
    const tx = await rpc.call('eth_getTransactionByHash', [h]);
    if (tx === null || tx === undefined) {
      lost.push(h);
      continue;
    }
    if (lower(tx.hash) !== h || lower(tx.from) !== S.account) {
      unknown.push(h);
      continue;
    }
    const r = tx.blockNumber ? await rpc.call('eth_getTransactionReceipt', [h]) : null;
    if (!r || !r.blockNumber) {
      // a pending hash blocks every send, whatever it is; its kind is shown and decides nothing
      const c = classify(tx);
      pending.push({ hash: h, kind: c ? c.kind : 'unknown' });
      // guard: the kept nonce stays the one every node confirmed at the send or the paste; a pending body one host gave never changes it
      continue;
    }
    if (lower(r.transactionHash) !== h || lower(r.from) !== S.account) {
      unknown.push(h);
      continue;
    }
    keys[h] = savedKey(tx, r);
    confirm.push([h, savedKeyOn(h)]);
    found.push({ hash: h, tx, receipt: r });
  }
  // the body (target, calldata, value) and the receipt (status, logs, contract address) of every saved transaction are
  // the ones every answering node reports: the steps, the token ids and the desk are taken from them
  if (confirm.length) await onNodes(confirm, keys); // guard: saved receipts are confirmed on every node
  const txs = [];
  for (const f of found) {
    const c = classify(f.tx);
    if (!c) {
      unknown.push(f.hash);
      continue;
    }
    txs.push({ ...c, hash: f.hash, receipt: f.receipt, ok: f.receipt.status === '0x1', block: BigInt(f.receipt.blockNumber), index: BigInt(f.receipt.transactionIndex || '0x0'), nonce: hexQty(f.tx.nonce) });
  }
  // a saved hash no node knows (a cancel or a speed-up in the wallet, a dropped transaction) can still be mined while
  // its nonce is unused, so it blocks every send; it is set aside when every answering node answers null for it and
  // reports this account's nonce above the nonce kept with it (brief section 3, round 3)
  const nonces = savedNonces();
  const proof = lost.filter((h) => nonces[h] !== undefined);
  let aside = [];
  if (proof.length) {
    const A = S.account;
    try {
      const { values } = await onNodes([
        ['accountNonce', async (r) => hexQty(await r.call('eth_getTransactionCount', [A, 'latest'])).toString()],
        ...proof.map((h) => [h, async (r) => String((await r.call('eth_getTransactionByHash', [h])) === null)]),
      ], null);
      aside = lostToForget(proof, values, values.accountNonce, nonces);
      if (aside.length) setAside(aside);
    } catch {
      aside = []; // a disagreement, no answer or a storage refusal keeps every lost hash blocking
    }
  }
  const still = lost.filter((h) => !aside.includes(h));
  unknown.push(...still);
  txs.sort((a, b) => (a.block === b.block ? (a.index < b.index ? -1 : 1) : a.block < b.block ? -1 : 1));
  const ids = [];
  for (const t of txs) {
    if (!t.ok || t.kind !== 'tapeout') continue;
    const m = mintedTokenIds(t.receipt, CFG.processor, S.account);
    if (m.length === 1 && !ids.includes(m[0])) {
      ids.push(m[0]);
      t.tid = m[0];
    }
  }
  S.txs = txs;
  S.pending = pending;
  S.unknown = unknown;
  S.lost = still;
  S.keys = keys;
  S.tapeIds = ids; // the circuits of this account's tape-outs; a role comes from recovery(), never from this order alone
}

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
  // step 1 buys both NAND transistors in one call: two mint prices and one protocol fee (round 6, T11)
  c.purchaseCost = c.mintPrice !== null && c.protocolFee !== null ? 2n * c.mintPrice + c.protocolFee : null;
  c.tapeoutFee = await u(P, SEL.TAPEOUT_FEE);
  c.openFee = await u(CFG.opener, SEL.FEE);
  c.gasPrice = await tryR(async () => hexQty(await rpc.call('eth_gasPrice', [])));
  c.blockTime = await tryR(async () => hexQty((await rpc.call('eth_getBlockByNumber', ['latest', false])).timestamp));
  if (S.account) {
    try {
      await loadSaved();
      c.savedRead = true;
    } catch (e) {
      c.unknown++;
      c.savedRead = false;
      c.savedError = msgOf(e).slice(0, 300);
    }
    const A = S.account;
    c.balance = await tryR(async () => BigInt(await rBalance(A, 'latest')(rpc)));
    c.nonce = await tryR(async () => hexQty(await rpc.call('eth_getTransactionCount', [A, 'latest'])));
    c.nand = T && S.nandId !== null ? await u(T, callData('balanceOf1155', A, S.nandId)) : null;
    c.circuitsHeld = await u(P, callData('balanceOf721', A));
    c.holders = [];
    for (const id of S.tapeIds) c.holders.push(await tryR(() => rAddr(P, callData('ownerOf', id))(rpc)));
    // the desk: the newest deploy of this build whose read-back passes on every node; the circuit it names is read back
    S.desk = null;
    S.deskTokenId = null;
    S.deskEp = null;
    S.deskFailed = null;
    S.deskUnread = null;
    S.deskUntied = null;
    S.deskNonce = null;
    for (const t of okTxs('deploy').slice().reverse()) {
      const a = lower(t.receipt.contractAddress || '');
      // the desk of a saved deploy is the address this account's creation at the confirmed nonce makes; a receipt that
      // names another address locks every step, hand-over included
      if (!deskTied(A, t.nonce, a)) {
        S.deskUntied = { hash: t.hash, address: a, nonce: t.nonce };
        break;
      }
      try {
        const v = await deskReadBack(a, A, null);
        S.desk = a;
        S.deskTokenId = BigInt(v.deskTokenId);
        S.deskEp = v.deskEndpoint;
        S.deskNonce = t.nonce;
        break;
      } catch (e) {
        if (e instanceof Stop && e.state === 'readback-failed') {
          if (!S.deskFailed) S.deskFailed = { address: a, text: e.message };
        } else {
          // a read-back that the nodes disagree on, or that no node answered, is unknown: the saved deploy may be a
          // good desk, so it is never read as "no desk" (that would open a second deploy); holdingsLock locks every step
          c.unknown++;
          S.deskUnread = { address: a, text: msgOf(e).slice(0, 300) };
          break;
        }
      }
    }
    // openings by anyone (brief section 3, round 5): the container of each tape-out circuit of this account, read on
    // every answering node; an opening every answering node reports stands in for step 3 or step 6, whoever paid for
    // it. Nodes that disagree on an opening lock every step until it is read again (holdingsLock, bar line 2, round 5
    // G1); no answer leaves it unknown, and an unknown opening stands in for nothing
    c.openedAll = {};
    c.openedSplit = null;
    for (const id of S.tapeIds.slice(0, 2)) {
      try {
        const { values } = await onNodes([['opened', rBool(CFG.opener, callData('isOpened', P, id))]], null);
        c.openedAll[id] = values.opened === 'true';
      } catch (e) {
        c.unknown++;
        if (e instanceof Stop && e.state === 'node-disagrees' && !c.openedSplit) c.openedSplit = { id, text: String(e.fact || msgOf(e)).slice(0, 300) };
      }
    }
    const R = recovery(c); // guard: recovery
    S.gate = R;
    S.ids = R.ids;
    const [deskId, siteId] = S.ids;
    if (deskId !== undefined) c.deskOpened = await tryR(async () => (await rBool(CFG.opener, callData('isOpened', P, deskId))(rpc)) === 'true');
    if (siteId !== undefined) {
      c.siteOpened = await tryR(async () => (await rBool(CFG.opener, callData('isOpened', P, siteId))(rpc)) === 'true');
      c.siteKey = await tryR(async () => decode.keyFor(await ec(rpc, CFG.hub, callData('keyFor', P, siteId))));
      c.siteContainer = await tryR(() => rAddr(CFG.hub, callData('accountOf', P, siteId))(rpc));
      if (c.siteContainer) c.siteEp = await tryR(() => rB32(CFG.hub, callData('endpointOf', c.siteContainer))(rpc));
    }
    if (S.desk) {
      const D = S.desk;
      c.deskHolder = deskId !== undefined ? await tryR(() => rAddr(P, callData('ownerOf', deskId))(rpc)) : null;
      c.deskEp = await tryR(() => rB32(D, SEL.deskEndpoint)(rpc));
      c.deliveries = await u(D, SEL.deliveries);
      if (c.siteEp) {
        c.siteOf = await tryR(async () => decode.siteOf(await ec(rpc, D, callData('siteOf', c.siteEp))));
        c.accepting = await tryR(async () => decode.accepting(await ec(rpc, D, callData('accepting', c.siteEp))));
      }
    }
    // the shares the two withdrawal steps pay out, each read on every node (brief section 3, round 6, T13): a node that
    // does not answer does not block, nodes that disagree show as such and stop the withdrawal, and no answer at all is
    // unknown. A withdrawal row is done when a withdrawal of this account to the desk is saved and every answering node
    // reads its share as 0; a share above 0 after it (a later note) makes the row ready again in this same profile
    c.share = {};
    if (S.desk) {
      c.share['withdraw-desk'] = await shareOnNodes(c, shareRead('withdraw-desk', S.desk, siteId));
      if (siteId !== undefined) c.share['withdraw-site'] = await shareOnNodes(c, shareRead('withdraw-site', S.desk, siteId));
    }
    for (const k of ['withdraw-site', 'withdraw-desk']) R.V[k] = R.V[k] && Boolean(c.share[k]) && c.share[k].value === 0n; // guard: a withdrawal row is done with its share at 0
    if (c.siteContainer) {
      c.live = await tryR(async () => (await rBool(CFG.binding, callData('isContainerLive', c.siteContainer))(rpc)) === 'true');
      c.paidUntil = await u(CFG.binding, callData('containerPaidUntil', c.siteContainer));
      c.monthlyFee = await u(CFG.binding, SEL.monthlyFee);
      c.fileInfo = await tryR(async () => decodeFileInfo(await ec(rpc, CFG.registry, callData('fileInfo', c.siteContainer, utf8(PATH)))));
      c.nameLive = await tryR(async () => (await rBool(CFG.binding, callData('isLive', utf8(siteName(siteId, CFG.cpuIndex)), c.siteContainer))(rpc)) === 'true');
      c.bindLive = c.nameLive === true && typeof c.paidUntil === 'bigint' && typeof c.blockTime === 'bigint' && c.paidUntil > c.blockTime;
    }
    S.lock = R.text || null;
  }
  S.chain = c;
  render();
  return c;
}

// The share a withdrawal step pays out, each node from its own reads: the site share at the endpoint of the site
// container, or the desk share. The refresh and the withdrawal plan use the same read.
function shareRead(id, D, siteId) {
  if (id === 'withdraw-desk') return rUint(D, SEL.deskBalance);
  return async (r) => {
    const container = await rAddr(CFG.hub, callData('accountOf', CFG.processor, siteId))(r);
    const ep = await rB32(CFG.hub, callData('endpointOf', container))(r);
    return rUint(D, callData('siteBalance', ep))(r);
  };
}
// a share read under the node rule: { value } when the answering nodes agree, { split } with the fact when they
// disagree (a null then no answer included), { unknown } when no node answered
async function shareOnNodes(c, read) {
  try {
    const { values } = await onNodes([['share', read]], null); // guard: the share is read on every node
    return { value: BigInt(values.share) };
  } catch (e) {
    c.unknown++;
    if (e instanceof Stop && e.state === 'node-disagrees') return { split: String(e.fact || msgOf(e)).slice(0, 300) };
    return { unknown: msgOf(e).slice(0, 300) };
  }
}

// Lost storage: after a tape-out the NAND is spent, so a cleared browser would show step 1 as undone. When the account
// holds a circuit or a transistor that no verified saved transaction explains, every step is locked, deploy and
// hand-over included, until the owner pastes the transaction hashes.
// Third-party tokens (brief section 3, round 5): with a complete, recognised history this browser knows every
// transaction the account sent, and an incoming transfer does not move the nonce, so a circuit or a NAND the history
// does not explain is someone else's: the two counts are not checked then. The other checks stay as they are.
function holdingsLock(c, complete) {
  if (c.savedRead === false) return `The saved transactions could not be confirmed on every node (${c.savedError}), so every step is locked. Read the chain again.`;
  if (S.deskUnread) return `The desk ${S.deskUnread.address} of a saved deploy could not be read back on every node (${S.deskUnread.text}), so every step is locked, deploy included. Read the chain again.`; // guard: an unresolved desk read-back locks every step
  if (S.deskUntied) return `The saved deploy ${S.deskUntied.hash} names the contract ${S.deskUntied.address || 'none'}, but this account's creation at nonce ${S.deskUntied.nonce} makes ${createAddress(S.account, S.deskUntied.nonce)}. Every step is locked, hand-over included. Read the chain again.`;
  if (c.nonce === null || c.circuitsHeld === null || c.nand === null || c.holders.some((h) => h === null)) {
    return 'The transactions, circuits and transistors of this account could not be read, so every step is locked. Read the chain again.';
  }
  if (c.openedSplit) return `The nodes disagree on whether the container of circuit #${c.openedSplit.id} is opened (${c.openedSplit.text}), so every step is locked. Read the chain again.`; // guard: an opening the nodes disagree on locks every step
  // round 6: this build buys both NAND transistors in step 1 with one purchase; a session that bought them in more than
  // one purchase (an older build) is read by the console file it started with, never planned again here
  const buys = okTxs('mint').length;
  if (buys > 1) return `This account bought its NAND transistors in ${buys} purchases, and this console build buys both in one purchase in step 1, so every step is locked and nothing is sent. Open the console file this session started with (its build fingerprint is at the foot of the page).`; // guard: another session shape locks every step
  if (complete) return null; // guard: a token the complete history does not explain is someone else's and locks nothing
  const explained = c.holders.filter((h) => h === S.account).length;
  if (c.circuitsHeld > BigInt(explained)) {
    return `This account holds ${c.circuitsHeld} circuit${c.circuitsHeld === 1n ? '' : 's'} of this processor and the saved transactions explain ${explained}. Every step is locked until you paste the tape-out transaction hashes below.`;
  }
  const spare = spareNand();
  if (c.nand > spare) {
    return `This account holds ${c.nand} NAND transistor${c.nand === 1n ? '' : 's'} and the saved transactions explain ${spare}. Every step is locked until you paste the purchase transaction hash below.`;
  }
  return null;
}

// The NAND transistors this account's own confirmed purchases explain: the units its successful mints bought (round 6:
// step 1 buys two in one call) less its tape-outs. A transistor someone else sent in is not counted, so it never marks
// a purchase done (brief section 3, round 5)
function spareNand() {
  const bought = okTxs('mint').reduce((a, t) => a + t.units, 0n); // guard: units bought, not purchase transactions
  const left = bought - BigInt(S.tapeIds.length);
  return left > 0n ? left : 0n;
}
// of the `held` NAND transistors (a bigint read, or null when unknown), the ones this account's purchases explain
function ownNand(held) {
  const spare = spareNand();
  if (typeof held !== 'bigint') return 0n;
  return held < spare ? held : spare;
}

/** The steps verified from saved transactions confirmed on every node, for the roles `ids` ([desk, site]). Step 1 is a
 *  purchase before the desk tape-out; step 4 sends nothing and is verified when step 1 is and the purchases before the
 *  site tape-out (all of them, before it) bought 2 NAND transistors (round 6, T11). The withdrawal rows hold a saved
 *  withdrawal here; the refresh adds that every answering node reads the share as 0.
 *  An opening (step 3 or 6) is this account's own successful opening or one every answering node reports, whoever
 *  paid for it (`opened`, brief section 3, round 5); a reverted opening proves nothing. */
function verifiedOf(ids, complete, opened = () => false) {
  const openedStep = (id) => id !== undefined && (okTxs('open').some((t) => t.tid === id) || opened(id) === true); // guard: an opening by anyone stands in for its step (verified steps)
  const [deskId, siteId] = ids;
  const tapeOf = (id) => (id === undefined ? null : okTxs('tapeout').find((t) => t.tid === id) || null);
  const dT = tapeOf(deskId);
  const sT = tapeOf(siteId);
  const before = (a, b) => a.block < b.block || (a.block === b.block && a.index < b.index);
  const mints = okTxs('mint');
  const units = (list) => list.reduce((a, m) => a + m.units, 0n);
  const D = S.desk;
  const deskMint = dT ? mints.some((m) => before(m, dT)) : complete && mints.length >= 1;
  return {
    'desk-mint': deskMint,
    'desk-tapeout': Boolean(dT),
    'desk-open': openedStep(deskId),
    'site-mint': deskMint && units(sT ? mints.filter((m) => before(m, sT)) : mints) >= 2n, // guard: step 4 is the second unit bought in step 1
    'site-tapeout': Boolean(sT),
    'site-open': openedStep(siteId),
    'site-key': siteId !== undefined && okTxs('key').some((t) => t.tid === siteId),
    deploy: Boolean(D) && deskId !== undefined && S.deskTokenId === deskId,
    handover: Boolean(D) && deskId !== undefined && okTxs('handover').some((t) => t.desk === D && t.tid === deskId),
    'switch-on': Boolean(D) && siteId !== undefined && okTxs('switch-on').some((t) => t.to === D && t.tid === siteId),
    // a consent counts when it went to the endpoint of the desk read back on every node, and never to another endpoint
    consent: siteId !== undefined && Boolean(D) && okTxs('consent').some((t) => t.tid === siteId && t.ep === S.deskEp), // guard: consent verified to the desk endpoint
    fund: fundedTo(S.txs, visitorNow()),
    'withdraw-site': Boolean(D) && okTxs('withdraw-site').some((t) => t.to === D),
    'withdraw-desk': Boolean(D) && okTxs('withdraw-desk').some((t) => t.to === D),
  };
}

// Recovery after lost storage (brief section 3, widened 11-26, round 3):
// - the history is complete when the confirmed saved transactions are the account's nonces 0 to nonce - 1, each
//   recognised, standing in the console's step order (`historyComplete`), so this browser knows every transaction
//   the account sent and they are the console's own;
// - a circuit's role comes from a fact that fixes it: both tape-out receipts (desk, then site, the console's order), the
//   one tape-out of a complete history, or a read-back desk whose deskTokenId is that circuit; never from paste order;
// - every step is locked while the holdings are not explained or the roles disagree;
// - a step unlocks when every step before it is verified from its saved transaction;
// - with a history this browser does not hold in full, a step the chain cannot show as done stays locked until its own
//   hash is pasted and verified.
function recovery(c) {
  // an opening every answering node reports, for a tape-out circuit of this account (read in refresh)
  const opened = (id) => (c.openedAll || {})[id] === true;
  const H = historyRoles(S.txs, c.nonce, S.account, opened);
  const complete = H.complete;
  const held = holdingsLock(c, complete);
  const t = S.tapeIds;
  let ids = [];
  let roleLock = null;
  if (t.length > 2) roleLock = `The saved transactions hold ${t.length} tape-outs, so the desk and site circuits are not fixed. Every step is locked.`;
  else ids = rolesOf(t, H, S.deskTokenId);
  if (S.desk && ids.length && S.deskTokenId !== ids[0]) {
    roleLock = `The desk ${S.desk} reads back circuit #${S.deskTokenId}, and the tape-out receipts name circuit #${ids[0]} as the desk circuit. Every step is locked.`;
    ids = [];
  }
  const V = verifiedOf(ids, complete, opened);
  const sent = typeof c.nonce === 'bigint' ? c.nonce : 'unknown';
  const lock = (id) => {
    if (held) return held;
    if (roleLock) return roleLock;
    for (const p of PRE[id] || []) {
      if (!V[p] && p === 'site-mint') return `Step 4 is read from the purchase of step 1, and the saved purchases bought ${okTxs('mint').reduce((a, t) => a + t.units, 0n)} NAND transistors, not 2, so this step is locked and nothing is sent. Open the console file this session started with (its build fingerprint is at the foot of the page).`;
      if (!V[p] && p === 'fund' && okTxs('fund').length) return 'Step 12 is checked against the visitor account in its field: write the visitor account this session funded, then read the chain again.';
      if (!V[p]) return `Step ${NO[p]} is not verified from a saved transaction confirmed on every node, so this step is locked. Paste the transaction hash of step ${NO[p]} below.`; // guard: every step before this one is verified
    }
    if (!complete && !SHOWN.has(id) && !V[id]) return `This account has sent ${sent} transactions and this browser knows ${S.txs.length}. The chain cannot show whether step ${NO[id]} was sent, so it stays locked until its transaction hash is pasted below. A wallet cancel of this account is pasted the same way.`; // guard: a step the chain cannot show stays locked
    return null;
  };
  const text = held || roleLock || (complete ? null : `This account has sent ${sent} transactions and this browser knows ${S.txs.length}. A step unlocks when every step before it is verified from its transaction hash: paste the hashes below, a wallet cancel of this account among them.`);
  return { ids, V, lock, text, complete };
}

// ------------------------------------------------------------------ the desk read-back

// the desk read back on every node: owner, hub, circuit, share, postage, interval, code rule, retired and the container
// of the circuit it names; `expectId` (when given) is the desk circuit this step expects
async function deskReadBack(address, owner, expectId) {
  const D = address;
  const tokenRead = rUint(D, SEL.deskTokenId);
  const reads = [
    ['code', rCodeHash(D)],
    ['owner', rAddr(D, SEL.owner)],
    ['hub', rAddr(D, SEL.hub)],
    ['deskCircuits', rAddr(D, SEL.deskCircuits)],
    ['deskTokenId', tokenRead],
    ['deskShareBps', rUint(D, SEL.deskShareBps)],
    ['minPostage', rUint(D, SEL.minPostage)],
    ['rateInterval', rUint(D, SEL.rateInterval)],
    ['circuitCodeLength', rUint(D, SEL.deskCodeLength)],
    ['circuitCodePrefixLength', rUint(D, SEL.circuitCodePrefixLength)],
    ['circuitCodePrefix', rB32(D, SEL.circuitCodePrefix)],
    ['retired', rBool(D, SEL.retired)],
    ['deskContainer', rAddr(D, SEL.deskContainer)],
    ['deskEndpoint', rB32(D, SEL.deskEndpoint)],
    ['hubAccount', async (r) => rAddr(CFG.hub, callData('accountOf', CFG.processor, BigInt(await tokenRead(r))))(r)],
  ];
  const { values } = await onNodes(reads, null);
  const want = {
    owner, hub: CFG.hub, deskCircuits: CFG.processor, ...(expectId === null ? {} : { deskTokenId: String(expectId) }), deskShareBps: String(CFG.desk.shareBps),
    minPostage: String(CFG.desk.minPostageWei), rateInterval: String(CFG.desk.rateInterval), circuitCodeLength: String(CFG.codeRule.length),
    circuitCodePrefixLength: String(CFG.codeRule.prefixLength), circuitCodePrefix: lower(CFG.codeRule.prefix), retired: 'false',
  };
  const bad = [];
  if (values.code === 'none') bad.push('no code at the address');
  for (const [k, v] of Object.entries(want)) if (values[k] !== v) bad.push(`${k} is ${values[k]}, not ${v}`);
  if (values.deskContainer !== values.hubAccount) bad.push(`deskContainer ${values.deskContainer} is not hub.accountOf(processor, ${values.deskTokenId}) ${values.hubAccount}`);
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
  { id: 'site-mint', kind: 'mint', gas: 'mint', sends: false }, // round 6: bought in step 1, this row sends nothing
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
const NO = { 'desk-mint': 1, 'desk-tapeout': 2, 'desk-open': 3, 'site-mint': 4, 'site-tapeout': 5, 'site-open': 6, 'site-key': 7, deploy: 8, handover: 9, 'switch-on': 10, consent: 11, fund: 12, note: 13, 'withdraw-site': 14, 'withdraw-desk': 15, bind: 'B', file: 'F' };
// steps 1 to 12 come in order; the withdrawals, the name and the files come after all twelve (the file step also reads
// the name as live, inside its own reads)
const CORE = SESSION1.slice(0, 12);
const PRE = Object.fromEntries(CORE.map((id, i) => [id, CORE.slice(0, i)]));
// nothing waits on the withdrawal rows, the name and the files of session 2 included (round 6, T13)
for (const id of ['withdraw-site', 'withdraw-desk', 'bind', 'file']) PRE[id] = CORE;
// steps whose done state the chain shows, each read inside that step's own plan before any send: opened, the key, the
// holder, the site's whole entry in siteOf (on, holder, floor, circuits, token id), the balances, the name, the file.
// The others (the purchase, tape-outs, deploy, consent, funding) are known from their own transaction alone
const SHOWN = new Set(['desk-open', 'site-open', 'site-key', 'handover', 'switch-on', 'withdraw-site', 'withdraw-desk', 'bind', 'file']);

/** The step's state from the chain reads and the saved transactions, with the recovery lock: { state, text, amount }. */
function stepState(id) {
  const base = baseState(id);
  if (base.state === 'ready' && S.gate) {
    const lk = S.gate.lock(id);
    if (lk) return { state: 'locked', text: lk, amount: base.amount };
  }
  return base;
}

function baseState(id) {
  const c = S.chain;
  const [deskId, siteId] = S.ids;
  const V = S.gate ? S.gate.V : {};
  const st = (state, text = '', amount) => ({ state, text, amount });
  if (!S.account) return st('not-yet', 'Connect the wallet.');
  const pend = S.pending.find((p) => p.kind === STEP[id].kind);
  if (pend) return st('pending', `Transaction ${pend.hash} is waiting to be included. It is not sent again.`);
  switch (id) {
    case 'desk-mint':
      if (V['desk-mint'] || deskId !== undefined) return st('done', deskId !== undefined ? `Bought both NAND transistors; one is spent on the desk circuit #${deskId}.` : 'Bought both NAND transistors.', c.purchaseCost);
      return st('ready', '', c.purchaseCost);
    case 'desk-tapeout':
      if (deskId !== undefined) return st('done', `Desk circuit #${deskId}.`, c.tapeoutFee);
      if (!V['desk-mint'] && !(ownNand(c.nand) > 0n)) return st('not-yet', 'Step 1 comes before this one.', c.tapeoutFee);
      return st('ready', '', c.tapeoutFee);
    case 'desk-open':
      if (deskId === undefined) return st('not-yet', 'The desk circuit is taped out in step 2.', c.openFee);
      if (c.deskOpened === true) return st('done', `Container of #${deskId} opened.`, c.openFee);
      return st(c.deskOpened === null ? 'unknown' : 'ready', '', c.openFee);
    case 'site-mint':
      // round 6: never ready, as this row sends nothing; it reads done from the amount 2 of the step 1 purchase
      if (V['site-mint'] || siteId !== undefined) return st('done', siteId !== undefined ? `Bought in step 1, spent on the site circuit #${siteId}.` : 'Bought in step 1 with the desk transistor. Nothing is sent here.', 0n);
      return st('not-yet', 'Step 1 buys this transistor with the desk transistor. Nothing is sent here.', 0n);
    case 'site-tapeout':
      if (siteId !== undefined) return st('done', `Site circuit #${siteId}.`, c.tapeoutFee);
      if (deskId === undefined || c.deskOpened !== true) return st('not-yet', 'The desk container is opened in step 3.', c.tapeoutFee);
      if (!V['site-mint'] && !(ownNand(c.nand) > 0n && deskId !== undefined)) return st('not-yet', 'Step 1 comes before this one: it buys the site transistor with the desk transistor.', c.tapeoutFee);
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
      if (c.siteOf && c.siteOf.on && lower(c.siteOf.holder) === S.account && c.siteOf.floor === FLOOR && lower(c.siteOf.circuits) === CFG.processor && c.siteOf.tokenId === siteId) return st('done', `Site ${c.siteEp} is on, floor ${okb(c.siteOf.floor)}.`, 0n);
      return st('ready', `Floor ${okb(FLOOR)}.`, 0n);
    case 'consent':
      if (!S.desk || c.siteOpened !== true) return st('not-yet', 'Step 8 comes before this one.', 0n);
      if (V.consent) return st('done', `Sent in ${okTxs('consent')[0].hash}.`, 0n);
      return st('ready', '', 0n);
    case 'fund': {
      const v = c.accepting ? 3n * c.accepting.floor : null;
      if (V.fund) return st('done', `Sent in ${(okTxs('fund').find((t) => t.to === visitorNow()) || okTxs('fund')[0]).hash}.`, v);
      if (!(c.siteOf && c.siteOf.on)) return st('not-yet', 'The site is switched on in step 10.', v);
      return st('ready', '', v);
    }
    case 'note':
      if (c.deliveries > 0n) return st('done', `The desk delivered ${c.deliveries} note${c.deliveries === 1n ? '' : 's'}.`, c.accepting ? c.accepting.floor : null);
      return st('waiting', 'Waiting for the visitor to send a note from the note page.', c.accepting ? c.accepting.floor : null);
    case 'withdraw-site':
    case 'withdraw-desk': {
      // round 6 (T13): ready while every answering node reads the share above 0, whatever was withdrawn before; done
      // when a withdrawal of this account is saved and every answering node reads 0 (the refresh)
      const sh = c.share ? c.share[id] : undefined;
      if (!sh) return st('not-yet', 'Nothing to withdraw yet.', 0n);
      if (sh.split) return st('node-disagrees', `The nodes disagree on this share (${sh.split}). Read the chain again.`, 0n);
      if (sh.value === undefined) return st('unknown', `The share could not be read (${sh.unknown}). Read the chain again.`, 0n);
      if (sh.value > 0n) return st('ready', `${okb(sh.value)} to withdraw.`, 0n); // guard: a share above 0 is ready again
      if (V[id]) return st('done', `Withdrawn in ${okTxs(id).filter((t) => t.to === S.desk).slice(-1)[0].hash}.`, 0n);
      return st('not-yet', 'Nothing to withdraw yet.', 0n);
    }
    case 'bind':
      if (siteId === undefined || c.siteOpened !== true) return st('not-yet', 'The site container is opened in step 6.', null);
      if (c.bindLive === true) return st('done', `${siteName(siteId, CFG.cpuIndex)} is live, paid until ${c.paidUntil}.`, null);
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

// A plan says what one click sends: { reads, expected, build, label, after, received }. `reads` are asked of the
// failover client (the values the step is planned with), then of every node on its own before the wallet is asked.
// `build(v)` makes the transaction { to, data, value } from the values every answering node confirmed and the snapshot
// the click took (account, circuits, desk); a target, an argument or a value comes from no other read. A plan with
// `done` sends nothing: the chain says the step is done. `notYet` names what is missing.
async function planFor(id, snap) {
  const P = CFG.processor;
  const A = snap.account;
  const [deskId, siteId] = snap.ids;
  const D = snap.desk;
  // the site container and endpoint, each node from its own reads
  const containerRead = (r) => rAddr(CFG.hub, callData('accountOf', P, siteId))(r);
  const siteEpRead = async (r) => rB32(CFG.hub, callData('endpointOf', await containerRead(r)))(r);
  switch (id) {
    case 'desk-mint':
    case 'site-mint': {
      const desk = id === 'desk-mint';
      const t = snap.tapeIds;
      if (t.length >= (desk ? 1 : 2)) return { done: `The ${desk ? 'desk' : 'site'} circuit exists (#${t[desk ? 0 : 1]}). Nothing was sent.` };
      // round 6 (T11): one purchase of both NAND transistors in step 1 checks the supply cap once, before any spend; a
      // stranger who buys the rest of the supply after it can strand nothing, and step 4 reads done from step 1
      const units = desk ? 2n : 0n; // guard: step 1 buys both NAND transistors and step 4 buys none
      if (units === 0n) {
        if (snap.V['site-mint']) return { done: 'The site transistor was bought in step 1 with the desk transistor. Nothing was sent.' };
        return { notYet: 'Step 1 buys the site transistor with the desk transistor. Nothing is sent here.' };
      }
      if (!desk && snap.chain.deskOpened !== true) return { notYet: 'The desk container is opened in step 3.' };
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
      // a held transistor counts when this account's own confirmed purchases explain it (the units bought less its tape-outs);
      // one someone else sent in is not this step's purchase (brief section 3, round 5)
      const own = ownNand(BigInt(pre.nand));
      if (desk && own >= 1n) return { done: `This account holds ${own} NAND transistor${own === 1n ? '' : 's'} that its own purchase explains, so they are not bought again. Nothing was sent.` }; // guard: a held transistor is not bought again (desk)
      if (!desk && own >= 1n) return { done: 'This account holds a NAND transistor for the site circuit. It is not bought again. Nothing was sent.' }; // guard: a held transistor is not bought again (site)
      // `units` transistors: mintPrice for each and one protocolFee per call (both hosts, eth_call at the fork block:
      // 2 x 0.00001 + 0.00066 = 0.00068 OKB is accepted, 1 wei less is refused)
      const value = (v) => units * BigInt(v.mintPrice) + BigInt(v.protocolFee);
      return {
        reads, expected: pre, label: `${okbWei(value(pre))} for ${units} NAND transistor${units === 1n ? '' : 's'}`,
        build: (v) => ({ to: v.transistors, data: callData('mint', BigInt(v.nandId), units), value: value(v) }),
      };
    }
    case 'desk-tapeout':
    case 'site-tapeout': {
      const desk = id === 'desk-tapeout';
      if (snap.tapeIds.length >= (desk ? 1 : 2)) return { done: `The ${desk ? 'desk' : 'site'} circuit exists. Nothing was sent.` };
      const reads = [
        ['tapeoutFee', rUint(P, SEL.TAPEOUT_FEE)],
        ['nand', rUint(S.transistors, callData('balanceOf1155', A, S.nandId))],
      ];
      const pre = await readVia(rpc, reads);
      if (BigInt(pre.nand) < 1n) return { notYet: 'This account holds no NAND transistor. The purchase step comes before this one.' };
      return {
        reads, expected: pre, label: `${okbWei(BigInt(pre.tapeoutFee))} for the tape-out`,
        build: (v) => ({ to: P, data: callData('tapeout', NETLIST, 0n, 1n), value: BigInt(v.tapeoutFee) }),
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
      return {
        reads, expected: pre, label: `${okbWei(BigInt(pre.openFee))} to open the container of #${tid}`,
        build: (v) => ({ to: CFG.opener, data: callData('open', P, tid), value: BigInt(v.openFee) }),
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
      const keyRead = async (r) => { const k = decode.keyFor(await ec(r, CFG.hub, callData('keyFor', P, siteId))); return `${k.usable} ${lower(k.key)}`; };
      const reads = [
        ['opened', rBool(CFG.opener, callData('isOpened', P, siteId))],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['key', keyRead],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.key.startsWith('true ')) return { done: `The site already has a usable key (${pre.key.slice(5)}). It is not replaced from here. Nothing was sent.` };
      if (pre.opened !== 'true' || pre.holder !== A) return { notYet: 'The site container must be opened and held by this account.' };
      return {
        reads, expected: pre, label: `key ${key}`,
        build: () => ({ to: CFG.hub, data: callData('publishKey', P, siteId, 1n, 0n, key, XLAYER_CHAIN_BIT), value: 0n }),
        after: async () => {
          const { values } = await onNodes([['key', keyRead]], null);
          if (values.key !== `true ${key}`) halt('receipt-odd', `The hub reports the site key as ${values.key}, not usable ${key}.`);
          return `Key ${key} is usable.`;
        },
      };
    }
    case 'deploy': {
      if (D) return { done: `The desk ${D} is deployed and reads back. Nothing was sent.` };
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
      return {
        reads, expected: pre, label: `the desk, owner ${A}, circuit #${deskId}`,
        build: () => ({
          to: null, value: 0n,
          data: CFG.creationCode + deskArgs({
            hub: CFG.hub, owner: A, circuits: P, tokenId: deskId, shareBps: CFG.desk.shareBps, minPostage: CFG.desk.minPostageWei,
            rateInterval: CFG.desk.rateInterval, codeLength: CFG.codeRule.length, prefixLength: CFG.codeRule.prefixLength, prefix: CFG.codeRule.prefix,
          }),
        }),
        // the nonce of the sent creation, from its body on every answering node. A node without the body yet is asked
        // again for a bounded time (15 times 2 seconds, as the fresh receipt); a node that still answers null names no
        // such transaction, which disagrees with the node that gave it (bar line 2: a null is an answer, round 5 F3)
        verifyReads: (bn, hash) => [['txNonce', async (r) => {
          let seen = false;
          for (let i = 0; i < 15; i++) {
            let t;
            try {
              t = await r.call('eth_getTransactionByHash', [hash]);
            } catch (e) {
              throw nullThenSilent(seen, e, 'the body of the sent deploy');
            }
            if (t !== null && t !== undefined) return hexQty(t.nonce).toString();
            seen = true;
            await sleep(2000);
          }
          throw new Error('this node answers null for the body of the sent deploy'); // guard: a null deploy body is a disagreement
        }]],
        after: async (rc, vv) => {
          const a = lower(rc.contractAddress || '');
          if (!/^0x[0-9a-f]{40}$/.test(a)) halt('receipt-odd', 'The deploy receipt names no contract address.');
          if (!deskTied(A, BigInt(vv.txNonce), a)) halt('receipt-odd', `The deploy receipt names ${a}, but this account's creation at nonce ${vv.txNonce} makes ${createAddress(A, BigInt(vv.txNonce))}. The flow stops here.`);
          try {
            await deskReadBack(a, A, deskId);
          } catch (e) {
            if (e instanceof Stop && e.state === 'readback-failed') {
              S.deskFailed = { address: a, text: e.message };
              halt('readback-failed', e.message);
            }
            throw e;
          }
          S.desk = a;
          S.deskTokenId = deskId;
          S.deskNonce = BigInt(vv.txNonce);
          return `Desk ${a}, read back as deployed.`;
        },
      };
    }
    case 'handover': {
      if (!D) return { notYet: 'The desk is deployed and read back in step 8.' };
      // the hand-over tie: the desk is the address the frozen snapshot's account creates at the saved deploy's nonce
      // (its body confirmed on every node), never a contract a receipt alone names
      if (!deskTied(A, snap.deskNonce, D)) throw new Stop('desk-untied', `The desk ${D} is not the contract this account's deploy at nonce ${snap.deskNonce} creates. Nothing was sent.`);
      await deskReadBack(D, A, deskId); // the read-back again, right before the circuit leaves the account
      const reads = [['holder', rAddr(P, callData('ownerOf', deskId))], ['deskCode', rCodeHash(D)], ['deskTokenId', rUint(D, SEL.deskTokenId)]];
      const pre = await readVia(rpc, reads);
      if (pre.deskTokenId !== String(deskId)) throw new Stop('readback-failed', `The desk ${D} names circuit #${pre.deskTokenId}, not the desk circuit #${deskId}. Nothing was sent.`);
      if (pre.holder === D) return { done: `The desk already holds circuit #${deskId}. Nothing was sent.` };
      if (pre.holder !== A) return { notYet: `Circuit #${deskId} is held by ${pre.holder}, not this account.` };
      return {
        reads, expected: pre, label: `circuit #${deskId} to the desk ${D}`,
        build: (v) => ({ to: P, data: callData('safeTransferFrom', A, D, BigInt(v.deskTokenId)), value: 0n }),
        after: async () => {
          const { values } = await onNodes([['holder', reads[0][1]]], null);
          if (values.holder !== D) halt('receipt-odd', `Circuit #${deskId} reads as held by ${values.holder}, not the desk.`);
          return `The desk holds circuit #${deskId}.`;
        },
      };
    }
    case 'switch-on': {
      if (!D || siteId === undefined) return { notYet: 'Steps 7 and 8 come before this one.' };
      const reads = [
        ['site', async (r) => { const k = decode.keyFor(await ec(r, CFG.hub, callData('keyFor', P, siteId))); return `${k.opened} ${lower(k.current)} ${k.usable}`; }],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['minPostage', rUint(D, SEL.minPostage)],
        ['siteEp', siteEpRead],
        ['siteOf', async (r) => { const x = decode.siteOf(await ec(r, D, callData('siteOf', await siteEpRead(r)))); return `${x.on} ${lower(x.holder)} ${x.floor} ${lower(x.circuits)} ${x.tokenId}`; }],
      ];
      const pre = await readVia(rpc, reads);
      // done when the desk's entry for the site is the whole target on every answering node: on, held by this account,
      // the session floor, this processor, the site circuit
      const target = `true ${A} ${FLOOR} ${P} ${siteId}`;
      if (pre.siteOf === target) { // guard: switch-on is done from siteOf
        const { line } = await onNodes(reads, pre);
        return { done: `Site ${pre.siteEp} is on for this account at the floor ${okbWei(FLOOR)} with circuit #${siteId} (${line}). Nothing was sent.` };
      }
      if (pre.siteOf !== target && pre.siteOf.startsWith('true ')) throw new Stop('switch-refused', `The desk reads the site as on with another entry (${pre.siteOf}), not on for this account at the floor ${okbWei(FLOOR)} with circuit #${siteId}. It is not switched again from here. Nothing was sent.`);
      if (pre.site !== `true ${A} true`) return { notYet: `The site must be opened, held by this account and have a usable key (reads ${pre.site}).` };
      if (pre.holder !== A) return { notYet: `Site circuit #${siteId} is held by ${pre.holder}.` };
      if (FLOOR < BigInt(pre.minPostage)) throw new Stop('switch-refused', `The floor ${okb(FLOOR)} is below the desk minimum ${okb(BigInt(pre.minPostage))}. Nothing was sent.`);
      return {
        reads, expected: pre, label: `site #${siteId}, floor ${okbWei(FLOOR)}`,
        build: () => ({ to: D, data: callData('switchOn', P, siteId, FLOOR), value: 0n }),
        after: async (rc, vv, tx, cv) => {
          const { values } = await onNodes([['siteOf', async (r) => { const s = decode.siteOf(await ec(r, D, callData('siteOf', cv.siteEp))); return `${s.on} ${lower(s.holder)} ${s.floor} ${lower(s.circuits)} ${s.tokenId}`; }]], null);
          if (values.siteOf !== `true ${A} ${FLOOR} ${P} ${siteId}`) halt('receipt-odd', `The desk reads the site as ${values.siteOf}.`);
          return `Site ${cv.siteEp} is on, floor ${okb(FLOOR)}.`;
        },
      };
    }
    case 'consent': {
      if (!D || siteId === undefined) return { notYet: 'Step 8 comes before this one.' };
      if (snap.V.consent) return { done: `The consent message was sent in ${okTxs('consent')[0].hash}. Nothing was sent.` };
      const deskEpRead = rB32(D, SEL.deskEndpoint);
      const reads = [
        ['deskEp', deskEpRead],
        ['siteContainer', containerRead],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['count0', async (r) => rUint(CFG.hub, callData('inboxCount', await deskEpRead(r)))(r)],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.holder !== A) return { notYet: `Site circuit #${siteId} is held by ${pre.holder}.` };
      return {
        reads, expected: pre, label: `public message to the desk endpoint ${pre.deskEp}`,
        build: (v) => ({ to: CFG.hub, data: callData('hubSend', P, siteId, v.deskEp, ZERO32, consentPayload(CFG.consent)), value: 0n }),
        after: async (rc, vv, tx, cv) => {
          const count0 = BigInt(cv.count0);
          const { values } = await onNodes([
            ['count', rUint(CFG.hub, callData('inboxCount', cv.deskEp))],
            ['sender', async (r) => lower(decode.inboxAt(await ec(r, CFG.hub, callData('inboxAt', cv.deskEp, count0))).from)],
          ], null);
          if (values.count !== String(count0 + 1n) || values.sender !== cv.siteContainer) halt('receipt-odd', `The desk inbox reads ${values.count} entries, entry ${count0} from ${values.sender}; expected ${count0 + 1n} entries and the site container ${cv.siteContainer}.`);
          return `In the desk inbox as entry ${count0}, from the site container.`;
        },
      };
    }
    case 'fund': {
      if (!D || siteId === undefined) return { notYet: 'The site is switched on in step 10.' };
      const visitor = checksummedOrNull($('visitor').value);
      if (snap.V.fund) return { done: `The visitor was funded in ${(okTxs('fund').find((t) => t.to === visitor) || okTxs('fund')[0]).hash}. It is not paid again. Nothing was sent.` };
      if (!visitor) return { notYet: 'Paste the visitor account in its checksummed form (mixed case, EIP-55).' };
      if (visitor === A) return { notYet: 'The visitor account must be another account than this one.' };
      const reads = [
        ['siteEp', siteEpRead],
        ['accepting', async (r) => { const x = decode.accepting(await ec(r, D, callData('accepting', await siteEpRead(r)))); return `${x.ok} ${x.floor}`; }],
        ['visitorBalance', rBalance(visitor, 'latest')],
        ['visitorNonce', async (r) => hexQty(await r.call('eth_getTransactionCount', [visitor, 'latest'])).toString()],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.accepting.split(' ')[0] !== 'true') return { notYet: 'The desk does not accept notes for the site yet.' };
      const valueOf = (v) => 3n * BigInt(v.accepting.split(' ')[1]); // three postages at the site's floor
      const value = valueOf(pre);
      // a saved hash is not the sole record of the funding: a visitor that holds three postages or has sent a
      // transaction is not funded again, whatever this browser has stored
      if (BigInt(pre.visitorBalance) >= value || BigInt(pre.visitorNonce) > 0n) return { done: `The visitor account holds ${okbWei(BigInt(pre.visitorBalance))} and has sent ${pre.visitorNonce} transaction${pre.visitorNonce === '1' ? '' : 's'}, so it is not funded again. Nothing was sent.` }; // guard: a funded visitor is not paid again
      return {
        reads, expected: pre, label: `${okbWei(value)} to ${visitor}`,
        build: (v) => ({ to: visitor, data: '0x', value: valueOf(v) }),
        verifyReads: (bn) => [['visitorBefore', rBalance(visitor, q(bn - 1n))], ['visitorAfter', rBalance(visitor, q(bn))]],
        after: async (rc, values, tx) => {
          const got = BigInt(values.visitorAfter) - BigInt(values.visitorBefore);
          if (got !== tx.value) halt('balance-mismatch', `The visitor balance rose by ${signedOkb(got)} (${got} wei), not by ${okbWei(tx.value)}. The flow stops here.`);
          return `The visitor received ${okb(tx.value)}.`;
        },
      };
    }
    case 'withdraw-site':
    case 'withdraw-desk': {
      if (!D) return { notYet: 'The desk is not deployed.' };
      const site = id === 'withdraw-site';
      if (site && siteId === undefined) return { notYet: 'The site circuit is not known.' };
      const sh = snap.chain.share ? snap.chain.share[id] : undefined;
      if (sh && sh.split) throw new Stop('node-disagrees', `The nodes disagree on this share (${sh.split}). Nothing was sent. Read the chain again before you retry.`); // guard: a share the nodes disagreed on in this click's refresh stops the withdrawal
      const balRead = shareRead(id, D, siteId);
      const reads = [['amount', balRead], ['owner', rAddr(D, SEL.owner)], ...(site ? [['siteEp', siteEpRead]] : [])];
      const pre = await readVia(rpc, reads);
      if (BigInt(pre.amount) === 0n) return { notYet: 'Nothing to withdraw.' };
      if (!site && pre.owner !== A) return { notYet: `The desk owner is ${pre.owner}, not this account.` };
      const topic = site ? TOPICS.SiteWithdrawn : TOPICS.DeskWithdrawn;
      return {
        reads, expected: pre, label: `${okbWei(BigInt(pre.amount))} back to this account`,
        build: (v) => ({ to: D, data: site ? callData('withdrawSite', v.siteEp, A) : callData('withdrawDesk', A), value: 0n }),
        received: (receipt, tx, cv) => {
          const amount = BigInt(cv.amount);
          const got = withdrawnAmount(receipt, D, topic);
          if (got !== amount) halt('receipt-odd', `The desk logged a withdrawal of ${got === null ? 'nothing' : okbWei(got)}, not the ${okbWei(amount)} read before.`);
          return amount;
        },
        after: async (rc, vv, tx, cv) => {
          const { values } = await onNodes([['left', balRead]], null);
          if (values.left !== '0') halt('receipt-odd', `The desk still reads ${values.left} wei for this share.`);
          return `${okb(BigInt(cv.amount))} withdrawn.`;
        },
      };
    }
    case 'bind': {
      if (siteId === undefined || snap.chain.siteOpened !== true) return { notYet: 'The site container is opened in step 6.' };
      const months = monthsOrNull();
      if (months === null) return { notYet: 'Write the months as a whole number from 1 to 120.' };
      const name = siteName(siteId, CFG.cpuIndex);
      const paidRead = async (r) => rUint(CFG.binding, callData('containerPaidUntil', await containerRead(r)))(r);
      const reads = [
        ['bindingImplementation', rSlot(CFG.binding)],
        ['cpu', rAddr(CFG.factory, callData('cpuAt', BigInt(CFG.cpuIndex)))],
        ['monthlyFee', rUint(CFG.binding, SEL.monthlyFee)],
        ['container', containerRead],
        ['holder', rAddr(P, callData('ownerOf', siteId))],
        ['isLive', async (r) => rBool(CFG.binding, callData('isLive', utf8(name), await containerRead(r)))(r)],
        ['paidUntil', paidRead],
        // paid when containerPaidUntil is after the latest block time of that node
        ['paid', async (r) => String(BigInt(await paidRead(r)) > hexQty((await r.call('eth_getBlockByNumber', ['latest', false])).timestamp))],
      ];
      const pre = await readVia(rpc, reads);
      if (pre.bindingImplementation !== CFG.bindingImplementation) throw new Stop('bind-refused', `DomainBinding runs implementation ${pre.bindingImplementation}, not ${CFG.bindingImplementation}. Nothing was sent.`);
      if (pre.cpu !== P) throw new Stop('bind-refused', `Factory index ${CFG.cpuIndex} is ${pre.cpu}, not the processor ${P}, so the name ${name} would point elsewhere. Nothing was sent.`);
      if (pre.holder !== A) return { notYet: `Site circuit #${siteId} is held by ${pre.holder}.` };
      if (pre.isLive === 'true' && pre.paid === 'true') { // guard: bind is done from the chain
        const { line } = await onNodes(reads, pre);
        return { done: `${name} is bound and live, paid until ${pre.paidUntil} (${line}). Nothing was sent.` };
      }
      const valueOf = (v) => BigInt(months) * BigInt(v.monthlyFee);
      return {
        reads, expected: pre, label: `${name} for ${months} month${months === 1 ? '' : 's'}, ${okbWei(valueOf(pre))}`,
        build: (v) => ({ to: CFG.binding, data: callData('bind', utf8(name), v.container, BigInt(months)), value: valueOf(v) }),
        after: async (rc, vv, tx, cv) => {
          const { values } = await onNodes([
            ['isLive', rBool(CFG.binding, callData('isLive', utf8(name), cv.container))],
            ['isContainerLive', rBool(CFG.binding, callData('isContainerLive', cv.container))],
            ['paidUntil', rUint(CFG.binding, callData('containerPaidUntil', cv.container))],
          ], null);
          if (values.isLive !== 'true' || values.isContainerLive !== 'true') halt('receipt-odd', `After the bind isLive is ${values.isLive} and isContainerLive is ${values.isContainerLive}.`);
          return `${name} is live; containerPaidUntil moved from ${cv.paidUntil} to ${values.paidUntil} (${BigInt(values.paidUntil) - BigInt(cv.paidUntil)} seconds for ${months} month${months === 1 ? '' : 's'}).`;
        },
      };
    }
    case 'file':
      return planFile(snap, containerRead);
    default:
      return { notYet: 'This step has no action here.' };
  }
}

async function planFile(snap, containerRead) {
  const A = snap.account;
  const siteId = snap.ids[1];
  if (siteId === undefined) return { notYet: 'The site circuit is not taped out yet.' };
  if (!S.file) return { notYet: 'Pick the file and paste its sha256.' };
  const file = S.file;
  const sha = file.sha;
  if (sha !== lower($('file-sha').value.trim())) return { notYet: `The file's sha256 is ${sha}; it does not equal the one pasted. Nothing was sent.` };
  const bytes = file.bytes;
  const parts = chunksOf(bytes);
  if (!parts.length || parts.length > CHUNKS_MAX) return { notYet: `The file has ${bytes.length} bytes; the registry holds 1 to ${CHUNKS_MAX} chunks of ${CHUNK}.` };
  const infoOf = async (r, container) => {
    const i = decodeFileInfo(await ec(r, CFG.registry, callData('fileInfo', container, utf8(PATH))));
    return `${i.size} ${i.sha256} ${i.chunkCount} ${i.contentType}`;
  };
  const reads = [
    ['registryImplementation', rSlot(CFG.registry)],
    ['chunkMax', rUint(CFG.registry, SEL.CHUNK_MAX)],
    ['chunksMax', rUint(CFG.registry, SEL.CHUNKS_MAX)],
    ['container', containerRead],
    ['canEdit', async (r) => rBool(CFG.registry, callData('canEdit', await containerRead(r), A))(r)],
    ['info', async (r) => infoOf(r, await containerRead(r))],
    ['nameLive', async (r) => rBool(CFG.binding, callData('isContainerLive', await containerRead(r)))(r)],
  ];
  const pre = await readVia(rpc, reads);
  if (pre.registryImplementation !== CFG.registryImplementation) throw new Stop('file-refused', `SiteRegistry runs implementation ${pre.registryImplementation}, not ${CFG.registryImplementation}. Nothing was sent.`);
  if (pre.chunkMax !== String(CHUNK) || pre.chunksMax !== String(CHUNKS_MAX)) throw new Stop('file-refused', `SiteRegistry limits are ${pre.chunkMax} bytes and ${pre.chunksMax} chunks, not ${CHUNK} and ${CHUNKS_MAX}. Nothing was sent.`);
  if (pre.canEdit !== 'true') return { notYet: `This account cannot edit the site container ${pre.container}.` };
  if (pre.nameLive !== 'true') return { notYet: 'The gateway name of the site container is not live. Bind it in step B before the files.' };
  // resume: the registry holds a prefix of this very file (same declared sha256, whole chunks so far)
  const resumeAt = (info) => {
    const [size, declared, count] = info.split(' ');
    const c = Number(count);
    return { size, c, k: declared === sha && c > 0 && c <= parts.length && BigInt(size) === BigInt(Math.min(c * CHUNK, bytes.length)) ? c : 0 };
  };
  const r0 = resumeAt(pre.info);
  if (r0.k === parts.length) {
    await fileReadBack(pre.container, file);
    return { done: S.fileDoneText };
  }
  const build = (v) => {
    const C = v.container; // guard: the file container is the confirmed one
    const { k } = resumeAt(v.info);
    const data = k === 0
      ? callData('putFile', C, utf8(PATH), utf8(CTYPE), '0x' + sha, parts[0])
      : callData('appendChunk', C, utf8(PATH), BigInt(k), parts[k]);
    return { to: CFG.registry, data, value: 0n, k, container: C };
  };
  const replaces = r0.k === 0 && r0.c > 0;
  return {
    reads, expected: pre, chunksLeft: parts.length - r0.k, build,
    label: `chunk ${r0.k + 1} of ${parts.length} (${parts[r0.k].length} bytes)${replaces ? `, replacing the ${r0.size}-byte file at ${PATH}` : ''}`,
    after: async (rc, vv, tx) => {
      const { k, container } = tx;
      const want = Math.min((k + 1) * CHUNK, bytes.length);
      const logs = (rc.logs || []).filter((l) => lower(l.address) === CFG.registry && lower(l.topics && l.topics[0]) === TOPICS.FileSet);
      if (logs.length !== 1 || lower(logs[0].topics[1]) !== '0x' + container.slice(2).padStart(64, '0')) halt('receipt-odd', `Chunk ${k + 1}: ${logs.length} FileSet records for the container.`);
      const h = String(logs[0].data).slice(2);
      const setSize = BigInt('0x' + h.slice(64, 128));
      const setHash = h.slice(128, 192);
      if (setSize !== BigInt(want) || setHash !== sha) halt('receipt-odd', `Chunk ${k + 1}: FileSet size ${setSize} and hash ${setHash}, not ${want} and ${sha}.`);
      if (k + 1 === parts.length) {
        await fileReadBack(container, file);
        return S.fileDoneText;
      }
      return `Chunk ${k + 1} of ${parts.length} stored; ${want} of ${bytes.length} bytes.`;
    },
  };
}

// the file read back the way the kernel reads it: fileInfo on every node that answers, then readRange in segments
async function fileReadBack(container, file) {
  const bytes = file.bytes;
  const sha = file.sha;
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
    'desk-mint': c.purchaseCost, 'desk-tapeout': c.tapeoutFee, 'site-tapeout': c.tapeoutFee,
    'desk-open': c.openFee, 'site-open': c.openFee, fund: c.accepting ? 3n * c.accepting.floor : 3n * FLOOR,
  };
  const gasOf = (s) => BigInt(CFG.gas[s.gas]) * gasPrice;
  if (!SESSION1.includes(id)) return value + gasOf(STEP[id]);
  let total = 0n;
  for (const sid of SESSION1.slice(SESSION1.indexOf(id))) {
    const s = STEP[sid];
    if (!s.kind || s.sends === false) continue;
    if (sid !== id && stepState(sid).state === 'done') continue;
    const v = sid === id ? value : est[sid] === undefined ? 0n : est[sid];
    if (v === null) return null;
    total += v + gasOf(s);
  }
  return total;
}

// the request for the node or the wallet: from the snapshot's account, with the built target, calldata and value
function txFor(tx, snap, forWallet) {
  const out = { from: snap.account, data: tx.data, value: toQuantity(tx.value) };
  if (tx.to) out.to = tx.to;
  if (forWallet) out.chainId = CHAIN_HEX;
  return out;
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
async function walletUnchanged(snap) {
  let chain;
  let accounts;
  try {
    chain = lower(await snap.provider.request({ method: 'eth_chainId' }));
    accounts = await snap.provider.request({ method: 'eth_accounts' });
  } catch (e) {
    throw new Stop('wallet-error', `The wallet could not be read just before sending, so nothing was sent: ${msgOf(e)}`);
  }
  if (chain !== CHAIN_HEX) throw new Stop('wrong-network', 'The wallet moved to another network. Switch it back to X Layer (chain 196). Nothing was sent.');
  if (!Array.isArray(accounts) || lower(accounts[0] || '') !== snap.account) throw new Stop('account-changed', 'The wallet account changed. Nothing was sent. Reload the page to read the new account.');
  if (S.account !== snap.account || S.provider !== snap.provider) throw new Stop('account-changed', 'The page account changed during the step. Nothing was sent. Reload the page.');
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

// the receipt fields the checks use, in one string so the nodes can be compared; the callers handle a null receipt
function receiptKey(r) {
  if (r === null) throw new RpcError(0, 'no receipt yet');
  if (typeof r !== 'object' || !r.blockNumber) throw new Error('receipt answer is not a receipt');
  const pick = {};
  for (const k of 'transactionHash from to contractAddress status blockNumber transactionIndex gasUsed effectiveGasPrice l1Fee operatorFeeScalar operatorFeeConstant'.split(' ')) {
    if (r[k] !== undefined && r[k] !== null) pick[k] = lower(r[k]);
  }
  const logs = (Array.isArray(r.logs) ? r.logs : []).map((l) => [lower(l.address), (l.topics || []).map(lower), lower(l.data)]);
  pick.logs = keccakHex(utf8(JSON.stringify(logs)));
  return JSON.stringify(pick);
}
// in a bounded retry, a node that answered null and then does not answer at all is not silent: its null was an
// answer, so it still disagrees with the node that names the transaction (bar line 2, round 5 G2)
function nullThenSilent(seenNull, e, what) {
  if (seenNull && (e instanceof RpcDownError || e instanceof RpcError)) return new Error(`this node answered null for ${what}, then did not answer`); // guard: a null then no answer is a disagreement
  return e;
}
// the receipt of the transaction just sent, on one node: a node without it yet is asked again for a bounded time
// (15 times 2 seconds); a node that still answers null names no mined transaction, which disagrees with the node that
// gave the receipt (brief section 3, bar line 2: a null is an answer), so the other node alone never verifies the step
const freshReceipt = (hash) => async (r) => {
  let seen = false;
  for (let i = 0; i < 15; i++) {
    let rc;
    try {
      rc = await r.call('eth_getTransactionReceipt', [hash]);
    } catch (e) {
      throw nullThenSilent(seen, e, 'the receipt of the sent transaction');
    }
    if (rc !== null && rc !== undefined) return receiptKey(rc);
    seen = true;
    await sleep(2000);
  }
  throw new Error('this node answers null for the receipt of the sent transaction'); // guard: a null fresh receipt is a disagreement
};

// The account facts the recovery gate was decided on (nonce, circuits held, NAND held, the holder of each tape-out
// circuit), read on every node with the values of this click's refresh as the expected answers: a gate opened by one
// host's answers sends nothing.
function factReads(snap) {
  const A = snap.account;
  const c = snap.chain;
  const reads = [
    ['accountNonce', async (r) => hexQty(await r.call('eth_getTransactionCount', [A, 'latest'])).toString()],
    ['accountCircuits', rUint(CFG.processor, callData('balanceOf721', A))],
    ['accountNand', rUint(S.transistors, callData('balanceOf1155', A, S.nandId))],
  ];
  const expected = { accountNonce: String(c.nonce), accountCircuits: String(c.circuitsHeld), accountNand: String(c.nand) };
  snap.tapeIds.forEach((id, i) => {
    reads.push([`tapeHolder${i}`, rAddr(CFG.processor, callData('ownerOf', id))]);
    expected[`tapeHolder${i}`] = String(c.holders[i]);
  });
  // the openings that stand in for step 3 or 6 (round 5), so a gate one host opened sends nothing
  snap.tapeIds.slice(0, 2).forEach((id, i) => {
    reads.push([`tapeOpened${i}`, rBool(CFG.opener, callData('isOpened', CFG.processor, id))]);
    expected[`tapeOpened${i}`] = String(Boolean(c.openedAll) && c.openedAll[id] === true);
  });
  return { reads, expected };
}

// a refused step 1 (round 6b, H2): the shared refusal text says this attempt sent nothing, and this adds a claim about
// the session from the confirmed history alone. A step 1 reverted on chain (a buy-out mined ahead of it, H1) or a
// wallet cancel spent gas, so no claim says the session paid nothing; with a complete history in which no transaction
// succeeded as a step, nothing was bought
function stepOneRefused() {
  const none = Boolean(S.gate) && S.gate.complete === true && !S.txs.some((t) => t.ok && t.kind !== 'cancel');
  return none ? ' Every transaction this account has sent is known here and none of them is a step that succeeded on chain, so no step of this session is done and nothing was bought.' : '';
}

async function sendStep(id, plan, snap) {
  const step = STEP[id];
  const gasPrice = snap.chain.gasPrice;
  if (gasPrice === null || gasPrice === undefined) throw new Stop('plan-unknown', 'The gas price could not be read, so the planned spend is unknown. Nothing was sent.');
  // the draft from the planning reads; the transaction sent is built again from the values every node confirmed
  const draft = plan.build(plan.expected);
  const planned = plannedSpend(id, draft.value, gasPrice);
  if (planned === null) throw new Stop('plan-unknown', 'A fee of a later step could not be read, so the planned spend is unknown. Nothing was sent.');
  $('w-plan').textContent = okbWei(planned);
  if (planned > CAP) throw new Stop('over-cap', `The planned spend from this step on is ${okbWei(planned)}, over the cap of ${okb(CAP)}. Nothing was sent.`); // guard: the cap
  const bal = snap.chain.balance;
  if (bal === null || bal === undefined) throw new Stop('plan-unknown', 'The account balance could not be read. Nothing was sent.');
  if (planned > bal) throw new Stop('low-balance', `The planned spend from this step on is ${okbWei(planned)} and the account holds ${okbWei(bal)}. Nothing was sent.`); // guard: the balance covers the plan
  try {
    await rpc.call('eth_call', [txFor(draft, snap, false), 'latest']); // guard: the call is checked with eth_call before the wallet
  } catch (e) {
    if (e instanceof RevertError) {
      const r = decodeRevert(e.data);
      // a reason string is shown as the contract gave it (as text), for example "supply cap" when the NAND supply is sold out
      const why = r.name === 'Error' && typeof r.args[0] === 'string' ? r.args[0].slice(0, 120) : r.name === 'unknown' ? r.selector || 'no reason given' : r.name;
      throw new Stop('sim-refused', `The node refused this call (${why}), so nothing was sent.${id === 'desk-mint' ? stepOneRefused() : ''}`);
    }
    throw e;
  }
  const facts = factReads(snap); // guard: the facts of the recovery gate are confirmed on every node
  const { values: cv, line } = await onNodes([...plan.reads, ...facts.reads], { ...plan.expected, ...facts.expected });
  const tx = plan.build(cv); // the target, calldata and value from the confirmed values alone
  setRow(id, 'confirm', `${line}. Confirm ${plan.label} in your wallet.`);
  await walletUnchanged(snap);
  let hash;
  try {
    hash = await snap.provider.request({ method: 'eth_sendTransaction', params: [txFor(tx, snap, true)] });
  } catch (e) {
    if (e && e.code === 4001) throw new Stop('rejected', 'You rejected the transaction in the wallet. Nothing was sent.');
    const data = revertDataOf(e);
    throw new Stop('wallet-error', `The wallet did not send${data ? ` (refusal ${data.slice(0, 10)})` : ''}: ${msgOf(e)}`);
  }
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Stop('wallet-error', `The wallet returned no transaction hash (${String(hash).slice(0, 80)}).`);
  hash = lower(hash);
  S.pending.push({ hash, kind: step.kind });
  // the wallet has sent: a hash this browser cannot store stops the page, so no later click can send the step again
  try { saveHash(hash, cv.accountNonce); } catch (e) { halt('stopped', `Transaction ${hash} was sent, but this browser could not store its hash (${msgOf(e)}). Nothing more is sent from this page. Keep the hash, and paste it after a reload.`); } // guard: a hash that cannot be stored stops the page
  setRow(id, 'pending', `Sent ${hash}. Waiting for X Layer to include it. It is not sent again.`);
  const receipt = await waitForReceipt(hash);
  if (!receipt) throw new Stop('pending', `Transaction ${hash} is not included yet, or the node could not tell. It is not sent again. Press "Read the chain again" in a minute: the step then reads as done from its saved hash, or as pending.`);
  try {
    return await verify(plan, tx, cv, hash, receipt, snap);
  } catch (e) {
    // anything that goes wrong after a send stops the page: nothing more is sent until it is reloaded. The transaction
    // was sent and its hash is saved, so a node rule stop or a failed read here never says that nothing was sent
    const after = `Transaction ${hash} was sent and its hash is saved. Nothing more is sent from this page: reload it and read the chain again. The console then reads the saved transaction and its receipt on every answering node and the step's own state on chain: a transaction that failed on chain proves no step, a file chunk is one part of the file, and a deploy counts once the desk reads back.`;
    const x = e instanceof Stop ? (e.fact ? new Stop(e.state, `${e.fact}. ${after}`) : e) : new Stop('stopped', `The check after the send could not finish (${msgOf(e)}). ${after}`);
    if (!S.stopped) S.stopped = x.message;
    throw x;
  }
}

async function verify(plan, tx, cv, hash, receipt, snap) {
  const bn = hexQty(receipt.blockNumber);
  if (bn < 1n) halt('receipt-odd', 'The receipt names block 0.');
  const reads = [
    ['receipt', freshReceipt(hash)],
    ['before', rBalance(snap.account, q(bn - 1n))],
    ['after', rBalance(snap.account, q(bn))],
    ...(plan.verifyReads ? plan.verifyReads(bn, hash) : []),
  ];
  const { values, line } = await onNodes(reads, null);
  // the receipt the callbacks read (logs, contract address) is the one every answering node reported
  if (receiptKey(receipt) !== values.receipt) halt('receipt-odd', `The receipt the polling node gave for ${hash} is not the receipt every answering node confirmed. The flow stops here and nothing is sent again.`); // guard: polled receipt equals the confirmed one
  const rc = JSON.parse(values.receipt);
  if (rc.transactionHash !== hash || rc.from !== snap.account) halt('receipt-odd', `The receipt is for ${rc.transactionHash} from ${rc.from}, not this transaction.`);
  if (tx.to ? rc.to !== lower(tx.to) : !rc.contractAddress) halt('receipt-odd', `The receipt names ${rc.to || rc.contractAddress}, not the step's contract.`);
  if (rc.blockNumber !== lower(receipt.blockNumber)) halt('receipt-odd', 'The nodes report another block for this receipt.');
  const failed = rc.status !== '0x1';
  let received = 0n;
  if (!failed && plan.received) received = plan.received(receipt, tx, cv);
  let exp;
  try {
    exp = expectedDrop(rc, failed ? 0n : tx.value, received);
  } catch (e) {
    if (e instanceof FeeUnknown) halt('fee-unknown', `${e.message}. The flow stops here and shows the numbers: the balance fell by ${BigInt(values.before) - BigInt(values.after)} wei.`);
    throw e;
  }
  const drop = BigInt(values.before) - BigInt(values.after);
  if (drop !== exp.drop) { // guard: the balance equation
    halt('balance-mismatch', `The balance fell by ${signedOkb(drop)} (${drop} wei) in block ${bn}, but this transaction accounts for ${signedOkb(exp.drop)} (${exp.drop} wei: value ${tx.value}, gas ${exp.gas}, l1 fee ${exp.l1}, received ${received}). The flow stops here and nothing is sent again.`);
  }
  if (failed) halt('failed', `Transaction ${hash} failed on chain in block ${bn}. Its gas was spent and its value came back. The flow stops here; read the chain again before deciding.`);
  S.pending = S.pending.filter((p) => p.hash !== hash);
  const text = plan.after ? await plan.after(receipt, values, tx, cv) : '';
  const cost = `${line}. Paid ${okbWei(tx.value)}, gas ${exp.gas} wei${exp.l1 ? `, l1 fee ${exp.l1} wei` : ''}; the balance fell by exactly that.`;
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
    if (S.unknown.length) {
      const u = S.unknown[0];
      const kept = savedNonces()[u];
      // a lost hash: set aside once its nonce is used (loadSaved); a hash of another build: the session's console file
      throw new Stop('pending-blocks', S.lost.includes(u)
        ? `Saved transaction ${u}${kept === undefined ? ' (no nonce kept with it)' : ` (nonce ${kept})`} is not known to any node that answered. A transaction that is not mined can still be, so nothing is sent while its nonce is unused. If your wallet still shows it, cancel it there, or send 0 OKB from this account to itself at the same nonce${kept === undefined ? '' : ` (${kept})`} (a transfer at the next nonce waits behind the stuck one); once that is mined, read the chain again: the hash is set aside, and the new transaction's hash can be pasted below.`
        : `Saved transaction ${u} is known to the node but is not a step this console build recognises. Open the console file this session started with (its build fingerprint is at the foot of the page) and read the chain again. Nothing is sent until then.`);
    }
    if (S.pending.length) throw new Stop('pending-blocks', `Transaction ${S.pending[0].hash} is still pending. No step is sent while a saved transaction is pending. Wait for it, then read the chain again.`); // guard: a pending saved hash blocks a resend
    const lk = S.gate ? S.gate.lock(id) : 'The account has not been read yet, so every step is locked.';
    if (lk) throw new Stop('locked', lk); // guard: the recovery lock holds every send
    // the snapshot this click works from, taken inside the step lock (S.busy): no read, refresh or paste changes it
    const snap = Object.freeze({
      account: S.account, provider: S.provider, chain: S.chain, ids: S.ids.slice(), tapeIds: S.tapeIds.slice(), desk: S.desk, deskNonce: S.deskNonce, V: S.gate.V,
    });
    const plan = await planFor(id, snap);
    if (plan.done) throw new Stop('already-done', plan.done);
    if (plan.notYet) throw new Stop('not-yet', plan.notYet);
    const res = await sendStep(id, plan, snap);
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

// ------------------------------------------------------------------ recovery: a pasted transaction hash

// A pasted hash is saved when its body and receipt read the same on every node that answers, it was sent from this
// account and is included, and its whole calldata is a step of this console. Its step is then verified like a hash
// this browser saved itself. A token id is never taken as a role: a role comes from the receipts or the desk.
async function onPaste() {
  if (S.busy || !S.account) return;
  const t = $('paste').value.trim();
  S.busy = true;
  render();
  try {
    if (!/^0x[0-9a-fA-F]{64}$/.test(t)) throw new Stop('paste-bad', 'Paste a transaction hash: 0x and 64 hex digits.');
    const h = lower(t);
    const tx = await rpc.call('eth_getTransactionByHash', [h]);
    if (!tx || lower(tx.hash) !== h || lower(tx.from) !== S.account) throw new Stop('paste-bad', `Transaction ${h} is not known to the node as sent from ${S.account}.`);
    if (!tx.blockNumber) throw new Stop('paste-bad', `Transaction ${h} is not included yet. Paste it again once it is.`);
    const r = await rpc.call('eth_getTransactionReceipt', [h]);
    if (!r || !r.blockNumber || lower(r.transactionHash) !== h) throw new Stop('paste-bad', `The receipt of ${h} could not be read. Paste it again in a moment.`);
    await onNodes([[h, savedKeyOn(h)]], { [h]: savedKey(tx, r) }); // guard: a pasted hash is confirmed on every node
    const c = classify(tx);
    if (!c) throw new Stop('paste-bad', `Transaction ${h} is not a step of this console sent from ${S.account}.`);
    saveHash(h, hexQty(tx.nonce).toString());
    await refresh();
    setStatus('paste-ok', `Transaction ${h} (${c.kind}) is saved and read on every node that answered.${S.lock ? ` ${S.lock}` : ''}`);
  } catch (e) {
    setStatus('paste-bad', e instanceof Stop ? e.message : `The pasted value could not be checked: ${msgOf(e)}`);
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
    if (btn) btn.disabled = !(base.state === 'ready' && !S.busy && !S.stopped);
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

// Sessions 2 and 3 open the session 1 console file, because recognition depends on its creation code and
// configuration. A file cannot hold its own sha256 (that is in the build log), so the page shows the sha256 of the two
// blocks it is made of, computed here from its own bytes: the configuration (with the creation code) and the code.
function buildFingerprint() {
  try {
    const conf = sha256Hex(utf8($('fd-config').textContent));
    const el = document.getElementById('fd-code');
    const code = el ? sha256Hex(Uint8Array.from(atob(el.textContent.trim()), (ch) => ch.charCodeAt(0))) : 'none';
    return `Build fingerprint: configuration sha256 ${conf}, code block sha256 ${code}. Sessions 2 and 3 open the file whose fingerprint session 1 recorded.`;
  } catch (e) {
    return `Build fingerprint unknown (${msgOf(e)}).`;
  }
}

window.addEventListener('eip6963:announceProvider', (ev) => addProvider(ev.detail && ev.detail.info, ev.detail && ev.detail.provider));
window.dispatchEvent(new Event('eip6963:requestProvider'));
for (const s of STEPS) {
  const btn = $('go-' + s.id);
  if (btn) btn.addEventListener('click', () => runStep(s.id));
}
$('connect').addEventListener('click', connect);
$('refresh').addEventListener('click', async () => {
  if (S.busy) return; // the refresh takes the step lock, so no step sends from a half-read chain
  S.busy = true;
  S.sticky = {};
  setStatus('reading', 'Reading X Layer.');
  render();
  try {
    const c = await refresh();
    setStatus(S.lock ? 'locked' : 'connected', `Read again. ${c.unknown ? `${c.unknown} value${c.unknown === 1 ? '' : 's'} could not be read.` : 'Every value read.'}${S.lock ? ` ${S.lock}` : ''}`);
  } catch (e) {
    setStatus('failed', `The chain could not be read again: ${msgOf(e)}`);
  } finally {
    S.busy = false;
    render();
  }
});
$('paste-use').addEventListener('click', onPaste);
$('file-pick').addEventListener('change', onFile);
$('file-sha').addEventListener('input', render);
$('months').addEventListener('input', render);
$('foot-addresses').textContent = `Processor ${CFG.processor}. Opener ${CFG.opener}. Hub ${CFG.hub}. Factory ${CFG.factory}. DomainBinding ${CFG.binding}. SiteRegistry ${CFG.registry}. Chain ${CFG.chainId}. Desk creation code keccak256 ${CFG.creationKeccak || 'none in this build'}. ${buildFingerprint()}`;
if (CFG.test) {
  $('test-label').textContent = CFG.test;
  $('test-label').hidden = false;
}
$('w-cap').textContent = okbWei(CAP);
setStatus('loading', 'Reading X Layer.');
S.busy = true; // the start read holds the step lock too
refresh().then((c) => {
  S.busy = false;
  setStatus('ready', `Fees read: two NAND transistors ${okb(c.purchaseCost)}, tape-out ${okb(c.tapeoutFee)}, opening ${okb(c.openFee)}. Connect the owner wallet to start.`);
  render();
  document.body.dataset.ready = '1';
}, (e) => {
  S.busy = false;
  setStatus('failed', `The console could not start: ${msgOf(e)}`);
  render();
  document.body.dataset.ready = '1';
});
