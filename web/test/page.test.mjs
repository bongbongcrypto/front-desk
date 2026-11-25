// Unit tests of the page's hand-written ABI, revert decoding, amounts, digest check and RPC failover.
// Runs in CI after `npm ci` (web/) from the committed lockfile.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import * as abi from '../src/abi.js';
import { explainRevert, explainSwitchOn } from '../src/explain.js';
import { createRpc, RevertError, RpcDownError, RpcError, revertDataOf } from '../src/rpc.js';
import { seal, digestOf, fromHex, toHex, publicKeyOf, encodeNote, MAX_PAYLOAD, endpoint as sealEndpoint } from '../seal.js';
import { copyProblems } from '../build.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const kec = (s) => toHex(keccak_256(utf8(s)));
const w = (v) => abi.word(v);
const SITE = '0x0000000000000000000000c4c96d31100fb12ff4a24630ea157053ae537eb79a';
const KEY = '0x' + '11'.repeat(32);

test('function selectors equal keccak256 of their signatures', () => {
  for (const [name, [sel, sig]] of Object.entries(abi.FN)) assert.equal(kec(sig).slice(0, 10), sel, name);
});

test('event topics equal keccak256 of their signatures', () => {
  for (const [name, [topic, sig]] of Object.entries(abi.TOPIC)) assert.equal(kec(sig), topic, name);
});

test('error selectors equal keccak256 of their signatures', () => {
  for (const [sel, [name, types]] of Object.entries(abi.ERRORS)) assert.equal(kec(abi.ERROR_SIGNATURE(name, types)).slice(0, 10), sel, name);
});

test('ERC-1967 implementation slot', () => {
  const s = BigInt(kec('eip1967.proxy.implementation')) - 1n;
  assert.equal(abi.IMPL_SLOT, '0x' + s.toString(16).padStart(64, '0'));
});

test('submit calldata: head, offset 0x80, length, right-padded bytes', () => {
  const payload = new Uint8Array(33).map((_, i) => i + 1);
  const got = abi.encodeSubmit(SITE, abi.ZERO32, payload, KEY);
  const body = toHex(payload).slice(2).padEnd(128, '0');
  const want = '0x44770354' + SITE.slice(2) + '0'.repeat(64) + w(128n) + KEY.slice(2) + w(33n) + body;
  assert.equal(got, want);
  assert.equal((got.length - 10) / 64, 4 + 1 + 2);
  // a payload of exactly one word gets no extra padding
  const one = abi.encodeSubmit(SITE, abi.ZERO32, new Uint8Array(32).fill(0xab), KEY);
  assert.equal((one.length - 10) / 64, 4 + 1 + 1);
  assert.throws(() => abi.encodeSubmit(SITE, abi.ZERO32, new Uint8Array(0), KEY));
  assert.throws(() => abi.encodeSubmit('0x1234', abi.ZERO32, payload, KEY));
});

test('view calldata and return decoding', () => {
  assert.equal(abi.calldata('accepting', SITE), '0x4b1aee43' + SITE.slice(2));
  assert.equal(abi.calldata('receiptOf', SITE, 7n), '0x25e372e1' + SITE.slice(2) + w(7n));
  assert.equal(abi.calldata('keyFor', '0x10af08dc3a03076d6e58054392c357ba22873c24', 4n), '0x3145c6cb' + w('0x10af08dc3a03076d6e58054392c357ba22873c24') + w(4n));
  const acc = abi.decode.accepting('0x' + w(1n) + w(500000000000000n) + KEY.slice(2));
  assert.deepEqual(acc, { ok: true, floor: 500000000000000n, key: KEY });
  const rc = abi.decode.receiptOf('0x' + w('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc') + w(1800000000n) + w(5n * 10n ** 14n) + w(4n * 10n ** 14n));
  assert.equal(rc.sender, '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc');
  assert.equal(rc.postage - rc.siteShare, 10n ** 14n);
  const e = abi.decode.inboxAt('0x' + w('0xd09abd74ca548c7a0de26e20125f35605ff35517') + w(76399196n) + w(0x6b0017e8n) + KEY.slice(2));
  assert.equal(e.blockNumber, 76399196n);
  assert.equal(e.digest, KEY);
  assert.throws(() => abi.decode.accepting('0x' + w(1n)), /expected 3 words/);
  assert.throws(() => abi.decode.uint('0x'), /expected 1 words/);
});

