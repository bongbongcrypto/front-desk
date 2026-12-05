// Rehearsal only: the signer's refusals, through the same provider entry (request) the page bridge uses, against the
// anvil fork, with a throwaway key. Each test must be refused with its own reason and leave the account nonce as it
// was. Scratch accounts derived from the throwaway key (never the owner or the visitor, whose nonces the session needs)
// test what sends: a rejected broadcast, a resend, a replacement of a rejected or a waiting transaction. With
// TAPEKIT_DIR, the TAP-10 site key is also compared with the pinned TapeKit reference module.
//   SIGNER_KEY=<throwaway> SIGNER_RPC=http://127.0.0.1:8545 CONSOLE_HTML=web/dist/console.html node runner/test-guards.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import * as SG from './sign.mjs';
import { rulesFrom } from './rules.mjs';
import { SEL, callData, hexOf } from '../web/src/console-abi.js';
import { decode } from '../web/src/abi.js';

const { readKey, addressOf, visitorKey, tap10KeyPair, createSigner, openLedger, rpcCall, signLegacy, priceRule, costOf, CHAIN_ID } = SG;
// newer exports, looked up so that a signer without them fails its own tests instead of the whole file
const spendOf = SG.spendOf ?? (() => -1n);
const decodeLegacy = SG.decodeLegacy ?? (() => ({}));
const key = readKey('SIGNER_KEY');
const RPC = process.env.SIGNER_RPC;
const CFG = JSON.parse(/<script type="application\/json" id="fd-config">([^<]*)<\/script>/.exec(fs.readFileSync(process.env.CONSOLE_HTML, 'utf8'))[1]);
const owner = addressOf(key);
const visitor = addressOf(visitorKey(key));
const call = (m, p) => rpcCall(RPC, m, p);
const transistors = decode.address(await call('eth_call', [{ to: CFG.processor, data: SEL.transistors }, 'latest'])).toLowerCase();
const nonce = async () => BigInt(await call('eth_getTransactionCount', [owner, 'latest']));
const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'guards-'));
let failed = 0;
const q = (v) => '0x' + v.toString(16);
const nand = decode.uint(await call('eth_call', [{ to: transistors, data: SEL.NAND }, 'latest']));
const mintValue = 2n * decode.uint(await call('eth_call', [{ to: transistors, data: SEL.mintPrice }, 'latest'])) + decode.uint(await call('eth_call', [{ to: transistors, data: SEL.protocolFee }, 'latest']));
const mintTx = { from: owner, to: transistors, data: callData('mint', nand, 2n), value: q(mintValue), chainId: '0xc4' };

const read = async (to, data) => decode.uint(await call('eth_call', [{ to, data }, 'latest']));
async function refused(name, { cap = 10n ** 18n, budget = 10n ** 18n, step = 'desk-mint', tx = mintTx, readOnly = false, entries = [] }, want) {
  const ledger = openLedger(path.join(dir, `${name}.json`));
  for (const e of entries) ledger.add(e);
  const ctx = { CFG, transistors, owner, visitor, desk: () => ledger.deskOf(owner), read };
  const s = createSigner({ key, rpcUrl: RPC, capWei: cap, budgetWei: budget, ledger, rules: rulesFrom(ctx), run: 'guards', phase: 'guards', readOnly, log: () => {} });
  const n0 = await nonce();
  if (step) s.beginClick(step);
  let out;
  try {
    out = `signed ${await s.request({ method: 'eth_sendTransaction', params: [tx] })}`;
  } catch (e) {
    out = `refused (${e.code}): ${e.message}`;
  }
  const n1 = await nonce();
  const ok = out.startsWith('refused (4100)') && want.test(out) && n1 === n0 && !ledger.entries.some((e) => e.status !== 'mined' && e.run === 'guards');
  console.log(`${ok ? 'pass' : 'FAIL'} [${name}] ${out}; nonce ${n0} -> ${n1}`);
  if (!ok) failed++;
}

