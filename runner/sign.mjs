// Node-side EIP-1193 signer for the session runner. GitHub Actions only, never on a key-bearing machine.
// - The key comes from one environment variable, is removed from the environment at once, and lives in this module's
//   closures. It is never logged, written, or sent to the page; the page gets addresses and transaction hashes.
// - eth_sendTransaction is checked before signing: chain 196 on the node, the step being clicked, one transaction per
//   click, the step's own target, selector and value (runner/rules.mjs), a contract creation at most once per
//   account (a reverted one does not count), no transaction of this account waiting, the chain nonce equal to the
//   ledger's nonce count, and the spend (value + gas limit x gas price, then value + gas used x price + l1 fee once
//   mined) within the cap of this run and within the session budget, summed over every run of the ledger.
// - Spend is counted once per nonce (spendOf): the mined entry of a nonce, or while none of it is mined the largest
//   reserve among its entries, since only one transaction of a nonce can be mined. An entry counts against the cap of
//   the run that signed it and of every run that broadcast it again ('resent').
// - Signed as a legacy EIP-155 transaction (type 0: mined on X Layer mainnet, as the fork harness sends its own) at
//   eth_gasPrice plus the base fee, with gas at the node estimate plus 30 %. The signature is recovered before
//   sending and must give this account.
// - Every signed transaction is written to the ledger (hash, raw, target, value, gas, price, nonce, step) before it is
//   broadcast. The raw transaction is public once sent and holds no secret; resending the same raw bytes can only be
//   mined once (same nonce), so a crash between signing and broadcasting is repaired by resending it. A read-only
//   signer never resends; a sending one checks the chain, its cap and the budget first, and marks the entry as
//   charged to its run before the broadcast.
// - An entry the node answered with an error ('rejected') is looked up again at every reconcile: if the chain knows
//   it, it is live again. While the node does not know it, a sending signer may broadcast its bytes again, and a new
//   transaction of the same nonce and the same step may replace it; the original stays in the ledger (and counted,
//   once per nonce) until an entry of its nonce is mined, so it is recognised if it lands. When the reconcile of a
//   click finds a rejected entry mined (or known again), the click is refused: the page decided without it.
// - A transaction still not mined after the wait (`settle`) may be replaced by a sending signer: same nonce, step,
//   target, value, data and gas limit, at a higher gas price no higher than `maxGasPriceWei`, within cap and budget.
//   node runner/sign.mjs --address      prints the owner and visitor addresses of SIGNER_KEY (nothing else)
import fs from 'node:fs';
import { secp256k1 } from '../web/node_modules/@noble/curves/secp256k1.js';
import { x25519 } from '../web/node_modules/@noble/curves/ed25519.js';
import { keccak_256 } from '../web/node_modules/@noble/hashes/sha3.js';
import { sha256 } from '../web/node_modules/@noble/hashes/sha2.js';
import { hkdf } from '../web/node_modules/@noble/hashes/hkdf.js';
import { checksum, createAddress, hexOf, bytesOf, utf8 } from '../web/src/console-abi.js';

export const CHAIN_ID = 196;
export const CHAIN_HEX = '0xc4';
const N = secp256k1.Point.Fn.ORDER;
const lower = (s) => String(s).toLowerCase();
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const toBig = (b) => (b.length ? BigInt('0x' + hexOf(b)) : 0n);
const u256 = (v) => bytesOf('0x' + BigInt(v).toString(16).padStart(64, '0'));
const validKey = (b) => b.length === 32 && toBig(b) > 0n && toBig(b) < N;

// ------------------------------------------------------------------ keys

/** The key from one env variable: exactly one 32-byte hex token (0x optional). The variable is deleted first, so no
 *  child process (Chrome, the page build) inherits it. Errors never repeat the value. */
