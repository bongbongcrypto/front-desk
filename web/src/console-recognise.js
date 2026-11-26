// Recognition of the owner console's own transactions (brief section 3, round 3 rules). No DOM and no network, so the
// unit tests run every rule here with fixtures. A saved or pasted transaction is matched by the facts fixed for the
// session: the account, the processor and the other configured contracts, the desk and site circuit ids, the visitor,
// the floor and the consent payload, with the target and the selector. Paid values are not compared (the contract
// enforced them when the transaction ran), file chunks match by selector, and nothing is rebuilt from today's fees or
// page reads: that would refuse the console's own transactions and lock with no way back.
import { ZERO32 } from './abi.js';
import { SEL, callData, deskArgs, consentPayload, siteName, utf8, bytesOf, createAddress, NETLIST, XLAYER_CHAIN_BIT } from './console-abi.js';

const lower = (s) => String(s).toLowerCase();

/** What one transaction of this account did, from a body every answering node confirmed: { kind, to, ... } or null
 *  when it is not a step of this console. `f` holds the session facts: account, processor, opener, hub, binding,
 *  registry, transistors, nandId, creationCode, consent, floorWei, cpuIndex, desk, codeRule.
 *  - deploy: this build's creation code and the ten constructor words, the owner being the account; the desk circuit
 *    id is kept (word 3);
 *  - cancel: a self-transfer of 0 with empty calldata (a cancel in the wallet), a no-op;
 *  - fund: a plain transfer above 0 to another account; it is the funding when its recipient is the visitor
 *    (`fundedTo`), and its value is not compared;
 *  - mint: mint(NAND, n) on the transistor contract with n of 1 or 2, any value; the units n are kept (round 6: step 1
 *    buys both NAND transistors in one call, and a session that bought them one at a time is recognised, so it is
 *    told so and never sent again);
 *  - tape-out, open: the target and the whole calldata, any value;
 *  - bind: the binding, the selector and the name of a site of this processor index, any value (a fee above 0 too);
 *  - key, hand-over, consent, switch-on, withdrawals: the target and the whole calldata, value 0;
 *  - file: the registry and the putFile or appendChunk selector, value 0. */