// the cap: a correct step 1 purchase with a cap below its value
await refused('cap', { cap: mintValue - 1n }, /over the cap of/);
// the allow-list: step 1 with the right selector and value, sent to another contract (the processor)
await refused('allow-list target', { tx: { ...mintTx, to: CFG.processor } }, /the target 0x[0-9a-f]{40} is not/);
await refused('allow-list selector', { tx: { ...mintTx, data: callData('open', CFG.processor, 1n) } }, /the calldata 0x[0-9a-f]{8} is not/);
await refused('creation outside the deploy step', { step: 'handover', tx: { from: owner, data: CFG.creationCode, value: '0x0' } }, /a contract creation is allowed at the deploy step alone/);
await refused('second creation', { step: 'deploy', tx: { from: owner, data: CFG.creationCode, value: '0x0' }, entries: [{ run: 'old', phase: 'old', step: 'deploy', from: owner, to: null, value: '0', gas: '1', gasPrice: '1', nonce: '0', hash: '0x' + '11'.repeat(32), raw: '0x', status: 'mined', receipt: { status: '0x1', gasUsed: '0x1', blockNumber: '0x1' } }] }, /already sent a contract creation/);
await refused('no step clicked', { step: null }, /no step is being clicked/);
await refused('preflight sends nothing', { readOnly: true }, /this phase sends nothing/);
await refused('another chain', { tx: { ...mintTx, chainId: '0x1' } }, /names chain 0x1/);
await refused('fund value', { step: 'fund', tx: { from: owner, to: visitor, data: '0x', value: q(1n) } }, /3 x the floor/);
await refused('ledger and chain disagree', { entries: [{ run: 'old', phase: 'old', step: 'site-key', from: owner, to: CFG.hub, value: '0', gas: '1', gasPrice: '1', nonce: '0', hash: '0x' + '22'.repeat(32), raw: '0x', status: 'mined', receipt: { status: '0x1', gasUsed: '0x1', blockNumber: '0x1' } }] }, /the account has sent 0 transactions and the ledger holds 1/);
// a paid step must carry the fee the chain asks for, not 1 wei more
await refused('paid value is the fee', { tx: { ...mintTx, value: q(mintValue + 1n) } }, /is not the fee \d+ wei the chain asks for/);
// the session budget counts every run, and a rejected entry the chain does not know still holds its reserve (counted
// once with the new transaction of its nonce: the larger of the two, here the rejected one's 2 x the purchase)
await refused('session budget over all runs', { budget: (mintValue * 3n) / 2n, entries: [{ run: 'old', phase: 'old', step: 'desk-mint', from: owner, to: transistors, value: (2n * mintValue).toString(), gas: '1', gasPrice: '1', nonce: '0', hash: '0x' + '33'.repeat(32), raw: '0x', status: 'rejected' }] }, /over the session budget of/);
// a rejected entry the node does not know holds its nonce for its own step: another step may not take that nonce
// (the budget is below the purchase, so a signer without this rule refuses for the budget instead, sending nothing)
await refused('a rejected entry of another step holds its nonce', { budget: mintValue / 2n, entries: [{ run: 'old', phase: 'old', step: 'site-key', from: owner, to: CFG.hub, value: '0', gas: '1', gasPrice: '1', nonce: '0', hash: '0x' + '55'.repeat(32), raw: '0x', status: 'rejected' }] }, /only step site-key may take that nonce/);
// a reverted deploy does not block the next one: the refusal is the nonce check after it, not the one-creation rule
await refused('deploy after a reverted deploy', { step: 'deploy', tx: { from: owner, data: CFG.creationCode, value: '0x0' }, entries: [{ run: 'old', phase: 'old', step: 'deploy', from: owner, to: null, value: '0', gas: '1', gasPrice: '1', nonce: '0', hash: '0x' + '44'.repeat(32), raw: '0x', status: 'mined', receipt: { status: '0x0', gasUsed: '0x1', blockNumber: '0x1' } }] }, /the ledger holds 1/);

