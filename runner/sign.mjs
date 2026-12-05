// Node-side EIP-1193 signer for the session runner. GitHub Actions only, never on a key-bearing machine.
// - The key comes from one environment variable, is removed from the environment at once, and lives in this module's
//   closures. It is never logged, written, or sent to the page; the page gets addresses and transaction hashes.
// - eth_sendTransaction is checked before signing: chain 196 on the node, the step being clicked, one transaction per
//   click, the step's own target, selector and value (runner/rules.mjs), a contract creation at most once per
//   account, no transaction of this account waiting, the chain nonce equal to the ledger count, and the cumulative
//   spend of this run (value + gas limit x gas price, then value + gas used x price + l1 fee once mined) within the cap.
// - Signed as a legacy EIP-155 transaction (type 0: mined on X Layer mainnet, as the fork harness sends its own) at
//   eth_gasPrice plus the base fee, with gas at the node estimate plus 30 %. The signature is recovered before
//   sending and must give this account.
// - Every signed transaction is written to the ledger (hash, raw, target, value, gas, price, nonce, step) before it is
//   broadcast. The raw transaction is public once sent and holds no secret; resending the same raw bytes can only be
//   mined once (same nonce), so a crash between signing and broadcasting is repaired by resending it.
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

// ------------------------------------------------------------------ JSON-RPC

let rid = 1;
export class NodeError extends Error {} // the node answered with a JSON-RPC error: an explicit answer
export async function rpcCall(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }), signal: AbortSignal.timeout(30000) });
  const j = await r.json();
  if (j.error) throw Object.assign(new NodeError(`${method}: ${String(j.error.message).slice(0, 200)}`), { code: j.error.code });
  return j.result;
}

/** The legacy gas price the runner pays: eth_gasPrice plus the latest base fee, so a base fee that rises for a while
 *  cannot strand the transaction (mainnet 2026-12-06: 20000001 + 20000000 wei, about 0.04 gwei). */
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
  const live = (from) => entries.filter((e) => e.from === from && e.status !== 'rejected');
  return {
    entries, save, live,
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

// ------------------------------------------------------------------ the signer

/** An EIP-1193 provider for one account. `rules(step, tx)` returns null or the reason a transaction is refused.
 *  `run` and `phase` label ledger entries; the cap counts the entries of this run. */
export function createSigner({ key, rpcUrl, capWei, ledger, rules, run, phase, readOnly = false, onBroadcast = () => {}, log = console.log }) {
  const address = addressOf(key);
  const cap = BigInt(capWei);
  const st = { step: null, sent: false, refused: null };
  const refuse = (reason) => {
    if (!st.refused) st.refused = reason;
    log(`SIGNER REFUSED (${address}): ${reason}`);
    throw Object.assign(new Error(`The runner refused to sign: ${reason}`), { code: 4100 });
  };
  const call = (m, p) => rpcCall(rpcUrl, m, p);

  async function checkChain() {
    const id = lower(await call('eth_chainId'));
    if (id !== CHAIN_HEX) refuse(`the node answers chain ${id}, not ${CHAIN_HEX}`);
  }

  /** Receipts for every entry of this account without one; with `resend`, an entry the node does not know whose nonce
   *  is still unused is sent again as the same raw bytes. Returns the entries still not mined. */
  async function reconcile({ resend = false } = {}) {
    const open = [];
    for (const e of ledger.live(address).filter((x) => !x.receipt)) {
      const r = await call('eth_getTransactionReceipt', [e.hash]);
      if (r && r.blockNumber) {
        e.receipt = { status: r.status, blockNumber: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice ?? null, l1Fee: r.l1Fee ?? null, contractAddress: r.contractAddress ?? null };
        e.status = 'mined';
        ledger.save();
        continue;
      }
      const known = await call('eth_getTransactionByHash', [e.hash]);
      if (!known && resend) {
        const latest = BigInt(await call('eth_getTransactionCount', [address, 'latest']));
        if (latest === BigInt(e.nonce)) {
          log(`resending the saved raw transaction ${e.hash} (nonce ${e.nonce}, step ${e.step}): the node does not know it and its nonce is unused`);
          try {
            await call('eth_sendRawTransaction', [e.raw]);
          } catch (x) {
            log(`resend of ${e.hash}: ${x.message}`);
          }
        } else log(`saved transaction ${e.hash} (nonce ${e.nonce}) is unknown to the node and the account nonce is ${latest}`);
      }
      open.push(e);
    }
    return open;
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
      why = rules(st.step, { from: address, to, value, data });
    } catch (e) {
      why = `the rule could not be read (${e.message})`;
    }
    if (why) refuse(`step ${st.step}: ${why}`);
    if (to === null && ledger.live(address).some((e) => e.to === null)) refuse('this account has already sent a contract creation');
    await checkChain();
    const open = await reconcile();
    if (open.length) refuse(`saved transaction ${open[0].hash} (step ${open[0].step}) is not mined yet`);
    const count = BigInt(ledger.live(address).length);
    let latest;
    let pending;
    for (let i = 0; ; i++) {
      latest = BigInt(await call('eth_getTransactionCount', [address, 'latest']));
      pending = BigInt(await call('eth_getTransactionCount', [address, 'pending']));
      // a load-balanced node can answer from a block behind the receipt already read: re-read for up to 30 s; a count
      // above the ledger is refused at once
      if (latest <= count && (latest < count || pending !== latest) && i < 10) await new Promise((r) => setTimeout(r, 3000));
      else break;
    }
    if (pending !== latest) refuse(`the node holds a waiting transaction of this account (nonce ${latest}, pending ${pending})`);
    if (latest !== count) refuse(`the account has sent ${latest} transactions and the ledger holds ${count}; a transaction outside this runner is not explained`);
    const gasPrice = await priceRule(call);
    const q = (v) => '0x' + v.toString(16);
    const est = BigInt(await call('eth_estimateGas', [{ from: address, ...(to ? { to } : {}), value: q(value), data }, 'latest']));
    const gas = (est * 13n + 9n) / 10n; // 30 % over the estimate, rounded up
    const reserve = value + gas * gasPrice;
    const spent = ledger.live(address).filter((e) => e.run === run).reduce((a, e) => a + costOf(e), 0n);
    if (spent + reserve > cap) refuse(`this run has spent ${spent} wei and this transaction may cost ${reserve} wei, over the cap of ${cap} wei`);
    const bal = BigInt(await call('eth_getBalance', [address, 'latest']));
    if (bal < reserve) refuse(`the balance ${bal} wei is below ${reserve} wei`);
    const { raw, hash } = signLegacy(key, { nonce: latest, gasPrice, gas, to, value, data, chainId: CHAIN_ID });
    const entry = { run, phase, step: st.step, from: address, to, value: value.toString(), gas: gas.toString(), gasPrice: gasPrice.toString(), nonce: latest.toString(), hash, raw, status: 'signed', at: new Date().toISOString() };
    ledger.add(entry); // written before the broadcast
    st.sent = true;
    log(`signed step ${st.step}: nonce ${latest}, to ${to || 'a new contract'}, value ${value} wei, gas ${gas} at ${gasPrice} wei, hash ${hash}`);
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