export function classifyTx(tx, f) {
  const A = lower(f.account);
  const P = lower(f.processor);
  const to = tx.to ? lower(tx.to) : null;
  const input = lower(tx.input ?? tx.data ?? '0x');
  if (!/^0x(?:[0-9a-f]{2})*$/.test(input)) return null;
  let value;
  try {
    if (typeof tx.value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(tx.value)) return null;
    value = BigInt(tx.value);
  } catch {
    return null;
  }
  const n = (input.length - 10) / 64;
  const w = (i) => input.slice(10 + 64 * i, 74 + 64 * i);
  const uintAt = (i) => BigInt('0x' + w(i));
  const addrAt = (i) => '0x' + w(i).slice(24);
  const out = (kind, more = {}) => ({ kind, to, ...more });
  if (to === null) {
    const code = f.creationCode ? lower(f.creationCode) : null;
    if (!code || !input.startsWith(code) || input.length !== code.length + 640 || value !== 0n) return null;
    const tid = BigInt('0x' + input.slice(code.length + 192, code.length + 256));
    const want = lower(code + deskArgs({
      hub: f.hub, owner: A, circuits: P, tokenId: tid, shareBps: f.desk.shareBps, minPostage: f.desk.minPostageWei,
      rateInterval: f.desk.rateInterval, codeLength: f.codeRule.length, prefixLength: f.codeRule.prefixLength, prefix: f.codeRule.prefix,
    }));
    return input === want ? out('deploy', { tid }) : null;
  }
  if (input === '0x') {
    if (to === A) return value === 0n ? out('cancel') : null; // guard: a wallet cancel is a no-op
    return value > 0n ? out('fund') : null;
  }
  if (!Number.isInteger(n) || n < 1) return null;
  const s = input.slice(0, 10);
  if (f.transistors && f.nandId !== null && f.nandId !== undefined && to === lower(f.transistors) && s === SEL.mint && n === 2 && uintAt(0) === BigInt(f.nandId) && (uintAt(1) === 1n || uintAt(1) === 2n)) return out('mint', { units: uintAt(1) });
  if (to === P && input === lower(callData('tapeout', NETLIST, 0n, 1n))) return out('tapeout');
  if (to === lower(f.opener) && n === 2 && input === lower(callData('open', P, uintAt(1)))) return out('open', { tid: uintAt(1) });
  if (to === lower(f.binding) && s === SEL.bind) {
    // bind(name, container, months): the name says the site circuit; the whole calldata must be the console's encoding
    const len = n >= 5 && uintAt(0) === 96n ? uintAt(3) : -1n;
    if (len < 1n || len > 80n) return null;
    let name;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(bytesOf('0x' + input.slice(266, 266 + 2 * Number(len))));
    } catch {
      return null;
    }
    const m = /^([0-9]+)\.2\.([0-9]+)\.tape$/.exec(name);
    if (!m || BigInt(m[2]) !== BigInt(f.cpuIndex)) return null;
    const tid = BigInt(m[1]);
    return input === lower(callData('bind', utf8(siteName(tid, f.cpuIndex)), addrAt(1), uintAt(2))) ? out('bind', { tid, container: addrAt(1) }) : null;
  }
  if (value !== 0n) return null; // the other steps send no value
  if (to === lower(f.hub) && n === 6 && input === lower(callData('publishKey', P, uintAt(1), 1n, 0n, '0x' + w(4), XLAYER_CHAIN_BIT))) return out('key', { tid: uintAt(1) });
  if (to === P && n === 3 && input === lower(callData('safeTransferFrom', A, addrAt(1), uintAt(2)))) return out('handover', { desk: addrAt(1), tid: uintAt(2) });
  if (to === lower(f.hub) && s === SEL.hubSend && n >= 5 && input === lower(callData('hubSend', P, uintAt(1), '0x' + w(2), ZERO32, consentPayload(f.consent)))) return out('consent', { tid: uintAt(1), ep: '0x' + w(2) });
  if (n === 3 && input === lower(callData('switchOn', P, uintAt(1), BigInt(f.floorWei)))) return out('switch-on', { tid: uintAt(1) });
  if (n === 2 && input === lower(callData('withdrawSite', '0x' + w(0), A))) return out('withdraw-site', { ep: '0x' + w(0) });
  if (input === lower(callData('withdrawDesk', A))) return out('withdraw-desk');
  if (to === lower(f.registry) && (s === SEL.putFile || s === SEL.appendChunk)) return out('file');
  return null;
}

/** Step 12 is verified by a funding to the visitor typed for this session, never by a plain transfer to another
 *  address. `visitor` is the checksummed field in lower case, or null when it is empty or not checksummed. */
export function fundedTo(txs, visitor) {
  return Boolean(visitor) && txs.some((t) => t.ok && t.kind === 'fund' && t.to === lower(visitor)); // guard: the funding went to the visitor
}

// the console's step order for steps 1 to 12 (round 6: the purchase of step 1 buys both NAND transistors and step 4 sends
// nothing, so it has no place here); after step 12 the withdrawals, the name, the files and a second funding come in
// any order and any number
const ORDER = ['mint', 'tapeout', 'open', 'tapeout', 'open', 'key', 'deploy', 'handover', 'switch-on', 'consent', 'fund'];
const LATER = new Set(['fund', 'withdraw-site', 'withdraw-desk', 'bind', 'file']);

