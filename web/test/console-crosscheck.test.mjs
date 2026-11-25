// Cross-check of the console's selectors, topics and calldata against the compiler: forge inspect of FrontDesk and of
// the interfaces the fork tests use, and cast calldata / cast abi-encode for every console transaction shape. Needs the
// pinned Foundry from ci/setup.sh; CI sets REQUIRE_FOUNDRY=1 so a missing tool fails instead of skipping.
//   REQUIRE_FOUNDRY=1 node --test web/test/console-crosscheck.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SEL, SIG, TOPICS, callData, deskArgs, consentPayload, utf8, hexOf, NETLIST, XLAYER_CHAIN_BIT, createAddress } from '../src/console-abi.js';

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
const ids = (target) => pairs(run('forge', ['inspect', target, 'methodIdentifiers', '--json']), 8);

const A = '0x10af08dc3a03076d6e58054392c357ba22873c24';
const B = '0x536add8f30f03b69f6fbf29d425a816a0dc50106';
const K = '0x' + '5a'.repeat(32);

test('console selectors match forge inspect of FrontDesk and the fork test interfaces', { skip }, () => {
  const groups = {
    'contracts/src/FrontDesk.sol:FrontDesk': ['owner', 'hub', 'deskCircuits', 'deskTokenId', 'deskShareBps', 'minPostage', 'rateInterval', 'deskCodeLength', 'circuitCodePrefixLength', 'circuitCodePrefix', 'retired', 'deskContainer', 'deskEndpoint', 'switchOn', 'siteOf', 'accepting', 'siteBalance', 'deskBalance', 'deliveries', 'withdrawSite', 'withdrawDesk'],
    'contracts/test/fork/K1.fork.t.sol:IDeWebHub': ['publishKey', 'hubSend', 'keyFor', 'accountOf', 'endpointOf', 'inboxCount', 'inboxAt', 'circuitCodeLength', 'circuitCodePrefixLength', 'circuitCodePrefix'],
    'contracts/test/fork/K1.fork.t.sol:IProcessorRegistry': ['cpuAt'],
    'contracts/test/fork/Session1.fork.t.sol:ITransistors': ['NAND', 'mintPrice', 'protocolFee', 'owed', 'balanceOf1155', 'mint'],
    'contracts/test/fork/Session1.fork.t.sol:IProcessor': ['transistors', 'TAPEOUT_FEE', 'tapeout', 'ownerOf', 'safeTransferFrom'],
    'contracts/test/fork/Session1.fork.t.sol:IOpener': ['FEE', 'open'],
  };
  let n = 0;
  for (const [target, names] of Object.entries(groups)) {
    const got = ids(target);
    for (const k of names) {
      assert.equal(got.get(SIG[k]), SEL[k], `${k} (${SIG[k]}) in ${target}`);
      n++;
    }
  }
  assert.ok(n >= 45, `checked ${n}`);
});

test('selectors of contracts without a local interface match cast sig', { skip }, () => {
  for (const k of ['isOpened', 'balanceOf721', 'bind', 'monthlyFee', 'isLive', 'isContainerLive', 'containerPaidUntil', 'putFile', 'appendChunk', 'fileInfo', 'readRange', 'canEdit', 'CHUNK_MAX', 'CHUNKS_MAX']) {
    assert.equal(run('cast', ['sig', SIG[k]]).trim(), SEL[k], k);
  }
});

test('desk withdrawal topics match forge inspect', { skip }, () => {
  const ev = pairs(run('forge', ['inspect', 'contracts/src/FrontDesk.sol:FrontDesk', 'events', '--json']), 64);
  assert.equal(ev.get('SiteWithdrawn(bytes32,address,address,uint256)'), TOPICS.SiteWithdrawn);
  assert.equal(ev.get('DeskWithdrawn(address,uint256)'), TOPICS.DeskWithdrawn);
  assert.equal(run('cast', ['keccak', 'FileSet(address,string,uint32,bytes32,string)']).trim(), TOPICS.FileSet);
});

