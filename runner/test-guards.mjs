// Rehearsal only: the signer's refusals, through the same provider entry (request) the page bridge uses, against the
// anvil fork, with a throwaway key. Each test must be refused with its own reason and leave the account nonce as it
// was. With TAPEKIT_DIR, the TAP-10 site key is also compared with the pinned TapeKit reference module.
//   SIGNER_KEY=<throwaway> SIGNER_RPC=http://127.0.0.1:8545 CONSOLE_HTML=web/dist/console.html node runner/test-guards.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { readKey, addressOf, visitorKey, tap10KeyPair, createSigner, openLedger, rpcCall, signLegacy, priceRule, CHAIN_ID } from './sign.mjs';
import { rulesFrom } from './rules.mjs';
import { SEL, callData, hexOf } from '../web/src/console-abi.js';
import { decode } from '../web/src/abi.js';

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
// the session budget counts every run, and a rejected entry the chain does not know still holds its reserve
await refused('session budget over all runs', { budget: (mintValue * 3n) / 2n, entries: [{ run: 'old', phase: 'old', step: 'desk-mint', from: owner, to: transistors, value: mintValue.toString(), gas: '1', gasPrice: '1', nonce: '0', hash: '0x' + '33'.repeat(32), raw: '0x', status: 'rejected' }] }, /over the session budget of/);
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
// a node that forwards the transaction and then answers with an error, as a load-balanced gateway can
const proxy = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const j = JSON.parse(body);
  const text = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(j.method === 'eth_sendRawTransaction' ? JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32000, message: 'nonce too low' } }) : text);
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
{
  const ledger = openLedger(path.join(dir, 'rejected-mined.json'));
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