export function readKey(name) {
  const raw = process.env[name];
  delete process.env[name];
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${name} is not set`);
  const m = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(raw.trim());
  if (!m) throw new Error(`${name} is not one 32-byte hex key`);
  const key = bytesOf('0x' + m[1].toLowerCase());
  if (!validKey(key)) throw new Error(`${name} is not a valid secp256k1 key`);
  return key;
}

export const addressOf = (key) => '0x' + hexOf(keccak_256(secp256k1.getPublicKey(key, false).subarray(1)).subarray(12));

/** The visitor account of the session: a second key derived from the owner key, the same in every run, so the owner
 *  stores one secret. keccak256(label || owner key), hashed again until it is a valid key. */
export function visitorKey(key) {
  let k = keccak_256(cat(utf8('front-desk/runner/visitor/v1'), key));
  while (!validKey(k)) k = keccak_256(k);
  return k;
}

/** TAP-10 key text (section 4.2 step 1, as the pinned TapeKit reference writes it), signed as personal_sign. */
export function tap10Text({ tokenId, cpuIndex, container, holder, hub, chainId = CHAIN_ID, keyIndex = 0 }) {
  return [
    'www.tapesend.com wants you to sign in with your Ethereum account:',
    checksum(holder),
    '',
    `Create the TapeSend encryption key for #${BigInt(tokenId)}@${BigInt(cpuIndex)}. Anyone who obtains this signature can read your messages. Only sign this on www.tapesend.com or in the official TapeSend app.`,
    '',
    'URI: https://www.tapesend.com',
    'Version: 1',
    `Chain ID: ${BigInt(chainId)}`,
    `Nonce: tapesendkey${keyIndex}`,
    'Issued At: 2026-09-17T00:00:00Z',
    'Resources:',
    `- tapesend:container:${checksum(container)}`,
    `- tapesend:hub:${checksum(hub)}`,
    `- tapesend:key-index:${keyIndex}`,
  ].join('\n');
}
const personalHash = (text) => {
  const body = utf8(text);
  return keccak_256(cat(utf8(`\x19Ethereum Signed Message:\n${body.length}`), body));
};

/** The site's TapeSend key pair the way a TAP-10 client derives it from the holder's wallet signature (RFC 6979, low
 *  s), so the holder's own wallet gives the same key in any TAP-10 client. Returns the signature (r || s || v) too,
 *  for the rehearsal cross-check and the leak scan; nothing here is printed. */
export function tap10KeyPair(key, p) {
  const chainId = p.chainId ?? CHAIN_ID;
  const sig = secp256k1.sign(personalHash(tap10Text({ ...p, chainId })), key, { prehash: false, format: 'recovered' });
  const rs = sig.subarray(1);
  const endpoint = cat(new Uint8Array(4), u256(chainId).subarray(24), bytesOf(lower(p.container)));
  const info = cat(endpoint, u256(p.keyIndex ?? 0), bytesOf(lower(p.hub)));
  const secretKey = hkdf(sha256, rs, utf8('TAP-10/key/v2'), info, 32);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey), signature: cat(rs, Uint8Array.of(27 + sig[0])) };
}

// ------------------------------------------------------------------ legacy transaction

const intBytes = (v) => {
  let h = BigInt(v).toString(16);
  if (h === '0') return new Uint8Array(0);
  if (h.length % 2) h = '0' + h;
  return bytesOf('0x' + h);
};
const lenPrefix = (n, off) => {
  if (n < 56) return Uint8Array.of(off + n);
  const b = intBytes(n);
  return cat(Uint8Array.of(off + 55 + b.length), b);
};
export function rlp(x) {
  if (x instanceof Uint8Array) return x.length === 1 && x[0] < 0x80 ? x : cat(lenPrefix(x.length, 0x80), x);
  const body = cat(...x.map(rlp));
  return cat(lenPrefix(body.length, 0xc0), body);
}

/** EIP-155 legacy transaction, signed and checked by recovering the signer. Returns { raw, hash } as 0x hex. */
export function signLegacy(key, t) {
  const fields = [intBytes(t.nonce), intBytes(t.gasPrice), intBytes(t.gas), t.to ? bytesOf(lower(t.to)) : new Uint8Array(0), intBytes(t.value), bytesOf(t.data)];
  const h = keccak_256(rlp([...fields, intBytes(t.chainId), new Uint8Array(0), new Uint8Array(0)]));
  const sig = secp256k1.sign(h, key, { prehash: false, format: 'recovered' });
  const pub = secp256k1.Point.fromBytes(secp256k1.recoverPublicKey(sig, h, { prehash: false })).toBytes(false);
  if ('0x' + hexOf(keccak_256(pub.subarray(1)).subarray(12)) !== addressOf(key)) throw new Error('the signature does not recover to this account');
  const v = BigInt(t.chainId) * 2n + 35n + BigInt(sig[0]);
  const raw = rlp([...fields, intBytes(v), intBytes(toBig(sig.subarray(1, 33))), intBytes(toBig(sig.subarray(33, 65)))]);
  return { raw: '0x' + hexOf(raw), hash: '0x' + hexOf(keccak_256(raw)) };
}