test('Sent and Delivered logs decode', () => {
  const payload = new Uint8Array(40).map((_, i) => 255 - i);
  const sent = {
    topics: [abi.TOPIC.Sent[0], SITE, '0x' + w('0xd09abd74ca548c7a0de26e20125f35605ff35517'), abi.ZERO32],
    data: '0x' + w(3n) + w(9n) + w(96n) + w(40n) + toHex(payload).slice(2).padEnd(128, '0'),
  };
  const s = abi.decodeSent(sent);
  assert.equal(s.inboxIndex, 3n);
  assert.equal(s.from, '0xd09abd74ca548c7a0de26e20125f35605ff35517');
  assert.equal(toHex(s.payload), toHex(payload));
  assert.equal(abi.decodeSent({ ...sent, topics: [abi.TOPIC.Delivered[0], ...sent.topics.slice(1)] }), null);
  const del = abi.decodeDelivered({
    topics: [abi.TOPIC.Delivered[0], SITE, '0x' + w(3n), '0x' + w('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc')],
    data: '0x' + abi.ZERO32.slice(2) + w(500n) + w(400n) + w(100n),
  });
  assert.deepEqual([del.inboxIndex, del.sender, del.postage, del.siteShare, del.deskShare], [3n, '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc', 500n, 400n, 100n]);
});

// every refusal the page explains, the data the chain returns for it, and the screen state it must show
const CASES = [
  ['DeskRetired', [], 'desk-retired'],
  ['DeskNotReady', [], 'desk-not-ready'],
  ['UnknownSite', [], 'unknown-site'],
  ['SiteOff', [], 'site-off'],
  ['SiteHolderChanged', [], 'holder-changed'],
  ['SiteKeyChanged', [], 'key-changed'],
  ['NoUsableKey', [], 'no-key'],
  ['PostageTooLow', [100000000000000n, 500000000000000n], 'postage-low'],
  ['PostageTooHigh', [2n * 10n ** 18n, 10n ** 18n], 'postage-high'],
  ['RateLimited', [1800000060n], 'rate-limited'],
  ['DuplicateNote', [], 'duplicate'],
  ['Reentrancy', [], 'failed'],
  ['PayloadTooLarge', [16001n, 16000n], 'hub-refused'],
  ['EmptyPayload', [], 'hub-refused'],
  ['BoxFull', [], 'hub-refused'],
  ['BadEndpoint', [], 'hub-refused'],
  ['NotOpened', [], 'hub-refused'],
  ['NotHolder', [], 'hub-refused'],
  ['NotCPU', [], 'hub-refused'],
  ['CircuitsChanged', [], 'hub-refused'],
  ['RegistryFailed', [], 'hub-refused'],
  ['Panic', [0x11n], 'failed'],
];

test('every refusal decodes from its revert data and maps to its screen state', () => {
  const bySel = Object.fromEntries(Object.entries(abi.ERRORS).map(([sel, [name]]) => [name, sel]));
  for (const [name, args, state] of CASES) {
    const data = bySel[name] + args.map(w).join('');
    const r = abi.decodeRevert(data);
    assert.equal(r.name, name);
    assert.deepEqual(r.args, args);
    const x = explainRevert(r);
    assert.equal(x.state, state, name);
    assert.ok(x.text.length > 10 && !/undefined|NaN/.test(x.text), `${name}: ${x.text}`);
  }
  assert.match(explainRevert(abi.decodeRevert(bySel.PostageTooLow + w(10n ** 14n) + w(5n * 10n ** 14n))).text, /0\.0001 OKB .* 0\.0005 OKB/);
});

test('Error(string), unknown and malformed revert data', () => {
  const msg = utf8('desk says no');
  const data = '0x08c379a0' + w(32n) + w(BigInt(msg.length)) + toHex(msg).slice(2).padEnd(64, '0');
  const r = abi.decodeRevert(data);
  assert.deepEqual([r.name, r.args[0]], ['Error', 'desk says no']);
  assert.equal(abi.decodeRevert('0xdeadbeef').name, 'unknown');
  assert.equal(explainRevert(abi.decodeRevert('0xdeadbeef')).state, 'failed');
  assert.equal(abi.decodeRevert('0x847a709f' + w(1n)).name, 'unknown'); // PostageTooLow with one argument
  assert.equal(abi.decodeRevert(null).name, 'unknown');
  assert.equal(abi.decodeRevert('0x12').name, 'unknown');
});

