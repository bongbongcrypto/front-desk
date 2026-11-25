// Cross-check of the page's hand-written constants against the compiler: forge inspect of FrontDesk (functions,
// errors, events) and of the hub interface used by K1, and cast calldata for submit. Needs the pinned Foundry from
// ci/setup.sh; CI sets REQUIRE_FOUNDRY=1 so a missing tool fails instead of skipping.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as abi from '../src/abi.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const run = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let have = true;
try {
  run('forge', ['--version']);
} catch {
  have = false;
}
const skip = !have && process.env.REQUIRE_FOUNDRY !== '1';
if (!have && process.env.REQUIRE_FOUNDRY === '1') throw new Error('forge not found but REQUIRE_FOUNDRY=1');

const pairs = (out, hexLen) => {
  const m = new Map();
  const re = new RegExp(`([A-Za-z_]\\w*\\([^)]*\\))[^0-9a-fA-F]+?(?:0x)?([0-9a-f]{${hexLen}})\\b`, 'g');
  for (const x of out.matchAll(re)) m.set(x[1], '0x' + x[2]);
  return m;
};

const DESK = 'contracts/src/FrontDesk.sol:FrontDesk';
const HUB_IFACE = 'contracts/test/fork/K1.fork.t.sol:IDeWebHub';
const DESK_FNS = ['submit', 'accepting', 'siteOf', 'receiptOf', 'deskEndpoint', 'deskContainer', 'deskShareBps', 'minPostage', 'rateInterval', 'retired', 'deliveries', 'lastSentAt', 'delivered', 'hub', 'switchOn'];
const HUB_FNS = ['keyFor', 'inboxCount', 'inboxAt', 'endpointOf'];

test('function selectors match forge inspect', { skip }, () => {
  const desk = pairs(run('forge', ['inspect', DESK, 'methodIdentifiers', '--json']), 8);
  const hub = pairs(run('forge', ['inspect', HUB_IFACE, 'methodIdentifiers', '--json']), 8);
  for (const n of DESK_FNS) assert.equal(desk.get(abi.FN[n][1]), abi.FN[n][0], n);
  for (const n of HUB_FNS) assert.equal(hub.get(abi.FN[n][1]), abi.FN[n][0], n);
});

test('desk error selectors match forge inspect', { skip }, () => {
  const errs = pairs(run('forge', ['inspect', DESK, 'errors', '--json']), 8);
  assert.ok(errs.size >= 20, `forge listed ${errs.size} errors`);
  let checked = 0;
  for (const [sel, [name, types]] of Object.entries(abi.ERRORS)) {
    const sig = abi.ERROR_SIGNATURE(name, types);
    if (errs.has(sig)) {
      assert.equal(errs.get(sig), sel, sig);
      checked++;
    }
  }
  // every desk error that submit can raise is in the page's table
  for (const n of ['DeskRetired', 'DeskNotReady', 'UnknownSite', 'SiteOff', 'SiteHolderChanged', 'SiteKeyChanged', 'PostageTooLow', 'PostageTooHigh', 'RateLimited', 'DuplicateNote', 'Reentrancy']) {
    assert.ok([...errs.keys()].some((k) => k.startsWith(n + '(')), `${n} in FrontDesk`);
    assert.ok(Object.values(abi.ERRORS).some(([x]) => x === n), `${n} in the page table`);
  }
  assert.ok(checked >= 12, `checked ${checked}`);
});

test('Delivered topic matches forge inspect', { skip }, () => {
  const ev = pairs(run('forge', ['inspect', DESK, 'events', '--json']), 64);
  assert.equal(ev.get(abi.TOPIC.Delivered[1]), abi.TOPIC.Delivered[0]);
});

test('submit calldata matches cast calldata', { skip }, () => {
  const site = '0x0000000000000000000000c4c96d31100fb12ff4a24630ea157053ae537eb79a';
  const key = '0x' + '5a'.repeat(32);
  for (const len of [1, 31, 32, 33, 466]) {
    const payload = new Uint8Array(len).map((_, i) => (i * 7 + 3) & 0xff);
    const hex = '0x' + Buffer.from(payload).toString('hex');
    const want = run('cast', ['calldata', 'submit(bytes32,bytes32,bytes,bytes32)', site, abi.ZERO32, hex, key]).trim();
    assert.equal(abi.encodeSubmit(site, abi.ZERO32, payload, key), want, `payload of ${len} bytes`);
  }
});