// A scratch account (neither the owner nor the visitor, whose nonces the session needs at 0), funded on the fork.
const sk = visitorKey(visitorKey(key));
const scratch = addressOf(sk);
await call('anvil_setBalance', [scratch, q(10n ** 16n)]);
const scratchNonce = async () => BigInt(await call('eth_getTransactionCount', [scratch, 'latest']));
const check = (name, ok, detail) => {
  console.log(`${ok ? 'pass' : 'FAIL'} [${name}] ${detail}`);
  if (!ok) failed++;
};
const dead = '0x000000000000000000000000000000000000dead';
// the fork mines a moment after the broadcast: reconcile until the entry is mined, for up to 30 s
const minedBy = async (reconcile, e) => {
  for (let i = 0; i < 30 && (await reconcile(), e().status !== 'mined'); i++) await new Promise((r) => setTimeout(r, 1000));
};
// a node that answers a broadcast with an error: 'forward' sends the transaction on first, as a load-balanced
// gateway can; 'drop' never sends it on; 'pass' is a plain node
let proxyMode = 'forward';
const proxy = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const j = JSON.parse(body);
  const raw = j.method === 'eth_sendRawTransaction';
  res.writeHead(200, { 'content-type': 'application/json' });
  if (raw && proxyMode === 'drop') return res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'txpool is full' } }));
  const text = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
  res.end(raw && proxyMode === 'forward' ? JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'nonce too low' } }) : text);
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
{
  const ledger = openLedger(path.join(dir, 'rejected-mined.json'));
  proxyMode = 'forward';
  const s = createSigner({ key: sk, rpcUrl: proxyUrl, capWei: 10n ** 18n, budgetWei: 10n ** 18n, ledger, rules: async () => null, run: 'guards', phase: 'guards', log: () => {} });
  s.beginClick('fund');
  let out = 'signed';
  try {
    await s.request({ method: 'eth_sendTransaction', params: [{ from: scratch, to: dead, value: '0x1', data: '0x' }] });
  } catch (e) {
    out = e.message;
  }
  const statusBefore = ledger.entries[0] && ledger.entries[0].status;
  await minedBy(() => s.reconcile(), () => ledger.entries[0]);
  const n = await scratchNonce();
  const e = ledger.entries[0];
  check('a transaction the node rejected but mined is live again', /the node rejected/.test(out) && statusBefore === 'rejected' && n === 1n && e.status === 'mined' && ledger.nonceCount(scratch) === 1, `${out}; status ${statusBefore} -> ${e.status}; chain nonce ${n}, ledger nonces ${ledger.nonceCount(scratch)}`);
}
{
  // a saved transaction that never reached the node: a read-only signer and a capped one hold it, a sending one resends it
  const ledger = openLedger(path.join(dir, 'resend.json'));
  const gasPrice = await priceRule(call);
  const n0 = await scratchNonce();
  const { raw, hash } = signLegacy(sk, { nonce: n0, gasPrice, gas: 21000n, to: dead, value: 1n, data: '0x', chainId: CHAIN_ID });
  ledger.add({ run: 'old', phase: 'session1', step: 'fund', from: scratch, to: dead, value: '1', gas: '21000', gasPrice: gasPrice.toString(), nonce: n0.toString(), hash, raw, status: 'signed' });
  const mk = (readOnly, cap) => createSigner({ key: sk, rpcUrl: RPC, capWei: cap, budgetWei: 10n ** 18n, ledger, rules: async () => null, run: 'guards', phase: 'guards', readOnly, log: () => {} });
  const ro = mk(true, 10n ** 18n);
  await ro.reconcile({ resend: true });
  const n1 = await scratchNonce();
  check('a read-only phase does not resend a saved transaction', n1 === n0 && /this phase sends nothing/.test(ro.state.held || ''), `held: ${ro.state.held}; nonce ${n0} -> ${n1}`);
  const capped = mk(false, 1000n);
  await capped.reconcile({ resend: true });
  const n2 = await scratchNonce();
  check('a resend over this run\'s cap is held', n2 === n0 && /over the cap of 1000 wei/.test(capped.state.held || ''), `held: ${capped.state.held}; nonce ${n0} -> ${n2}`);
  const ok = mk(false, 10n ** 18n);
  await ok.reconcile({ resend: true });
  await minedBy(() => ok.reconcile(), () => ledger.entries[0]);
  const n3 = await scratchNonce();
  check('a sending phase resends it once within its cap', n3 === n0 + 1n && ledger.entries[0].status === 'mined', `nonce ${n0} -> ${n3}, status ${ledger.entries[0].status}`);
}