test('Error(string) whose length runs past the data is unknown, and nothing that size is built', () => {
  // a node answers Error(string) with a declared length of 16 MiB and no string bytes
  const t0 = Date.now();
  const r = abi.decodeRevert('0x08c379a0' + w(32n) + w(0x1000000n));
  assert.equal(r.name, 'unknown', `decoded as ${r.name} with a ${r.args[0] ? r.args[0].length : 0}-character string`);
  assert.equal(abi.decodeRevert('0x08c379a0' + w(64n) + w(1n)).name, 'unknown'); // offset past the data
  assert.equal(abi.decodeRevert('0x08c379a0' + w(33n) + w(0n) + w(0n)).name, 'unknown'); // offset not word aligned
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
});

// ------------------------------------------------------------------ build config refusals

const BUILD = fileURLToPath(new URL('../build.mjs', import.meta.url));
function buildWith(edit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-build-'));
  const cfg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../site.config.json', import.meta.url)), 'utf8'));
  edit(cfg);
  fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify(cfg));
  const r = spawnSync(process.execPath, [BUILD, '--config', path.join(dir, 'c.json'), '--out', path.join(dir, 'index.html')], { encoding: 'utf8' });
  r.out = path.join(dir, 'index.html');
  return r;
}
const builtConfig = (r) => JSON.parse(fs.readFileSync(r.out + '.manifest.json', 'utf8')).config;
const SITE_CFG = { circuits: '0x10af08dc3a03076d6e58054392c357ba22873c24', tokenId: '4' };
const DESK_CFG = '0x' + '44'.repeat(20);

test('build refuses an explorer link that is not an https URL', () => {
  for (const bad of ['javascript:alert(document.domain)//', 'data:text/html,x', 'http://example.com/tx/']) {
    const r = buildWith((c) => { c.explorerTx = bad; });
    assert.notEqual(r.status, 0, `explorerTx ${bad} was accepted`);
    assert.match(r.stderr, /explorerTx/);
  }
  assert.equal(buildWith(() => {}).status, 0, 'the mainnet config no longer builds');
});

test('build names the network on the receipt: X Layer on the mainnet config, the CI fork on a test build', () => {
  const main = buildWith(() => {});
  assert.equal(main.status, 0, main.stderr);
  assert.equal(builtConfig(main).networkLabel, 'X Layer');
  const fork = buildWith((c) => { c.test = 'Test build.'; c.networkLabel = 'X Layer'; }); // a config cannot set it
  assert.equal(fork.status, 0, fork.stderr);
  assert.equal(builtConfig(fork).networkLabel, 'CI fork');
});

test('build refuses a site without its pinned endpoint', () => {
  const r = buildWith((c) => { c.desk = DESK_CFG; c.site = { ...SITE_CFG }; });
  assert.notEqual(r.status, 0, 'a site without an endpoint was accepted');
  assert.match(r.stderr, /site\.endpoint/);
  const bad = buildWith((c) => { c.desk = DESK_CFG; c.site = { ...SITE_CFG, endpoint: '0x1234' }; });
  assert.notEqual(bad.status, 0, 'a short endpoint was accepted');
  const ok = buildWith((c) => { c.desk = DESK_CFG; c.site = { ...SITE_CFG, endpoint: '0x' + '00'.repeat(11) + 'c4' + 'ab'.repeat(20) }; });
  assert.equal(ok.status, 0, `a site with an endpoint did not build: ${ok.stderr}`);
});