/** RLP decoding of one item: a byte string as Uint8Array, a list as an array. Throws on trailing or short input. */
export function rlpDecode(b) {
  const len = (i, n) => {
    if (i + n > b.length) throw new Error('short RLP');
    return Number(toBig(b.subarray(i, i + n)));
  };
  const item = (i) => {
    if (i >= b.length) throw new Error('short RLP');
    const p = b[i];
    if (p < 0x80) return [b.subarray(i, i + 1), i + 1];
    let s;
    let n;
    if (p < 0xb8) [s, n] = [i + 1, p - 0x80];
    else if (p < 0xc0) [s, n] = [i + 1 + (p - 0xb7), len(i + 1, p - 0xb7)];
    else if (p < 0xf8) [s, n] = [i + 1, p - 0xc0];
    else [s, n] = [i + 1 + (p - 0xf7), len(i + 1, p - 0xf7)];
    if (s + n > b.length) throw new Error('short RLP');
    if (p < 0xc0) return [b.subarray(s, s + n), s + n];
    const out = [];
    let j = s;
    while (j < s + n) {
      const [x, k] = item(j);
      out.push(x);
      j = k;
    }
    if (j !== s + n) throw new Error('bad RLP list length');
    return [out, s + n];
  };
  const [x, end] = item(0);
  if (end !== b.length) throw new Error('trailing bytes after RLP');
  return x;
}

/** The fields of a signed legacy EIP-155 transaction (0x hex): nonce, gasPrice, gas, value and chainId as bigint, to
 *  (lower case or null) and data (0x hex). */
export function decodeLegacy(raw) {
  const f = rlpDecode(bytesOf(lower(raw)));
  if (!Array.isArray(f) || f.length !== 9 || f.some((x) => !(x instanceof Uint8Array))) throw new Error('not a legacy transaction');
  const v = toBig(f[6]);
  if (v < 35n) throw new Error('not an EIP-155 signature');
  return { nonce: toBig(f[0]), gasPrice: toBig(f[1]), gas: toBig(f[2]), to: f[3].length ? '0x' + hexOf(f[3]) : null, value: toBig(f[4]), data: '0x' + hexOf(f[5]), chainId: (v - 35n) / 2n };
}

// ------------------------------------------------------------------ JSON-RPC

let rid = 1;
export class NodeError extends Error {} // the node answered with a JSON-RPC error: an explicit answer
export async function rpcCall(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }), signal: AbortSignal.timeout(30000) });
  const j = await r.json();
  if (j.error) throw Object.assign(new NodeError(`${method}: ${String(j.error.message).slice(0, 200)}`), { code: j.error.code });
  return j.result;
}

/** The legacy gas price the runner pays: eth_gasPrice plus the latest base fee (mainnet 2026-12-06: 20000001 +
 *  20000000 wei, about 0.04 gwei). This is headroom, not a guarantee: a base fee that rises above the price leaves the
 *  transaction waiting. A waiting transaction is replaced only by `settle` in a sending phase, after the wait, at a
 *  higher price up to the ceiling `maxGasPriceWei`; above the ceiling the run stops and says so. */
export async function priceRule(call) {
  const gp = BigInt(await call('eth_gasPrice'));
  const blk = await call('eth_getBlockByNumber', ['latest', false]);
  return gp + BigInt(blk.baseFeePerGas ?? '0x0');
}

// ------------------------------------------------------------------ ledger

/** Every signed transaction of the session, both accounts, across runs: one JSON file rewritten atomically (write,
 *  fsync, rename) after each change. No secret is in it. */
export function openLedger(file) {
  const entries = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const save = () => {
    const tmp = file + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, JSON.stringify(entries, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, file);
  };
  const live = (from) => entries.filter((e) => e.from === from && e.status !== 'rejected' && e.status !== 'replaced');
  // entries whose cost may still be real: live ones and rejected ones no mined entry of the same nonce replaced
  const charged = (from) => entries.filter((e) => e.from === from && e.status !== 'replaced');
  return {
    entries, save, live, charged,
    // the account nonce the ledger explains: one per distinct nonce of its live entries
    nonceCount: (from) => new Set(live(from).map((e) => String(e.nonce))).size,
    add(e) {
      entries.push(e);
      save();
    },
    // the desk: the creation this account sent whose receipt names createAddress(account, nonce)
    deskOf(from) {
      const d = live(from).find((e) => e.to === null && e.receipt && e.receipt.status === '0x1');
      if (!d) return null;
      const a = createAddress(from, BigInt(d.nonce));
      if (lower(d.receipt.contractAddress || '') !== a) throw new Error(`the deploy ${d.hash} names ${d.receipt.contractAddress}, not ${a}`);
      return a;
    },
  };
}
// the cost of an entry: mined = value + gasUsed x effectiveGasPrice + l1Fee (a failed one keeps its value), else the reserve
export function costOf(e) {
  if (!e.receipt) return BigInt(e.value) + BigInt(e.gas) * BigInt(e.gasPrice);
  const r = e.receipt;
  return (r.status === '0x1' ? BigInt(e.value) : 0n) + BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? e.gasPrice) + BigInt(r.l1Fee ?? '0x0');
}
/** What ledger entries may cost together, counted once per nonce of each account: the mined entries of a nonce (one,
 *  unless the ledger is wrong, and then all are counted), or while none of it is mined the largest reserve among its
 *  entries, since only one transaction of a nonce can be mined. Entries with the same hash count once. An entry
 *  without a hash (a transaction about to be signed) is its own. Rounded up: reserves, never estimates. */