// more scratch accounts, one per test, so each ledger explains its account's whole nonce
const scratchKey = (i) => {
  let k = sk;
  for (let j = 0; j < i; j++) k = visitorKey(k);
  return k;
};
const freshScratch = async (i) => {
  const k = scratchKey(i);
  const a = addressOf(k);
  await call('anvil_setBalance', [a, q(10n ** 16n)]);
  if (BigInt(await call('eth_getTransactionCount', [a, 'latest'])) !== 0n) throw new Error(`scratch account ${i} has sent before`);
  return { k, a, nonceOf: async () => BigInt(await call('eth_getTransactionCount', [a, 'latest'])) };
};
const attempt = async (s, tx) => {
  try {
    return `signed ${await s.request({ method: 'eth_sendTransaction', params: [tx] })}`;
  } catch (e) {
    return `refused (${e.code}): ${e.message}`;
  }
};
// a test block that throws (a missing function of an older signer included) fails alone
const block = async (name, f) => {
  try {
    await f();
  } catch (e) {
    check(name, false, `threw: ${e && e.message ? e.message : e}`);
  }
};
const gwei = 10n ** 9n;

await block('signed bytes decode to their fields', async () => {
  const t = { nonce: 5n, gasPrice: 123n * gwei, gas: 21000n, to: dead, value: 7n, data: '0xabcdef', chainId: CHAIN_ID };
  const f = decodeLegacy(signLegacy(sk, t).raw);
  const c = decodeLegacy(signLegacy(sk, { ...t, to: null, data: '0x' + '00'.repeat(70) }).raw);
  const ok = f.nonce === 5n && f.gasPrice === 123n * gwei && f.gas === 21000n && f.to === dead && f.value === 7n && f.data === '0xabcdef' && f.chainId === 196n && c.to === null && c.data.length === 142;
  check('signed bytes decode to their fields', ok, `to ${f.to}, data ${f.data}, chain ${f.chainId}; creation to ${c.to}`);
});

await block('spend is counted once per nonce', async () => {
  const e = (nonce, value, extra = {}) => ({ from: dead, nonce, value: String(value), gas: '10', gasPrice: '1', hash: '0x' + String(nonce) + String(value).padStart(63, '0'), ...extra });
  const two = spendOf([e(0, 100), e(0, 300)]); // two unmined of one nonce: the larger
  const mined = spendOf([e(0, 100, { receipt: { status: '0x1', gasUsed: '0x5', effectiveGasPrice: '0x1' } }), e(0, 300)]); // the mined one
  const apart = spendOf([e(0, 100), e(1, 300)]); // two nonces: both
  const dup = spendOf([e(0, 100), e(0, 100)]); // the same hash once
  check('spend is counted once per nonce', two === 310n && mined === 105n && apart === 420n && dup === 110n, `same nonce ${two}, mined ${mined}, two nonces ${apart}, same hash ${dup}`);
});

await block('a transaction this run sent again counts against this run\'s cap', async () => {
  // review finding 1: an entry of an earlier run that this run broadcasts again is this run's spend
  const { k, a, nonceOf } = await freshScratch(1);
  const ledger = openLedger(path.join(dir, 'resend-cap.json'));
  const gasPrice = await priceRule(call);
  const V = 10n ** 15n;
  const { raw, hash } = signLegacy(k, { nonce: 0n, gasPrice, gas: 21000n, to: dead, value: V, data: '0x', chainId: CHAIN_ID });
  ledger.add({ run: 'earlier', phase: 'session1', step: 'fund', from: a, to: dead, value: V.toString(), gas: '21000', gasPrice: gasPrice.toString(), nonce: '0', hash, raw, status: 'signed' });
  const s = createSigner({ key: k, rpcUrl: RPC, capWei: V + V / 2n, budgetWei: 10n ** 18n, ledger, rules: async () => null, run: 'resume', phase: 'session1', log: () => {} });
  await s.reconcile({ resend: true });
  await minedBy(() => s.reconcile(), () => ledger.entries[0]);
  s.beginClick('fund');
  const out = await attempt(s, { from: a, to: dead, value: q(V), data: '0x' });
  const n = await nonceOf();
  const e = ledger.entries[0];
  check('a transaction this run sent again counts against this run\'s cap', /over the cap of/.test(out) && n === 1n && ledger.entries.length === 1 && e.status === 'mined' && Array.isArray(e.resent) && e.resent.includes('resume'), `${out}; nonce ${n}; resent by ${JSON.stringify(e.resent)}, status ${e.status}`);
});