test('digest equality check: browser digest = keccak256(ref ‖ keccak256(payload)), and the check bites', () => {
  const pub = publicKeyOf(sha256(utf8('front-desk/test/digest-key')));
  const payload = seal({
    content: encodeNote({ body: 'hello' }), recipients: [pub], to: SITE, from: '0x0000000000000000000000c4d09abd74ca548c7a0de26e20125f35605ff35517',
    hub: '0xe61a9c7213a6aa616c246a2b569e555b417b25ee', ref: abi.ZERO32, chainId: 196,
  });
  const d = digestOf(fromHex(abi.ZERO32), payload);
  const manual = toHex(keccak_256(new Uint8Array([...fromHex(abi.ZERO32), ...keccak_256(payload)])));
  assert.equal(d, manual);
  assert.ok(abi.digestMatches(d, d));
  assert.ok(abi.digestMatches(d, '0x' + d.slice(2).toUpperCase()));
  const flipped = payload.slice();
  flipped[flipped.length - 1] ^= 1;
  assert.ok(!abi.digestMatches(d, digestOf(fromHex(abi.ZERO32), flipped)));
  assert.ok(!abi.digestMatches(d, digestOf(fromHex('0x' + '00'.repeat(31) + '01'), payload)));
  assert.ok(!abi.digestMatches(d, null));
  assert.ok(!abi.digestMatches(d, d.slice(0, 64)));
  assert.ok(!abi.digestMatches(abi.ZERO32.slice(0, 10), abi.ZERO32.slice(0, 10)));
});

test('OKB amounts: exact text, exact parse, split rounds the desk share down', () => {
  assert.equal(abi.formatOkb(500000000000000n), '0.0005');
  assert.equal(abi.formatOkb(10n ** 18n), '1');
  assert.equal(abi.formatOkb(1n), '0.000000000000000001');
  assert.equal(abi.parseOkb('0.0005'), 500000000000000n);
  assert.equal(abi.parseOkb(' .5 '), 5n * 10n ** 17n);
  assert.equal(abi.parseOkb('1'), 10n ** 18n);
  for (const bad of ['', 'abc', '-1', '0.0000000000000000001', '1e-3', '1,5']) assert.throws(() => abi.parseOkb(bad), /postage/, bad);
  assert.deepEqual(abi.split(500000000000000n, 2000n), { deskShare: 100000000000000n, siteShare: 400000000000000n });
  assert.deepEqual(abi.split(9999n, 2000n), { deskShare: 1999n, siteShare: 8000n });
  assert.deepEqual(abi.split(1n, 2000n), { deskShare: 0n, siteShare: 1n });
  assert.equal(abi.formatOkbUp(1n, 9), '0.000000001');
  assert.equal(abi.formatOkbUp(10n ** 9n, 9), '0.000000001');
  assert.equal(abi.formatOkbUp(10n ** 9n + 1n, 9), '0.000000002');
  assert.equal(abi.formatUnits(20000001n, 9), '0.020000001');
});

// ------------------------------------------------------------------ RPC failover

function fakeFetch(script) {
  const calls = [];
  const f = async (url, init) => {
    calls.push(url);
    const step = script[url];
    const r = typeof step === 'function' ? step(JSON.parse(init.body)) : step;
    if (r instanceof Error) throw r;
    return { ok: r.status === undefined || r.status < 400, status: r.status ?? 200, text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  return { f, calls };
}

test('rpc: a dead node moves on to the fallback; both dead is unknown, not zero', async () => {
  const A = 'https://a.example', B = 'https://b.example';
  let x = fakeFetch({ [A]: new TypeError('fetch failed'), [B]: { body: { jsonrpc: '2.0', id: 1, result: '0xc4' } } });
  assert.equal(await createRpc([A, B], { fetchImpl: x.f }).call('eth_chainId'), '0xc4');
  assert.deepEqual(x.calls, [A, B]);
  x = fakeFetch({ [A]: { status: 429 }, [B]: { status: 200 } }); // 429, then an empty answer
  await assert.rejects(createRpc([A, B], { fetchImpl: x.f }).call('eth_chainId'), RpcDownError);
  x = fakeFetch({ [A]: new TypeError('down'), [B]: new TypeError('down') });
  await assert.rejects(createRpc([A, B], { fetchImpl: x.f }).call('eth_chainId'), (e) => e instanceof RpcDownError && e.tried.join() === 'a.example,b.example');
});

test('rpc: a call that started on a dead node still tries the fallback after another call moved the preference', async () => {
  // call 1 waits on A while call 2 fails on A at once, succeeds on B and makes B the preferred node.
  // Call 1 must then go on to B, not back to A.
  const A = 'https://a.example', B = 'https://b.example';
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    if (url === A) {
      if (calls.filter((u) => u === A).length === 1) await new Promise((r) => setTimeout(r, 30));
      throw new TypeError('down');
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xc4' }) };
  };
  const rpc = createRpc([A, B], { fetchImpl: f });
  const one = rpc.call('eth_chainId');
  const two = rpc.call('eth_chainId');
  assert.equal(await two, '0xc4');
  assert.equal(await one, '0xc4', 'the slow call gave up without asking the fallback');
  assert.equal(calls.filter((u) => u === A).length, 2, `node A was asked ${calls.filter((u) => u === A).length} times`);
});

test('rpc: a revert is an answer, never retried on another node', async () => {
  const A = 'https://a.example', B = 'https://b.example';
  const x = fakeFetch({ [A]: { body: { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: '0x8454142d' } } }, [B]: new TypeError('must not be called') });
  await assert.rejects(createRpc([A, B], { fetchImpl: x.f }).call('eth_call', []), (e) => e instanceof RevertError && e.data === '0x8454142d');
  assert.deepEqual(x.calls, [A]);
  const y = fakeFetch({ [A]: { body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found' } } }, [B]: { body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found' } } } });
  await assert.rejects(createRpc([A, B], { fetchImpl: y.f }).call('eth_x', []), RpcError);
  assert.equal(revertDataOf({ code: -32603, data: { data: { data: '0xf015865e' + w(5n) } } }), '0xf015865e' + w(5n));
  assert.equal(revertDataOf({ code: 4001, message: 'User rejected' }), null);
});