export function spendOf(list) {
  const groups = new Map();
  for (const e of list) {
    const k = `${lower(e.from || '')}:${String(e.nonce)}`;
    if (!groups.has(k)) groups.set(k, new Map());
    groups.get(k).set(e.hash ? lower(e.hash) : Symbol('new'), e);
  }
  let total = 0n;
  for (const g of groups.values()) {
    const es = [...g.values()];
    const mined = es.filter((e) => e.receipt);
    total += mined.length ? mined.reduce((a, e) => a + costOf(e), 0n) : es.reduce((a, e) => (costOf(e) > a ? costOf(e) : a), 0n);
  }
  return total;
}

// ------------------------------------------------------------------ the signer

/** An EIP-1193 provider for one account. `rules(step, tx)` returns (or resolves to) null or the reason a transaction
 *  is refused. `run` and `phase` label ledger entries; `capWei` bounds the entries this run signed or broadcast again,
 *  `budgetWei` every entry of the ledger for this account, both counted once per nonce (spendOf). `maxGasPriceWei` is
 *  the ceiling of a replacement's gas price (0: no replacement); `bumpAfterMs` how long a transaction must have waited
 *  in this run before it may be replaced; `gasPercent` the gas limit as a percentage of the node estimate. */
export function createSigner({ key, rpcUrl, capWei, budgetWei, ledger, rules, run, phase, readOnly = false, maxGasPriceWei = 0n, bumpAfterMs = 120000, gasPercent = 130n, onSigned = () => {}, onBroadcast = () => {}, log = console.log }) {
  const address = addressOf(key);
  const cap = BigInt(capWei);
  const budget = BigInt(budgetWei);
  const ceiling = BigInt(maxGasPriceWei);
  const st = { step: null, sent: false, refused: null, held: null, openSince: {} };
  const refuse = (reason) => {
    if (!st.refused) st.refused = reason;
    log(`SIGNER REFUSED (${address}): ${reason}`);
    throw Object.assign(new Error(`The runner refused to sign: ${reason}`), { code: 4100 });
  };
  const call = (m, p) => rpcCall(rpcUrl, m, p);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function checkChain() {
    const id = lower(await call('eth_chainId'));
    if (id !== CHAIN_HEX) refuse(`the node answers chain ${id}, not ${CHAIN_HEX}`);
  }

  // the entries this run answers for: the ones it signed and the ones it broadcast again
  const ofRun = (e) => e.run === run || (Array.isArray(e.resent) && e.resent.includes(run));
  const runList = () => ledger.charged(address).filter(ofRun);
  const allList = () => ledger.charged(address);
  const chargeToRun = (e) => {
    if (ofRun(e)) return;
    e.resent = [...(Array.isArray(e.resent) ? e.resent : []), run];
    ledger.save();
  };
  // an entry is superseded when a higher-priced entry of its nonce, neither mined nor rejected, exists: it is not sent again
  const superseded = (e) => ledger.charged(address).some((x) => x !== e && String(x.nonce) === String(e.nonce) && !x.receipt && x.status !== 'rejected' && BigInt(x.gasPrice) > BigInt(e.gasPrice));
  const byPrice = (a, b) => (BigInt(b.gasPrice) > BigInt(a.gasPrice) ? 1 : BigInt(b.gasPrice) < BigInt(a.gasPrice) ? -1 : 0);

  /** One saved entry the node does not know, broadcast again as the same raw bytes when its nonce is still unused, by
   *  a signer that may send, after the chain, cap and budget checks (the entry counted against this run's cap, and
   *  marked so before the broadcast). A rejected entry that goes out again is waiting again. Sets `state.held` when a
   *  waiting (not rejected) entry cannot be sent again. */
  async function resendOne(e) {
    if (superseded(e)) return log(`saved transaction ${e.hash} (nonce ${e.nonce}) is unknown to the node and a higher-priced entry of its nonce is waiting; it is not sent again`);
    if (!e.raw) return log(`saved transaction ${e.hash} (nonce ${e.nonce}) has no raw bytes; it is not sent again`);
    const latest = BigInt(await call('eth_getTransactionCount', [address, 'latest']));
    if (latest !== BigInt(e.nonce)) return log(`saved transaction ${e.hash} (nonce ${e.nonce}) is unknown to the node and the account nonce is ${latest}`);
    const rejected = e.status === 'rejected';
    const what = `saved transaction ${e.hash} (step ${e.step}, phase ${e.phase}, nonce ${e.nonce})`;
    if (readOnly) {
      if (rejected) return log(`${what} was rejected when it was sent and is not on the chain; this phase sends nothing, so it is not sent again here`);
      st.held = `${what} is not on the chain; this phase sends nothing, so it is not sent again here: run phase ${e.phase} on this state`;
      return log(st.held);
    }
    const id = lower(await call('eth_chainId'));
    const c = costOf(e);
    if (id !== CHAIN_HEX) st.held = `the node answers chain ${id}, not ${CHAIN_HEX}; ${e.hash} is not sent again`;
    else if (spendOf([...runList(), e]) > cap) st.held = `this run has spent ${spendOf(runList().filter((x) => x !== e))} wei and ${e.hash} may cost ${c} wei, over the cap of ${cap} wei; it is not sent again`;
    else if (spendOf(allList()) > budget) st.held = `the session has spent ${spendOf(allList().filter((x) => x !== e))} wei and ${e.hash} may cost ${c} wei, over the session budget of ${budget} wei; it is not sent again`;
    if (st.held) return log(`RESEND HELD: ${st.held}`);
    chargeToRun(e); // counted against this run's cap before the bytes go out
    log(`resending the saved raw transaction ${e.hash} (nonce ${e.nonce}, step ${e.step}${rejected ? ', rejected when it was sent' : ''}): the node does not know it and its nonce is unused`);
    try {
      await call('eth_sendRawTransaction', [e.raw]);
      if (rejected) e.status = 'sent';
    } catch (x) {
      log(`resend of ${e.hash}: ${x.message}`);
      if (rejected && x instanceof NodeError && !/already known/i.test(x.message)) e.error = x.message;
      else if (rejected) e.status = 'sent'; // known to the node, or no clear answer: never "not sent"
    }
    ledger.save();
  }

  /** Receipts for every entry of this account without one, rejected ones included (a node error is not proof that
   *  nothing was sent). With `resend`, an entry the node does not know whose nonce is still unused is sent again as
   *  the same raw bytes (resendOne); otherwise `state.held` says why it was not. Returns the entries still not mined
   *  (a rejected entry the chain does not know is not one). */
  async function reconcile({ resend = false } = {}) {
    const open = [];
    st.held = null;
    for (const e of ledger.charged(address).filter((x) => !x.receipt)) {
      const r = await call('eth_getTransactionReceipt', [e.hash]);
      if (r && r.blockNumber) {
        if (e.status === 'rejected') log(`the node rejected ${e.hash} (step ${e.step}) when it was sent, yet it is mined in block ${BigInt(r.blockNumber)}`);
        e.receipt = { status: r.status, blockNumber: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice ?? null, l1Fee: r.l1Fee ?? null, contractAddress: r.contractAddress ?? null };
        e.status = 'mined';
        ledger.save();
        continue;
      }
      const known = await call('eth_getTransactionByHash', [e.hash]);
      if (e.status === 'rejected' && known) {
        log(`the node rejected ${e.hash} (step ${e.step}) when it was sent, yet it knows it now: it is waiting again`);
        e.status = 'sent';
        ledger.save();
      }
      if (!known && resend) await resendOne(e);
      if (e.status === 'rejected') continue; // still unknown: not open; its reserve counts (once per nonce) until an entry of its nonce is mined
      if (st.openSince[e.hash] === undefined) st.openSince[e.hash] = Date.now();
      open.push(e);
    }
    // a nonce is used once: when one entry of it is mined, the others of that nonce are dead
    for (const m of ledger.charged(address).filter((x) => x.receipt)) {
      for (const o of ledger.charged(address).filter((x) => x !== m && !x.receipt && String(x.nonce) === String(m.nonce))) {
        log(`entry ${o.hash} (step ${o.step}) shares nonce ${o.nonce} with the mined ${m.hash}; it is replaced`);
        o.status = 'replaced';
        ledger.save();
      }
    }
    return open.filter((e) => e.status !== 'replaced');
  }

  /** The lowest-nonce transaction of `open` replaced by the same transaction (nonce, step, target, value, data and gas
   *  limit, taken from its own signed bytes) at a higher gas price: the price rule now, and at least 25 % above every
   *  price signed for that nonce, never above the ceiling. Only a sending signer, only after the entry has waited
   *  `bumpAfterMs` in this run, only while its nonce is unused, within this run's cap, the budget and the balance (the
   *  nonce counted once). The replaced entry stays in the ledger: whichever of the nonce is mined is recognised.
   *  Returns null when a replacement was signed (and broadcast), else the reason it was not. */
  async function bump(open) {
    if (!open.length) return null;
    const n = open.map((e) => BigInt(e.nonce)).reduce((a, b) => (b < a ? b : a));
    const top = open.filter((x) => BigInt(x.nonce) === n && x.raw).sort(byPrice)[0];
    if (!top) return `the waiting transaction of nonce ${n} has no saved raw bytes; it is not replaced`;
    const what = `saved transaction ${top.hash} (step ${top.step}, phase ${top.phase}, nonce ${n}, ${top.gasPrice} wei a gas unit)`;
    if (readOnly) return `${what} is not mined; this phase sends nothing, so it is not replaced here: run phase ${top.phase} on this state`;
    if (ceiling <= 0n) return `${what} is not mined and no gas price ceiling is set; it is not replaced`;
    const since = st.openSince[top.hash];
    const waited = since === undefined ? 0 : Date.now() - since;
    if (waited < bumpAfterMs) return `${what} has waited ${Math.floor(waited / 1000)} s in this run; a replacement is allowed only after ${Math.ceil(bumpAfterMs / 1000)} s`;
    let f;
    try {
      f = decodeLegacy(top.raw);
    } catch (x) {
      return `${what}: its raw bytes do not decode (${x.message}); it is not replaced`;
    }
    // the decoded fields are the saved ones: signed again at the saved price they give the saved hash
    const again = signLegacy(key, { nonce: f.nonce, gasPrice: f.gasPrice, gas: f.gas, to: f.to, value: f.value, data: f.data, chainId: CHAIN_ID });
    if (f.chainId !== BigInt(CHAIN_ID) || again.hash !== lower(top.hash) || f.nonce !== n || f.gas !== BigInt(top.gas) || f.gasPrice !== BigInt(top.gasPrice) || f.value !== BigInt(top.value) || f.to !== (top.to ? lower(top.to) : null)) return `${what}: its raw bytes do not match its ledger entry; it is not replaced`;
    let why;
    try {
      why = await rules(top.step, { from: address, to: f.to, value: f.value, data: lower(f.data) });
    } catch (x) {
      why = `the rule could not be read (${x.message})`;
    }
    if (why) return `${what}: step ${top.step} is refused now (${why}); it is not replaced`;
    const id = lower(await call('eth_chainId'));
    if (id !== CHAIN_HEX) return `the node answers chain ${id}, not ${CHAIN_HEX}; ${top.hash} is not replaced`;
    const latest = BigInt(await call('eth_getTransactionCount', [address, 'latest']));
    if (latest !== n) return `${what} is not mined and the account nonce is ${latest}; it is not replaced`;
    const high = ledger.charged(address).filter((x) => BigInt(x.nonce) === n).reduce((a, x) => (BigInt(x.gasPrice) > a ? BigInt(x.gasPrice) : a), 0n);
    const now = await priceRule(call);
    const least = high + (high + 3n) / 4n; // 25 % above the highest price signed for this nonce, rounded up
    const gasPrice = now > least ? now : least;
    if (gasPrice > ceiling) return `${what} is not mined; a replacement needs ${gasPrice} wei a gas unit (the price rule gives ${now} wei; 25 % over ${high} wei is ${least} wei), above the ceiling of ${ceiling} wei; it is not replaced`;
    const gas = f.gas;
    const reserve = f.value + gas * gasPrice;
    const cand = { from: address, nonce: n.toString(), value: f.value.toString(), gas: gas.toString(), gasPrice: gasPrice.toString() };
    if (spendOf([...runList(), cand]) > cap) return `${what}: this run has spent ${spendOf(runList())} wei and the replacement may cost ${reserve} wei, over the cap of ${cap} wei; it is not replaced`;
    if (spendOf([...allList(), cand]) > budget) return `${what}: the session has spent ${spendOf(allList())} wei and the replacement may cost ${reserve} wei, over the session budget of ${budget} wei; it is not replaced`;
    const bal = BigInt(await call('eth_getBalance', [address, 'latest']));
    if (bal < reserve) return `${what}: the balance ${bal} wei is below the replacement's ${reserve} wei; it is not replaced`;
    const { raw, hash } = signLegacy(key, { nonce: n, gasPrice, gas, to: f.to, value: f.value, data: f.data, chainId: CHAIN_ID });
    const entry = { run, phase, step: top.step, from: address, to: f.to, value: f.value.toString(), gas: gas.toString(), gasPrice: gasPrice.toString(), nonce: n.toString(), hash, raw, status: 'signed', replaces: top.hash, at: new Date().toISOString() };
    ledger.add(entry); // written before the broadcast
    log(`replacing ${top.hash} (step ${top.step}, nonce ${n}) after ${Math.floor(waited / 1000)} s: the same transaction at ${gasPrice} wei a gas unit instead of ${high} wei, hash ${hash}`);
    try {
      await call('eth_sendRawTransaction', [raw]);
      entry.status = 'sent';
    } catch (x) {
      if (x instanceof NodeError && !/already known/i.test(x.message)) {
        entry.status = 'rejected';
        entry.error = x.message;
        log(`the node rejected the replacement ${hash}: ${x.message}`);
      } else {
        entry.status = 'sent';
        log(`broadcast of the replacement ${hash} has no clear answer (${x.message}); treated as sent`);
      }
    }
    ledger.save();
    return null;
  }

  /** Every saved transaction of this account mined before anything else: reconcile with resend every `everyMs` for
   *  `waits` rounds; when one is still waiting after them, a sending signer replaces it at a higher price (bump) and
   *  waits again, at most `bumps` times. Returns { open, held }: open is empty when all are mined; held is why a
   *  transaction was not sent again or not replaced. */
  async function settle({ waits = 60, everyMs = 3000, bumps = 3 } = {}) {
    let open = [];
    for (let b = 0; ; b++) {
      for (let i = 0; ; i++) {
        open = await reconcile({ resend: true });
        if (!open.length || st.held) return { open, held: st.held };
        if (i >= waits) break;
        await sleep(everyMs);
      }
      if (b >= bumps) return { open, held: null };
      const why = await bump(open);
      if (why) {
        st.held = why;
        log(`REPLACEMENT HELD: ${why}`);
        return { open, held: why };
      }
    }
  }

  async function send(tx) {
    if (readOnly) refuse('this phase sends nothing');
    if (!st.step) refuse('no step is being clicked');
    if (st.sent) refuse(`step ${st.step} already sent a transaction in this click`);
    if (!tx || typeof tx !== 'object') refuse('no transaction');
    if (lower(tx.from || address) !== address) refuse(`the transaction is from ${tx.from}, not ${address}`);
    if (tx.chainId !== undefined && lower(tx.chainId) !== CHAIN_HEX) refuse(`the transaction names chain ${tx.chainId}`);
    const to = tx.to ? lower(tx.to) : null;
    if (to !== null && !/^0x[0-9a-f]{40}$/.test(to)) refuse('the target is not an address');
    const value = BigInt(tx.value ?? '0x0');
    const data = lower(tx.data ?? tx.input ?? '0x');
    if (!/^0x([0-9a-f]{2})*$/.test(data)) refuse('the calldata is not hex');
    let why;
    try {
      why = await rules(st.step, { from: address, to, value, data });
    } catch (e) {
      why = `the rule could not be read (${e.message})`;
    }
    if (why) refuse(`step ${st.step}: ${why}`);
    await checkChain();
    // a rejected entry is not waited for, so it can be mined after the page decided to click (a rebroadcast the node
    // took but answered with an error). This reconcile would then count its nonce and sign at the next one: a second
    // transaction of a step that is already on the chain. Only a rejected entry coming back raises the nonce count
    // (a sent entry that is mined keeps it), so a higher count after it refuses; the next run records it and the
    // console is given its hash before any row
    const rejectedBefore = ledger.charged(address).filter((x) => !x.receipt && x.status === 'rejected');
    const countBefore = ledger.nonceCount(address);
    const open = await reconcile();
    if (ledger.nonceCount(address) !== countBefore) {
      const back = rejectedBefore.find((x) => x.status !== 'rejected') || {};
      refuse(`the rejected ${back.hash} (step ${back.step}, nonce ${back.nonce}) ${back.receipt ? 'was mined' : 'reached the node'} since the page was read; it is not signed again at the next nonce: run the phase again`);
    }
    if (open.length) refuse(`saved transaction ${open[0].hash} (step ${open[0].step}) is not mined yet`);
    // one desk: a creation that is waiting or mined with status 1 blocks another; a reverted one does not, nor a
    // rejected one the node does not know, which only a creation of the same nonce and step may replace (below)
    if (to === null && ledger.charged(address).some((e) => e.to === null && e.status !== 'rejected' && (!e.receipt || e.receipt.status === '0x1'))) refuse('this account has already sent a contract creation');
    const count = BigInt(ledger.nonceCount(address));
    let latest;
    let pending;
    for (let i = 0; ; i++) {
      latest = BigInt(await call('eth_getTransactionCount', [address, 'latest']));
      pending = BigInt(await call('eth_getTransactionCount', [address, 'pending']));
      // a load-balanced node can answer from a block behind the receipt already read: re-read for up to 30 s; a count
      // above the ledger is refused at once
      if (latest <= count && (latest < count || pending !== latest) && i < 10) await sleep(3000);
      else break;
    }
    if (pending !== latest) refuse(`the node holds a waiting transaction of this account (nonce ${latest}, pending ${pending})`);
    if (latest !== count) refuse(`the account has sent ${latest} transactions and the ledger holds ${count}; a transaction outside this runner is not explained`);
    // a rejected transaction the node does not know still holds its nonce: only a transaction of the same step may take
    // that nonce, and it replaces it (only one of them can be mined; the rejected one stays tracked)
    for (const e of ledger.charged(address).filter((x) => !x.receipt && x.status === 'rejected')) {
      if (BigInt(e.nonce) !== latest) refuse(`the rejected ${e.hash} (step ${e.step}) holds nonce ${e.nonce} and the account nonce is ${latest}`);
      if (e.step !== st.step) refuse(`the rejected ${e.hash} of step ${e.step} holds nonce ${e.nonce}; only step ${e.step} may take that nonce, not ${st.step}`);
    }
    const gasPrice = await priceRule(call);
    const q = (v) => '0x' + v.toString(16);
    const est = BigInt(await call('eth_estimateGas', [{ from: address, ...(to ? { to } : {}), value: q(value), data }, 'latest']));
    const gas = (est * BigInt(gasPercent) + 99n) / 100n; // gasPercent % of the estimate (130: 30 % over it), rounded up
    const reserve = value + gas * gasPrice;
    const cand = { from: address, nonce: latest.toString(), value: value.toString(), gas: gas.toString(), gasPrice: gasPrice.toString() };
    const spent = spendOf(runList());
    if (spendOf([...runList(), cand]) > cap) refuse(`this run has spent ${spent} wei and this transaction may cost ${reserve} wei, over the cap of ${cap} wei`);
    const all = spendOf(allList());
    if (spendOf([...allList(), cand]) > budget) refuse(`the session has spent ${all} wei over all runs and this transaction may cost ${reserve} wei, over the session budget of ${budget} wei`);
    const bal = BigInt(await call('eth_getBalance', [address, 'latest']));
    if (bal < reserve) refuse(`the balance ${bal} wei is below ${reserve} wei`);
    const { raw, hash } = signLegacy(key, { nonce: latest, gasPrice, gas, to, value, data, chainId: CHAIN_ID });
    let entry = ledger.entries.find((x) => x.from === address && lower(x.hash) === hash);
    if (entry) {
      // the same bytes as a saved entry (a rejected one, signed again at the same price): no second entry, it goes out again
      log(`step ${st.step} signs the same bytes as the saved ${hash} (${entry.status}); it is broadcast again`);
      chargeToRun(entry);
      entry.status = 'signed';
      ledger.save();
    } else {
      entry = { run, phase, step: st.step, from: address, to, value: value.toString(), gas: gas.toString(), gasPrice: gasPrice.toString(), nonce: latest.toString(), hash, raw, status: 'signed', at: new Date().toISOString() };
      ledger.add(entry); // written before the broadcast
    }
    st.sent = true;
    log(`signed step ${st.step}: nonce ${latest}, to ${to || 'a new contract'}, value ${value} wei, gas ${gas} at ${gasPrice} wei, hash ${hash}`);
    onSigned(entry);
    try {
      const got = lower(await call('eth_sendRawTransaction', [raw]));
      if (got !== hash) log(`the node answered ${got} for ${hash}`);
      entry.status = 'sent';
    } catch (e) {
      if (e instanceof NodeError && !/already known/i.test(e.message)) {
        entry.status = 'rejected';
        entry.error = e.message;
        ledger.save();
        refuse(`the node rejected ${hash}: ${e.message}`);
      }
      // no answer or a timeout: unknown, never "not sent"; the hash is returned and the receipt decides
      log(`broadcast of ${hash} has no clear answer (${e.message}); treated as sent`);
      entry.status = 'sent';
    }
    ledger.save();
    onBroadcast(entry);
    return hash;
  }

  return {
    address,
    state: st,
    reconcile,
    settle,
    bump,
    beginClick(step) {
      st.step = step;
      st.sent = false;
    },
    endClick() {
      st.step = null;
    },
    async request({ method, params = [] }) {
      switch (method) {
        case 'eth_chainId':
          return CHAIN_HEX;
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return [address];
        case 'wallet_switchEthereumChain':
        case 'wallet_addEthereumChain':
          if (lower(params[0] && params[0].chainId) === CHAIN_HEX) return null;
          throw Object.assign(new Error('this signer serves X Layer (chain 196) alone'), { code: 4902 });
        case 'eth_sendTransaction':
          return send(params[0]);
        default:
          throw Object.assign(new Error(`${method} is not served by the runner signer`), { code: 4200 });
      }
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('sign.mjs') && process.argv[2] === '--address') {
  const k = readKey('SIGNER_KEY');
  console.log(`owner ${checksum(addressOf(k))}`);
  console.log(`visitor ${checksum(addressOf(visitorKey(k)))}`);
}