await block('a rejected creation is replaced by a creation of the same nonce and step', async () => {
  // review finding 3a: a rejected deploy the node never knew does not block the deploy for ever
  const { k, a, nonceOf } = await freshScratch(2);
  const ledger = openLedger(path.join(dir, 'rejected-deploy.json'));
  const mk = (run) => createSigner({ key: k, rpcUrl: proxyUrl, capWei: 10n ** 18n, budgetWei: 10n ** 18n, ledger, rules: async () => null, run, phase: 'session1', log: () => {} });
  proxyMode = 'drop';
  const s1 = mk('first');
  s1.beginClick('deploy');
  const out1 = await attempt(s1, { from: a, data: '0x00', value: '0x0' });
  // the next run broadcasts the same bytes again; the node rejects them again
  const s2 = mk('second');
  const r2 = await s2.settle({ waits: 0, everyMs: 0, bumps: 0 });
  const first = ledger.entries[0];
  const again = first.status === 'rejected' && Array.isArray(first.resent) && first.resent.includes('second') && !r2.held;
  proxyMode = 'pass';
  s2.beginClick('deploy');
  const out2 = await attempt(s2, { from: a, data: '0x0000', value: '0x0' });
  const last = ledger.entries[ledger.entries.length - 1];
  await minedBy(() => s2.reconcile(), () => last);
  const n = await nonceOf();
  check('a rejected creation is replaced by a creation of the same nonce and step', /the node rejected/.test(out1) && again && out2.startsWith('signed') && n === 1n && ledger.entries.length === 2 && last.status === 'mined' && last.receipt.status === '0x1' && last.nonce === first.nonce && first.status === 'replaced' && spendOf(ledger.charged(a)) === costOf(last), `${out1}; rebroadcast again rejected ${again}; ${out2}; nonce ${n}; first ${first.status}, new ${last.status}`);
});

await block('rejected entries of one nonce are counted once, and their bytes are sent again', async () => {
  // review finding 3b: twice rejected is one reserve, so the replacement fits the budget; a later run sends the bytes
  const { k, a, nonceOf } = await freshScratch(3);
  const ledger = openLedger(path.join(dir, 'rejected-budget.json'));
  const V = 4n * 10n ** 15n;
  const mk = (run) => createSigner({ key: k, rpcUrl: proxyUrl, capWei: 10n ** 18n, budgetWei: (3n * V) / 2n, ledger, rules: async () => null, run, phase: 'session1', log: () => {} });
  proxyMode = 'drop';
  const s1 = mk('first');
  s1.beginClick('fund');
  const out1 = await attempt(s1, { from: a, to: dead, value: q(V), data: '0x' });
  const s2 = mk('second');
  s2.beginClick('fund');
  const out2 = await attempt(s2, { from: a, to: dead, value: q(V + 1n), data: '0x' });
  // the same click again at the same price signs the same bytes: no new entry, the saved one goes out again
  const s2b = mk('second-again');
  s2b.beginClick('fund');
  const out2b = await attempt(s2b, { from: a, to: dead, value: q(V + 1n), data: '0x' });
  const same = ledger.entries.length === 2 && Array.isArray(ledger.entries[1].resent) && ledger.entries[1].resent.includes('second-again') && ledger.entries[1].status === 'rejected';
  const reserved = spendOf(ledger.charged(a));
  proxyMode = 'pass';
  const s3 = mk('third');
  const r3 = await s3.settle({ waits: 30, everyMs: 1000, bumps: 0 });
  const n = await nonceOf();
  const mined = ledger.entries.filter((e) => e.status === 'mined');
  const dead2 = ledger.entries.filter((e) => e.status === 'replaced');
  check('rejected entries of one nonce are counted once, and their bytes are sent again', /the node rejected/.test(out1) && /the node rejected/.test(out2) && /the node rejected/.test(out2b) && same && ledger.entries.length === 2 && reserved < 2n * V && !r3.held && r3.open.length === 0 && n === 1n && mined.length === 1 && dead2.length === 1 && mined[0].resent && mined[0].resent.includes('third') && spendOf(ledger.charged(a)) === costOf(mined[0]), `${out1}; ${out2}; same bytes again: ${same} (${out2b}); reserve ${reserved} wei for two of ${V} wei; nonce ${n}; mined ${mined.length}, replaced ${dead2.length}`);
});