test('rpc: a node the call fails over to must answer chain 0xc4 before it is read', async () => {
  const A = 'https://a.example', B = 'https://b.example';
  const ok = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) });
  const run = (chainB) => {
    const asked = [];
    let aDown = false;
    const f = async (url, init) => {
      const m = JSON.parse(init.body).method;
      asked.push(`${new URL(url).host} ${m}`);
      if (url === A && aDown) throw new TypeError('down');
      if (m === 'eth_chainId') return ok(url === A ? '0xc4' : chainB);
      return ok('0x2a');
    };
    return { rpc: createRpc([A, B], { fetchImpl: f, chainId: '0xc4' }), asked, down: () => (aDown = true) };
  };
  // A answers 0xc4 at load, then goes down; B answers chain 1, so it is never read from
  let x = run('0x1');
  assert.equal(await x.rpc.call('eth_chainId'), '0xc4');
  assert.equal(await x.rpc.call('eth_call', []), '0x2a');
  assert.deepEqual(x.asked, ['a.example eth_chainId', 'a.example eth_call'], 'a checked node is not asked again');
  x.down();
  await assert.rejects(x.rpc.call('eth_call', []), (e) => e instanceof RpcDownError && /b\.example answers for chain 0x1/.test(e.message));
  assert.ok(!x.asked.includes('b.example eth_call'), `the node on chain 1 was read from: ${x.asked.join(', ')}`);
  // the same failover to a node on 0xc4 reads it after asking its chain id
  x = run('0xc4');
  await x.rpc.call('eth_chainId');
  x.down();
  assert.equal(await x.rpc.call('eth_call', []), '0x2a');
  assert.deepEqual(x.asked.slice(-2), ['b.example eth_chainId', 'b.example eth_call']);
  // a node never checked is asked before its first read, and eth_chainId itself is returned as answered
  assert.equal(await createRpc([B], { fetchImpl: (u, i) => ok(JSON.parse(i.body).method === 'eth_chainId' ? '0x1' : '0x2a') }).call('eth_call', []), '0x2a', 'without a chainId nothing changes');
  const only = createRpc([B], { fetchImpl: async (u, i) => ok(JSON.parse(i.body).method === 'eth_chainId' ? '0x1' : '0x2a'), chainId: '0xc4' });
  assert.equal(await only.call('eth_chainId'), '0x1');
  await assert.rejects(only.call('eth_call', []), RpcDownError);
});

test('site names: token.area.processor on X Layer (area 2), with or without .tape', () => {
  assert.deepEqual(abi.parseSiteName(' 4.2.12 '), { ok: true, token: 4n, cpu: 12n, name: '4.2.12' });
  assert.deepEqual(abi.parseSiteName('1.2.344.TAPE'), { ok: true, token: 1n, cpu: 344n, name: '1.2.344' });
  assert.equal(abi.parseSiteName('04.2.012').name, '4.2.12');
  assert.equal(abi.parseSiteName('4.9.12').ok, false);
  assert.match(abi.parseSiteName('4.9.12').error, /Area 9 is not X Layer/);
  for (const bad of ['', '4.2', '4.2.12.eth', 'a.2.12', '4..12', '-1.2.12', '4.2.12/']) assert.equal(abi.parseSiteName(bad).ok, false, bad);
});