test('desk constructor words match cast abi-encode', { skip }, () => {
  const a = { hub: A, owner: B, circuits: A, tokenId: 41n, shareBps: 2000, minPostage: 500000000000000n, rateInterval: 60, codeLength: 295, prefixLength: 242, prefix: K };
  const want = run('cast', ['abi-encode', 'constructor(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,bytes32)', A, B, A, '41', '2000', '500000000000000', '60', '295', '242', K]).trim();
  assert.equal('0x' + deskArgs(a), want);
});

test('console transaction calldata matches cast calldata', { skip }, () => {
  const consent = '{"v":1,"kind":"message","subject":"Front Desk","body":"This site takes notes through this desk."}';
  const chunk = new Uint8Array(24000).map((_, i) => (i * 13 + 1) & 0xff);
  const cases = [
    [callData('mint', 0n, 1n), ['mint(uint256,uint256)', '0', '1']],
    [callData('tapeout', NETLIST, 0n, 1n), ['tapeout(bytes,uint32,uint32)', '0x00000000000000', '0', '1']],
    [callData('open', A, 41n), ['open(address,uint256)', A, '41']],
    [callData('publishKey', A, 42n, 1n, 0n, K, XLAYER_CHAIN_BIT), ['publishKey(address,uint256,uint8,uint16,bytes32,uint64)', A, '42', '1', '0', K, '4']],
    [callData('safeTransferFrom', B, A, 41n), ['safeTransferFrom(address,address,uint256)', B, A, '41']],
    [callData('switchOn', A, 42n, 500000000000000n), ['switchOn(address,uint256,uint256)', A, '42', '500000000000000']],
    [callData('hubSend', A, 42n, K, '0x' + '0'.repeat(64), consentPayload(consent)), ['send(address,uint256,bytes32,bytes32,bytes)', A, '42', K, '0x' + '0'.repeat(64), '0x' + hexOf(consentPayload(consent))]],
    [callData('withdrawSite', K, B), ['withdrawSite(bytes32,address)', K, B]],
    [callData('withdrawDesk', B), ['withdrawDesk(address)', B]],
    [callData('bind', utf8('42.2.12.tape'), B, 3n), ['bind(string,address,uint256)', '42.2.12.tape', B, '3']],
    [callData('putFile', B, utf8('index.html'), utf8('text/html; charset=utf-8'), K, chunk), ['putFile(address,string,string,bytes32,bytes)', B, 'index.html', 'text/html; charset=utf-8', K, '0x' + hexOf(chunk)]],
    [callData('appendChunk', B, utf8('index.html'), 4n, chunk.subarray(0, 7)), ['appendChunk(address,string,uint256,bytes)', B, 'index.html', '4', '0x' + hexOf(chunk.subarray(0, 7))]],
    [callData('cpuAt', 12n), ['cpuAt(uint256)', '12']],
    [callData('isLive', utf8('42.2.12.tape'), B), ['isLive(string,address)', '42.2.12.tape', B]],
  ];
  for (const [got, args] of cases) assert.equal(got, run('cast', ['calldata', ...args]).trim(), args[0]);
});

// the hand-over tie (round 3): the desk address the console expects for a deploy at a nonce is the one cast computes,
// at the RLP length edges of the nonce
test('desk creation address matches cast compute-address', { skip }, () => {
  for (const owner of [A, B]) {
    for (const nonce of [0, 127, 128, 255, 256]) {
      const out = run('cast', ['compute-address', owner, '--nonce', String(nonce)]);
      const m = /0x[0-9a-fA-F]{40}/.exec(out);
      assert.ok(m, `cast compute-address printed no address: ${out}`);
      assert.equal(createAddress(owner, nonce), m[0].toLowerCase(), `nonce ${nonce} of ${owner}`);
    }
  }
});