/** The history this browser holds is complete when the confirmed saved transactions are this account's nonces 0 to
 *  nonce - 1, each one once, and their steps stand in the console's order: the purchase of both NAND transistors, the
 *  tape-out and opening of the desk circuit, then of the site circuit, the key of the site circuit, the deploy for the desk circuit, the hand-over
 *  of the desk circuit to that deploy's address, the switch-on of the site circuit at that desk, the consent of the
 *  site circuit, the funding, then the later steps. A wallet cancel and a failed transaction change no step. Each
 *  entry is { kind, ok, nonce, tid, to, desk } with `nonce` a bigint from the confirmed body. A single tape-out takes
 *  the desk role from a complete history, never from the order of an incomplete one.
 *  Openings by anyone (brief section 3, round 5): `opened(tid)` is true when every answering node reports the container
 *  of that circuit as opened. Such an opening stands in for step 3 or step 6 when this account sent no successful
 *  opening there, whoever paid for it. It moves no role: the desk circuit is the tape-out at step 2 and the site
 *  circuit the tape-out at step 5. Returns { complete, desk, site }, the circuit ids the history fixes. */
export function historyRoles(txs, nonce, account, opened = () => false) {
  const no = { complete: false, desk: undefined, site: undefined };
  if (typeof nonce !== 'bigint') return no;
  const byNonce = [...txs].sort((a, b) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0));
  if (BigInt(byNonce.length) !== nonce || byNonce.some((t, i) => t.nonce !== BigInt(i))) return no; // guard: every nonce once
  let p = 0;
  let d;
  let s;
  let desk;
  for (const t of byNonce) {
    if (t.kind === 'cancel' || !t.ok) continue;
    if ((p === 2 || p === 4) && t.kind !== 'open' && opened(p === 2 ? d : s) === true) p++; // guard: an opening by anyone stands in for its step (history)
    if (p < ORDER.length && t.kind === ORDER[p]) {
      if (p === 1) d = t.tid;
      if (p === 3) s = t.tid;
      if (p === 6) desk = createAddress(account, t.nonce);
      const fits = {
        1: d !== undefined, 2: t.tid === d, 3: s !== undefined && s !== d, 4: t.tid === s, 5: t.tid === s, 6: t.tid === d,
        7: t.tid === d && t.desk === desk, 8: t.to === desk && t.tid === s, 9: t.tid === s,
      }[p];
      if (fits === false) return no;
      p++;
      continue;
    }
    const later = p === ORDER.length && LATER.has(t.kind) && (t.kind !== 'bind' || t.tid === s) && (!t.kind.startsWith('withdraw') || t.to === desk);
    if (!later) return no; // guard: the steps stand in the console's order
  }
  return { complete: true, desk: d, site: s };
}

export function historyComplete(txs, nonce, account, opened) {
  return historyRoles(txs, nonce, account, opened).complete;
}

/** The circuit roles [desk, site] from facts that fix them: both tape-out receipts (desk, then site), the one tape-out
 *  of a complete history (the desk circuit that history fixes), or a read-back desk whose deskTokenId is that circuit.
 *  Never from paste order, and never from an opening: `history` is the result of `historyRoles`. More than two
 *  tape-outs fix no role (the caller locks every step). */
export function rolesOf(tapeIds, history, deskTokenId) {
  const t = tapeIds;
  if (t.length === 2) return [t[0], t[1]];
  if (t.length === 1 && ((history.complete && history.desk === t[0]) || deskTokenId === t[0])) return [t[0]];
  return [];
}

/** Saved hashes that no node knows and whose nonce this account has used since: such a transaction can never be mined,
 *  so the hash is set aside. `known` maps each hash to 'true' when every answering node answered null for it, and
 *  `accountNonce` is the account's nonce those nodes agree on; `nonces` holds the nonce kept with each hash. A hash
 *  with no kept nonce is never set aside. */
export function lostToForget(hashes, known, accountNonce, nonces) {
  return hashes.filter((h) => known[h] === 'true' && nonces[h] !== undefined && BigInt(accountNonce) > BigInt(nonces[h])); // guard: a lost hash is set aside once its nonce is used
}