test('switchOn calldata and refusals for the checker', () => {
  const c = '0x10af08dc3a03076d6e58054392c357ba22873c24';
  assert.equal(abi.calldata('switchOn', c, 4n, 500000000000000n), '0xfa9cfa3b' + w(c) + w(4n) + w(500000000000000n));
  const err = (name, ...args) => {
    const sel = Object.entries(abi.ERRORS).find(([, [n]]) => n === name)[0];
    return abi.decodeRevert(sel + args.map((x) => w(x)).join(''));
  };
  const ctx = { account: '0x' + '22'.repeat(20), holder: '0x' + '33'.repeat(20) };
  const notHolder = explainSwitchOn(err('NotSiteHolder'), ctx);
  assert.equal(notHolder.state, 'not-holder');
  assert.ok(notHolder.text.includes(ctx.account) && notHolder.text.includes(ctx.holder));
  assert.deepEqual(explainSwitchOn(err('PostageBelowMinimum', 100000000000000n, 500000000000000n)), { state: 'floor-low', text: 'A floor of 0.0001 OKB is below the desk minimum of 0.0005 OKB.' });
  assert.equal(explainSwitchOn(err('PostageTooHigh', 2n * 10n ** 18n, 10n ** 18n)).state, 'floor-high');
  for (const [n, st] of [['NotOpened', 'not-opened'], ['NoUsableKey', 'no-key'], ['NotCPU', 'not-cpu'], ['SiteBound', 'site-bound'], ['DeskRetired', 'desk-retired']]) assert.equal(explainSwitchOn(err(n)).state, st, n);
  assert.equal(explainSwitchOn(abi.decodeRevert('0xdeadbeef')).state, 'switch-failed');
});

// ------------------------------------------------------------------ review round 2

const SENT_TOPICS = [abi.TOPIC.Sent[0], SITE, '0x' + w('0xd09abd74ca548c7a0de26e20125f35605ff35517'), abi.ZERO32];
const sentBody = (n) => 'ab'.repeat(n).padEnd(Math.ceil(n / 32) * 64, '0');
const sentLog = (len, n, off = 96n, first = 1n) => ({ topics: SENT_TOPICS, data: '0x' + w(first) + w(2n) + w(off) + w(BigInt(len)) + sentBody(n) });

// two refusals, each with a mutant in page-mutant.sh: the declared payload length (16,001-byte case) and the data size
// (2 MiB case)
test('a Sent log with a declared 16,001-byte payload is refused (hub limit 16,000)', () => {
  assert.equal(abi.MAX_SENT_PAYLOAD, MAX_PAYLOAD, 'the page limit for a logged payload differs from the sealing limit');
  assert.equal(abi.decodeSent(sentLog(16000, 16000)).payload.length, 16000, 'a payload at the limit no longer decodes');
  assert.throws(() => abi.decodeSent(sentLog(16001, 16001)), /limit/, 'a 16,001-byte payload was decoded');
  // offset 0 points the length at the first word (16,001), and the data stays at the size limit (4 words + 16,000
  // bytes), so the data-size refusal does not see it: the declared length alone must refuse it
  const inside = sentLog(0, 16000, 0n, 16001n);
  assert.equal(inside.data.length, 2 + 2 * (32 * 4 + 16000));
  assert.throws(() => abi.decodeSent(inside), /payload of 16001 bytes is over the hub limit/, 'a declared 16,001-byte payload inside data at the size limit was decoded');
});

test('a Sent log with 2 MiB of data is refused on its size before it is decoded', () => {
  // a real 2 MiB answer that declares a 1-byte payload: refused on its size, before its words are split or a buffer is built
  const t0 = Date.now();
  assert.throws(() => abi.decodeSent(sentLog(1, 2 * 1024 * 1024)), /data over the hub limit/, 'a Sent log with 2 MiB of data was decoded');
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  assert.throws(() => abi.decodeSent(sentLog(1, 16001)), /data over the hub limit/, 'a Sent log one word over the size limit was decoded');
});