await block('a waiting transaction is replaced after the wait at a higher price, once', async () => {
  // review finding 4: a transaction the node holds and does not mine is replaced by a sending phase after the wait,
  // same nonce, step, target, value, data and gas, at a higher price, within the ceiling, the cap and the budget.
  // Mining is switched off so the node holds it; it is switched on again whatever happens.
  const { k, a, nonceOf } = await freshScratch(4);
  const ledger = openLedger(path.join(dir, 'bump.json'));
  const mk = (o = {}) => createSigner({ key: k, rpcUrl: RPC, capWei: o.cap ?? 10n ** 18n, budgetWei: 10n ** 18n, ledger, rules: async () => null, run: o.run ?? 'resume', phase: 'session1', readOnly: o.readOnly ?? false, maxGasPriceWei: o.ceiling ?? 0n, bumpAfterMs: o.after ?? 2000, log: () => {} });
  const quick = (s) => s.settle({ waits: 3, everyMs: 1000, bumps: 1 });
  await call('evm_setAutomine', [false]);
  try {
    const s0 = mk({ run: 'earlier' });
    s0.beginClick('fund');
    const out0 = await attempt(s0, { from: a, to: dead, value: '0x1', data: '0x' });
    const orig = ledger.entries[0];
    const p0 = BigInt(orig.gasPrice);
    const held = async (name, o, want) => {
      const r = await quick(mk(o));
      check(name, want.test(r.held || '') && ledger.entries.length === 1 && (await nonceOf()) === 0n, `${out0}; held: ${r.held}; entries ${ledger.entries.length}`);
    };
    await held('a read-only phase does not replace a waiting transaction', { readOnly: true, ceiling: 10n * p0 }, /this phase sends nothing, so it is not replaced here/);
    await held('nothing is replaced before the wait has elapsed', { ceiling: 10n * p0, after: 600000 }, /a replacement is allowed only after 600 s/);
    await held('a replacement above the price ceiling is held', { ceiling: p0 }, /above the ceiling of/);
    await held('a replacement over the cap is held', { ceiling: 10n * p0, cap: 1000n }, /over the cap of 1000 wei/);
    const s5 = mk({ ceiling: 10n * p0 });
    const r5 = await quick(s5); // replaces once, waits again, and ends with it waiting: nothing is mined yet
    const rep = ledger.entries[1];
    await call('evm_mine', []);
    if (rep) await minedBy(() => s5.reconcile(), () => rep);
    const n = await nonceOf();
    const ok = r5.held === null && rep && rep.replaces === orig.hash && rep.step === orig.step && rep.to === orig.to && rep.value === orig.value && rep.gas === orig.gas && rep.nonce === orig.nonce && BigInt(rep.gasPrice) >= p0 + p0 / 4n && rep.status === 'mined' && rep.receipt.status === '0x1' && orig.status === 'replaced' && n === 1n && ledger.entries.length === 2 && spendOf(ledger.charged(a)) === costOf(rep);
    check('a waiting transaction is replaced after the wait at a higher price, once', ok, `held ${r5.held}; original ${orig.status} at ${p0} wei, replacement ${rep && rep.status} at ${rep && rep.gasPrice} wei; nonce ${n}; entries ${ledger.entries.length}`);
  } finally {
    await call('evm_setAutomine', [true]);
  }
});

