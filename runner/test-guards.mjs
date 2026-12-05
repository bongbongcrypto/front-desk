// Rehearsal only: the signer's refusals, through the same provider entry (request) the page bridge uses, against the
// anvil fork, with a throwaway key. Each test must be refused with its own reason and leave the account nonce as it
// was. With TAPEKIT_DIR, the TAP-10 site key is also compared with the pinned TapeKit reference module.
//   SIGNER_KEY=<throwaway> SIGNER_RPC=http://127.0.0.1:8545 CONSOLE_HTML=web/dist/console.html node runner/test-guards.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readKey, addressOf, visitorKey, tap10KeyPair, createSigner, openLedger, rpcCall } from './sign.mjs';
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

async function refused(name, { cap = 10n ** 18n, step = 'desk-mint', tx = mintTx, readOnly = false, entries = [] }, want) {
  const ledger = openLedger(path.join(dir, `${name}.json`));
  for (const e of entries) ledger.add(e);
  const ctx = { CFG, transistors, owner, visitor, desk: () => ledger.deskOf(owner) };
  const s = createSigner({ key, rpcUrl: RPC, capWei: cap, ledger, rules: rulesFrom(ctx), run: 'guards', phase: 'guards', readOnly, log: () => {} });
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