test('a Sent log with a bad payload offset or length is refused', () => {
  const topics = [abi.TOPIC.Sent[0], SITE, '0x' + w('0xd09abd74ca548c7a0de26e20125f35605ff35517'), abi.ZERO32];
  const mk = (off, len, words) => ({ topics, data: '0x' + w(1n) + w(2n) + w(off) + w(len) + '00'.repeat(32 * words) });
  assert.throws(() => abi.decodeSent(mk(33n, 1n, 1)), /offset/, 'an offset off the word grid was accepted');
  assert.throws(() => abi.decodeSent(mk(32n * 40n, 1n, 1)), /offset/, 'an offset past the data was accepted');
  assert.throws(() => abi.decodeSent(mk(96n, 33n, 1)), /past the data/, 'a length past the data was accepted');
  assert.equal(abi.decodeSent(mk(96n, 32n, 1)).payload.length, 32);
});

test('demo inbox copy speaks for notes sent from this page, not every note to the site', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../src/index.html', import.meta.url)), 'utf8');
  assert.ok(!/Every note to this demo site/.test(html), 'the page says every note to the demo site is sealed to the demo key');
  assert.match(html, /Notes sent from this page to this demo site are also sealed to a published demo key/);
});

test('copy rules catch an en dash, and a test label with banned words is refused', () => {
  assert.equal(copyProblems('a \u2013 b').length, 1, 'an en dash passed the copy rules');
  const r = buildWith((c) => { c.test = 'Official client only.'; });
  assert.notEqual(r.status, 0, 'a test label with banned words was accepted; it is shown as the page banner');
  assert.match(r.stderr, /test/);
  assert.equal(buildWith((c) => { c.test = 'Test build.'; }).status, 0, 'a plain test label was refused');
});

test('site endpoint from a container equals the sealing module endpoint', () => {
  for (const c of ['0xc96d31100fb12ff4a24630ea157053ae537eb79a', '0x7e4c8b3341e285c20f699e2d65212ac95a447ab5']) {
    assert.equal(abi.endpointFor(c, 196), toHex(sealEndpoint(c)), c);
  }
  // read on X Layer 2026-11-25: keyFor(0x10af..3c24, 4) and keyFor(0x10af..3c24, 999999) on both RPC hosts
  assert.equal(abi.endpointFor('0xC96D31100FB12FF4A24630EA157053AE537EB79A', 196), '0x0000000000000000000000c4c96d31100fb12ff4a24630ea157053ae537eb79a');
});

const okAnswer = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) });

test('rpc: a node the call fails over to is asked its chain again, even one checked before', async () => {
  const A = 'https://a.example', B = 'https://b.example';
  const st = { aDown: true, bDown: false, bChain: '0xc4' };
  const f = async (url, init) => {
    const m = JSON.parse(init.body).method;
    if ((url === A && st.aDown) || (url === B && st.bDown)) throw new TypeError('down');
    if (m === 'eth_chainId') return okAnswer(url === A ? '0xc4' : st.bChain);
    return okAnswer('0x2a');
  };
  const rpc = createRpc([A, B], { fetchImpl: f, chainId: '0xc4' });
  assert.equal(await rpc.call('eth_call', []), '0x2a'); // A down: B is checked and read
  st.aDown = false;
  st.bDown = true;
  assert.equal(await rpc.call('eth_call', []), '0x2a'); // B down: A is checked and read; both are now checked
  st.aDown = true;
  st.bDown = false;
  st.bChain = '0x1'; // B comes back on another chain
  await assert.rejects(rpc.call('eth_call', []), (e) => e instanceof RpcDownError && /b\.example answers for chain 0x1/.test(e.message), 'node B was read without asking its chain again');
});

test('rpc: a node that times out or answers bad JSON moves on to the next', async () => {
  const A = 'https://a.example', B = 'https://b.example';
  const hang = async (url, init) => {
    if (url === A) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    return okAnswer('0xc4');
  };
  const t0 = Date.now();
  assert.equal(await createRpc([A, B], { fetchImpl: hang, timeoutMs: 50 }).call('eth_chainId'), '0xc4');
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  const bad = async (url) => (url === A ? { ok: true, status: 200, text: async () => '{"jsonrpc":' } : okAnswer('0xc4'));
  assert.equal(await createRpc([A, B], { fetchImpl: bad }).call('eth_chainId'), '0xc4');
  await assert.rejects(createRpc([A], { fetchImpl: bad }).call('eth_chainId'), RpcDownError);
});