await block('a rejected transaction mined after the page read is not sent twice', async () => {
  // review finding 5: run 'first' sends a transfer the node rejects and never holds; run 'second' broadcasts the same
  // bytes again at its start, the node takes them but answers with an error, so the entry stays rejected and is not
  // waited for. It is mined before the next click. The click must be refused (the page decided without it), not
  // signed at the next nonce; the run after that settles it and its click signs.
  const { k, a, nonceOf } = await freshScratch(5);
  const ledger = openLedger(path.join(dir, 'rejected-landed.json'));
  const mk = (run) => createSigner({ key: k, rpcUrl: proxyUrl, capWei: 10n ** 18n, budgetWei: 10n ** 18n, ledger, rules: async () => null, run, phase: 'session1', log: () => {} });
  proxyMode = 'drop';
  const s1 = mk('first');
  s1.beginClick('fund');
  const out1 = await attempt(s1, { from: a, to: dead, value: '0x1', data: '0x' });
  proxyMode = 'forward';
  const s2 = mk('second');
  const r2 = await s2.settle({ waits: 0, everyMs: 0, bumps: 0 });
  proxyMode = 'pass';
  // the chain nonce read directly, not through the signer, so the ledger does not learn of the receipt here
  for (let i = 0; i < 30 && (await nonceOf()) !== 1n; i++) await new Promise((r) => setTimeout(r, 1000));
  const before = ledger.entries[0];
  const pre = ledger.entries.length === 1 && before.status === 'rejected' && !before.receipt && !r2.held && r2.open.length === 0 && (await nonceOf()) === 1n;
  s2.beginClick('fund');
  const out2 = await attempt(s2, { from: a, to: dead, value: '0x1', data: '0x' });
  await new Promise((r) => setTimeout(r, 3000)); // a transaction signed here would be mined by now
  const n2 = await nonceOf();
  const e = ledger.entries[0];
  const refusedNow = out2.startsWith('refused (4100)') && /was mined since the page was read/.test(out2) && n2 === 1n && ledger.entries.length === 1 && e.status === 'mined';
  // no dead end: the next run settles with nothing open or held, and its click signs at nonce 1
  const s3 = mk('third');
  const r3 = await s3.settle({ waits: 3, everyMs: 1000, bumps: 0 });
  s3.beginClick('fund');
  const out3 = await attempt(s3, { from: a, to: dead, value: '0x1', data: '0x' });
  const last = ledger.entries[ledger.entries.length - 1];
  if (ledger.entries.length === 2) await minedBy(() => s3.reconcile(), () => last);
  const n3 = await nonceOf();
  const next = !r3.held && r3.open.length === 0 && out3.startsWith('signed') && ledger.entries.length === 2 && last.nonce === '1' && last.status === 'mined' && n3 === 2n;
  check('a rejected transaction mined after the page read is not sent twice', /the node rejected/.test(out1) && pre && refusedNow && next, `${out1}; precondition (rejected, unrecorded, chain nonce 1) ${pre}; ${out2}; nonce ${n2}, entry ${e.status}; next run: held ${r3.held}, ${out3}, nonce ${n3}`);
});
proxy.close();

if (process.env.TAPEKIT_DIR) {
  const ref = await import(pathToFileURL(path.join(process.env.TAPEKIT_DIR, 'send', 'module', 'src', 'keys.js')).href);
  const p = { tokenId: 7n, cpuIndex: CFG.cpuIndex, container: '0x' + 'ab'.repeat(20), holder: owner, hub: CFG.hub, chainId: 196 };
  const mine = tap10KeyPair(key, p);
  const theirs = ref.deriveKeyPair({ ...p, signature: mine.signature });
  const ok = hexOf(theirs.publicKey) === hexOf(mine.publicKey) && hexOf(theirs.secretKey) === hexOf(mine.secretKey);
  console.log(`${ok ? 'pass' : 'FAIL'} [TAP-10 site key equals the TapeKit reference derivation from the same signature] public ${hexOf(mine.publicKey)}`);
  if (!ok) failed++;
}
fs.rmSync(dir, { recursive: true, force: true });
if (failed) {
  console.error(`GUARDS FAIL: ${failed}`);
  process.exit(1);
}
