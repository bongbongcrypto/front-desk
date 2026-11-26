// Unit tests of the owner console helpers (no network, no browser): selectors against values read from the live
// dispatch and from forge, calldata layout, EIP-55, the expected balance drop of a receipt (the l1Fee term with a fake
// receipt where it is above 0), token ids and withdrawals from receipt logs, file chunks and registry answers.
//   node --test web/test/console.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEL, TOPICS, callData, encodeArgs, deskArgs, consentPayload, checksum, checksummedOrNull, expectedDrop, FeeUnknown,
  mintedTokenIds, withdrawnAmount, chunksOf, CHUNK, decodeFileInfo, dynAt, bytesOf, hexOf, utf8, siteName, NETLIST,
  XLAYER_CHAIN_BIT, sha256Hex, createAddress,
} from '../src/console-abi.js';
import { classifyTx, fundedTo, historyComplete, historyRoles, lostToForget, rolesOf } from '../src/console-recognise.js';
import { word } from '../src/abi.js';
import { copyProblems } from '../build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const A = '0x10af08dc3a03076d6e58054392c357ba22873c24';
const B = '0x536add8f30f03b69f6fbf29d425a816a0dc50106';

test('selectors read from the live contracts and the TapeKit kernel', () => {
  // bind from the DomainBinding dispatch (11-26), fileInfo and readRange as web/test/publish.py, ERC-721 standard ones
  assert.equal(SEL.bind, '0x69e292ce');
  assert.equal(SEL.fileInfo, '0x6c609107');
  assert.equal(SEL.readRange, '0x15a4cae2');
  assert.equal(SEL.ownerOf, '0x6352211e');
  assert.equal(SEL.balanceOf721, '0x70a08231');
  assert.equal(SEL.safeTransferFrom, '0x42842e0e');
  assert.equal(SEL.balanceOf1155, '0x00fdd58e');
  assert.equal(TOPICS.Transfer, '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
  assert.equal(TOPICS.FileSet, '0x13b9b0f05b22c496a9d9a29e7041c56c04670dc98ab327448870f18eb07b6773');
  assert.equal(SEL.deskCodeLength, SEL.circuitCodeLength, 'the desk and the hub name the code rule getter the same way');
});

test('calldata: static words and dynamic bytes', () => {
  const name = utf8('4.2.12.tape');
  const d = callData('bind', name, A, 1n);
  assert.equal(d.slice(0, 10), '0x69e292ce');
  const body = d.slice(10);
  assert.equal(body.slice(0, 64), word(96n), 'string offset after three head words');
  assert.equal(body.slice(64, 128), word(A));
  assert.equal(body.slice(128, 192), word(1n));
  assert.equal(body.slice(192, 256), word(BigInt(name.length)));
  assert.equal(body.slice(256), hexOf(name).padEnd(64, '0'));
  // two dynamic arguments: the second offset counts the first one's body
  const two = encodeArgs([utf8('ab'), utf8('x'.repeat(33))]);
  assert.equal(two.slice(0, 64), word(64n));
  assert.equal(two.slice(64, 128), word(64n + 64n));
  assert.equal(two.length / 2, 64 + 64 + 32 + 64);
  // tape-out: the 7-byte netlist of one NAND, nIn 0, nOut 1
  const t = callData('tapeout', NETLIST, 0n, 1n).slice(10);
  assert.equal(t.slice(0, 64), word(96n));
  assert.equal(t.slice(192, 256), word(7n));
  assert.equal(t.slice(256), '0'.repeat(64));
  assert.equal(XLAYER_CHAIN_BIT, 4n);
});

test('desk constructor words are in the constructor order', () => {
  const w = deskArgs({ hub: A, owner: B, circuits: A, tokenId: 7n, shareBps: 2000, minPostage: 500000000000000n, rateInterval: 60, codeLength: 295, prefixLength: 242, prefix: '0x' + 'f5'.repeat(32) });
  assert.equal(w.length, 10 * 64);
  const at = (i) => w.slice(64 * i, 64 * i + 64);
  assert.equal(at(0), word(A));
  assert.equal(at(1), word(B));
  assert.equal(at(3), word(7n));
  assert.equal(at(4), word(2000n));
  assert.equal(at(5), word(500000000000000n));
  assert.equal(at(6), word(60n));
  assert.equal(at(7), word(295n));
  assert.equal(at(8), word(242n));
  assert.equal(at(9), 'f5'.repeat(32));
});

test('consent payload is a public TAP-10 message', () => {
  const p = consentPayload('{"v":1}');
  assert.deepEqual([...p.slice(0, 4)], [0x54, 0x53, 0x02, 0x00]);
  assert.equal(new TextDecoder().decode(p.slice(4)), '{"v":1}');
});

test('EIP-55 checksums (EIP vectors) and the visitor field', () => {
  for (const v of ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb']) {
    assert.equal(checksum(v.toLowerCase()), v);
    assert.equal(checksummedOrNull(v), v.toLowerCase());
    assert.equal(checksummedOrNull(v.toLowerCase()), null, 'an all-lowercase address is refused');
  }
  assert.equal(checksummedOrNull('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD'), null, 'one wrong case is refused');
  assert.equal(checksummedOrNull(''), null);
});

const receipt = (o) => ({ gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', ...o });

test('expected drop: value plus gasUsed x effectiveGasPrice, no l1Fee field', () => {
  const r = expectedDrop(receipt({}), 10n);
  assert.equal(r.gas, 21000n * 1000000000n);
  assert.equal(r.l1, 0n);
  assert.equal(r.drop, 10n + 21000n * 1000000000n);
  assert.equal(expectedDrop(receipt({ l1Fee: '0x0' }), 10n).drop, 10n + 21000n * 1000000000n);
});

test('l1Fee above 0 is in the expected drop', () => {
  const r = expectedDrop(receipt({ l1Fee: '0x2710', l1BaseFeeScalar: '0x0', daFootprintGasScalar: '0x190' }), 5n);
  assert.equal(r.l1, 10000n);
  assert.equal(r.drop, 5n + 21000n * 1000000000n + 10000n, 'the l1Fee of a fake receipt is part of the expected balance drop');
});

test('received amounts lower the expected drop, below zero for a withdrawal', () => {
  const r = expectedDrop(receipt({}), 0n, 10n ** 18n);
  assert.equal(r.drop, 21000n * 1000000000n - 10n ** 18n);
});

test('an unreadable l1Fee or a non-zero operator fee makes the fee unknown', () => {
  assert.throws(() => expectedDrop(receipt({ l1Fee: 'abc' }), 0n), FeeUnknown);
  assert.throws(() => expectedDrop(receipt({ operatorFeeScalar: '0x1' }), 0n), FeeUnknown);
  assert.throws(() => expectedDrop(receipt({ operatorFeeConstant: '0x5' }), 0n), FeeUnknown);
  assert.equal(expectedDrop(receipt({ operatorFeeScalar: '0x0', operatorFeeConstant: '0x0' }), 0n).drop, 21000n * 1000000000n);
  assert.throws(() => expectedDrop({ gasUsed: null, effectiveGasPrice: '0x1' }, 0n), /gasUsed/);
});

const pad = (a) => '0x' + word(a);
test('token ids minted to the owner from a tape-out receipt', () => {
  const log = (address, from, to, id) => ({ address, topics: [TOPICS.Transfer, pad(from), pad(to), pad(BigInt(id))], data: '0x' });
  const zero = '0x' + '0'.repeat(40);
  const r = { logs: [log(A, zero, B, 41), log(B, zero, B, 9), log(A, B, A, 3), { address: A, topics: [TOPICS.Transfer, pad(zero), pad(B)], data: '0x' + word(5n) }] };
  assert.deepEqual(mintedTokenIds(r, A, B), [41n], 'the processor mint to the owner, not another contract, a transfer or an ERC-20 shaped log');
  assert.deepEqual(mintedTokenIds({}, A, B), []);
});

test('withdrawal amount is the last data word of the desk record', () => {
  const t = '0x' + 'ab'.repeat(32);
  const r = { logs: [{ address: A, topics: [t, '0x' + '1'.repeat(64)], data: '0x' + word(B) + word(1234n) }, { address: B, topics: [t], data: '0x' + word(9n) }] };
  assert.equal(withdrawnAmount(r, A, t), 1234n);
  assert.equal(withdrawnAmount({ logs: [] }, A, t), null);
  assert.throws(() => withdrawnAmount({ logs: [r.logs[0], r.logs[0]] }, A, t), /two withdrawal records/);
});

test('file chunks and the registry answers', () => {
  const bytes = new Uint8Array(CHUNK * 2 + 5).map((_, i) => i & 0xff);
  const parts = chunksOf(bytes);
  assert.deepEqual(parts.map((p) => p.length), [CHUNK, CHUNK, 5]);
  const ct = utf8('text/html; charset=utf-8');
  const sha = sha256Hex(bytes);
  const info = '0x' + word(BigInt(bytes.length)) + word(160n) + sha + word(1700000000n) + word(3n) + word(BigInt(ct.length)) + hexOf(ct).padEnd(64, '0');
  const i = decodeFileInfo(info);
  assert.equal(i.size, BigInt(bytes.length));
  assert.equal(i.sha256, sha);
  assert.equal(i.chunkCount, 3n);
  assert.equal(i.contentType, 'text/html; charset=utf-8');
  assert.throws(() => dynAt(bytesOf('0x' + word(64n) + word(1000n)), 0), /runs past/);
  assert.equal(siteName(41n, 12), '41.2.12.tape');
});

test('console sources and config pass the copy rules', () => {
  for (const f of ['web/src/console.js', 'web/src/console-abi.js', 'web/src/console-recognise.js', 'web/src/console.html', 'web/console.config.json']) {
    assert.deepEqual(copyProblems(fs.readFileSync(path.join(ROOT, f), 'utf8')), [], f);
  }
});

// ------------------------------------------------------------------ round 3: recognition by the session facts

// the CREATE address keccak(rlp([sender, nonce]))[12:]: the four published vectors of this sender (nonces 0 to 3) and
// the RLP length edges, computed by a separate keccak reference; CI also checks it against cast compute-address
test('desk creation address vectors at the nonce length edges', () => {
  const S0 = '0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0';
  const want = {
    0: '0xcd234a471b72ba2f1ccf0a70fcaba648a5eecd8d', 1: '0x343c43a37d37dff08ae8c4a11544c718abb4fcf8',
    2: '0xf778b86fa74e846c4f0a1fbd1335fe81c00a0c91', 3: '0xfffd933a0bc612844eaf0c6fe3e5b8e9b6c1d19c',
    127: '0x06d9a77f5e4b311bae8d559db9cdb4df94104aa0', 128: '0x08e190dcb7b73f5fcdabb43e102215c83659a76d',
    255: '0x3ef7c1a519e4b4431e317d7839340e3139b03c65', 256: '0x3837c1ae70354f670550c746580199ac6a73cb0a',
    65536: '0xf666a819b370d38f44f2573464da3fba8479b917',
  };
  for (const [n, a] of Object.entries(want)) {
    assert.equal(createAddress(S0, BigInt(n)), a, `nonce ${n}`);
    assert.equal(createAddress('0x' + S0.slice(2).toUpperCase(), Number(n)), a, `nonce ${n}, upper case sender`);
  }
  assert.throws(() => createAddress('0x1234', 0n), /not an address/);
  assert.throws(() => createAddress(S0, -1n), /nonce out of range/);
});

const OP = '0x' + 'a1'.repeat(20);
const HUB = '0x' + 'a2'.repeat(20);
const BD = '0x' + 'a3'.repeat(20);
const RG = '0x' + 'a4'.repeat(20);
const TR = '0x' + 'a5'.repeat(20);
const P = '0x' + 'a6'.repeat(20);
const VIS = '0x' + 'b7'.repeat(20);
const F = {
  account: A, processor: P, opener: OP, hub: HUB, binding: BD, registry: RG, transistors: TR, nandId: 0n,
  creationCode: '0x6080604052', consent: '{"v":1}', floorWei: '500000000000000', cpuIndex: 12,
  desk: { shareBps: 2000, minPostageWei: '500000000000000', rateInterval: 60 },
  codeRule: { length: 295, prefixLength: 242, prefix: '0x' + 'f5'.repeat(32) },
};
const tx = (to, input, value = 0n) => ({ to, input, value: '0x' + value.toString(16) });
const DESK_ID = 41n;
const SITE_ID = 42n;

test('a bind with a fee above 0 is recognised', () => {
  const data = callData('bind', utf8(siteName(SITE_ID, 12)), B, 3n);
  const c = classifyTx(tx(BD, data, 10n ** 15n), F);
  assert.equal(c && c.kind, 'bind', 'a bind that paid a fee is the console bind');
  assert.equal(c.tid, SITE_ID);
  assert.equal(c.container, B);
  assert.equal(classifyTx(tx(BD, data, 0n), F).kind, 'bind', 'a bind with a fee of 0 too');
  assert.equal(classifyTx(tx(BD, callData('bind', utf8(siteName(SITE_ID, 13)), B, 3n), 0n), F), null, 'a name of another processor index is not');
  assert.equal(classifyTx(tx(OP, data, 0n), F), null, 'a bind to another contract is not');
});

test('the funding counts when it went to the visitor', () => {
  const c = classifyTx(tx(VIS, '0x', 1500000000000000n), F);
  assert.equal(c && c.kind, 'fund');
  assert.equal(classifyTx(tx(B, '0x', 7n), F).kind, 'fund', 'the paid value is not compared');
  const txs = [{ ...c, ok: true }];
  assert.equal(fundedTo(txs, VIS), true, 'a funding to the visitor is step 12');
  assert.equal(fundedTo(txs, '0x' + 'c3'.repeat(20)), false, 'a funding to another address is not step 12');
  assert.equal(fundedTo(txs, null), false, 'no visitor in the field, no step 12');
  assert.equal(fundedTo([{ ...c, ok: false }], VIS), false, 'a failed funding is not step 12');
});

test('the deploy is recognised with its desk circuit and refused for another owner', () => {
  const args = (owner) => deskArgs({ hub: HUB, owner, circuits: P, tokenId: DESK_ID, shareBps: 2000, minPostage: '500000000000000', rateInterval: 60, codeLength: 295, prefixLength: 242, prefix: F.codeRule.prefix });
  const c = classifyTx({ to: null, input: F.creationCode + args(A), value: '0x0' }, F);
  assert.equal(c && c.kind, 'deploy');
  assert.equal(c.tid, DESK_ID, 'the desk circuit is word 3 of the constructor');
  assert.equal(classifyTx({ to: null, input: F.creationCode + args(B), value: '0x0' }, F), null, 'a desk for another owner is not this console deploy');
  assert.equal(classifyTx({ to: null, input: '0x6080604053' + args(A), value: '0x0' }, F), null, 'another creation code is not');
});

// a history of the console's steps 1 to 12 and two later ones, nonces 0 to 12 (round 6: step 1 buys both NAND
// transistors, step 4 sends nothing); `cancelAt` puts a wallet cancel at that place; the desk is the creation address
// of the deploy's nonce
function history({ cancelAt = -1 } = {}) {
  const k = [['mint'], ['tapeout', DESK_ID], ['open', DESK_ID], ['tapeout', SITE_ID], ['open', SITE_ID], ['key', SITE_ID], ['deploy', DESK_ID], ['handover', DESK_ID], ['switch-on', SITE_ID], ['consent', SITE_ID], ['fund'], ['withdraw-site'], ['bind', SITE_ID]];
  if (cancelAt >= 0) k.splice(cancelAt, 0, ['cancel']);
  const txs = k.map(([kind, tid], i) => ({ kind, ok: true, nonce: BigInt(i), ...(tid === undefined ? {} : { tid }), ...(kind === 'mint' ? { units: 2n } : {}) }));
  const desk = createAddress(A, txs.find((t) => t.kind === 'deploy').nonce);
  for (const t of txs) {
    if (t.kind === 'handover') t.desk = desk;
    if (t.kind === 'switch-on' || t.kind === 'withdraw-site') t.to = desk;
    if (t.kind === 'fund') t.to = VIS;
  }
  return txs;
}

test('a history out of order or with an unrecognised transaction fixes no role', () => {
  const h = history();
  assert.equal(historyComplete(h, 13n, A), true, 'the console history in its order is complete');
  const swapped = h.map((t) => (t.kind === 'key' ? { ...t, nonce: 6n } : t.kind === 'deploy' ? { ...t, nonce: 5n } : t));
  assert.equal(historyComplete(swapped, 13n, A), false, 'a history out of order is not complete');
  const gap = h.map((t) => (t.nonce >= 5n ? { ...t, nonce: t.nonce + 1n } : t));
  assert.equal(historyComplete(gap, 14n, A), false, 'an unrecognised transaction between the steps leaves the history incomplete');
  assert.equal(historyComplete(h, 14n, A), false, 'a transaction outside the saved list leaves the history incomplete');
  const twin = h.map((t) => (t.kind === 'handover' ? { ...t, desk: '0x' + 'c3'.repeat(20) } : t));
  assert.equal(historyComplete(twin, 13n, A), false, 'a hand-over to another address than the deploy creates is not the console history');
  assert.equal(historyComplete(h, null, A), false, 'an unknown nonce is not complete');
});

// round 4 (E4): the count of saved transactions equals the account nonce, but one nonce is repeated or one is skipped;
// both sit after the deploy and its hand-over, so the desk checks cannot refuse them in place of the nonce check
test('an equal count with a repeated or a skipped nonce is not complete', () => {
  const h = history();
  const repeated = h.map((t) => (t.kind === 'bind' ? { ...t, nonce: 11n } : t));
  assert.equal(historyComplete(repeated, 13n, A), false, 'a repeated nonce with an equal count is not complete');
  const skipped = h.map((t) => (t.kind === 'bind' ? { ...t, nonce: 13n } : t));
  assert.equal(historyComplete(skipped, 13n, A), false, 'a skipped nonce with an equal count is not complete');
});

test('a wallet cancel closes the history', () => {
  const c = classifyTx(tx(A, '0x', 0n), F);
  assert.equal(c && c.kind, 'cancel', 'a self-transfer of 0 with empty calldata is a wallet cancel');
  assert.equal(classifyTx(tx(A, '0x', 1n), F), null, 'a self-transfer with a value is not a step');
  const h = history({ cancelAt: 5 });
  assert.equal(historyComplete(h, BigInt(h.length), A), true, 'a history with a wallet cancel in it is complete');
});

test('a lost hash is set aside once its nonce is used', () => {
  const [h1, h2, h3, h4] = ['01', '02', '03', '04'].map((b) => '0x' + b.repeat(32));
  const got = lostToForget([h1, h2, h3, h4], { [h1]: 'true', [h2]: 'true', [h3]: 'false', [h4]: 'true' }, '5', { [h1]: '4', [h2]: '5', [h3]: '1' });
  assert.deepEqual(got, [h1], 'a hash whose nonce is not used yet is kept');
});

// ------------------------------------------------------------------ round 5: tokens and openings by anyone

// brief section 3: an account that has sent nothing holds a complete history, so a NAND or a circuit someone sends it
// before step 1 locks nothing
test('an empty history on a fresh account is complete', () => {
  assert.equal(historyComplete([], 0n, A), true, 'no transaction sent and none saved is a complete history');
  assert.equal(historyComplete([], 1n, A), false, 'one transaction sent and none saved is not');
  const H = historyRoles([], 0n, A);
  assert.equal(H.desk, undefined, 'an empty history fixes no desk circuit');
  assert.deepEqual(rolesOf([], H, null), [], 'no tape-out, no role');
});

// the history with the opening of step 3 (place 2) or of step 6 (place 4) left out, or kept and marked failed
function withOpening(place, how) {
  const h = history();
  if (how === 'failed') return h.map((t, i) => (i === place ? { ...t, ok: false } : t));
  const out = h.filter((t, i) => i !== place).map((t, i) => ({ ...t, nonce: BigInt(i) }));
  const desk = createAddress(A, out.find((t) => t.kind === 'deploy').nonce);
  for (const t of out) {
    if (t.kind === 'handover') t.desk = desk;
    if (t.kind === 'switch-on' || t.kind === 'withdraw-site') t.to = desk;
  }
  return out;
}
const reports = (...ids) => (id) => ids.includes(id);

// brief section 3 (round 5, row T3): an opening every answering node reports stands in for step 3 or step 6, whoever
// paid for it, and an absent or failed opening never changes which circuit gets the desk role
test('an absent or failed opening never changes the desk role', () => {
  const own = historyRoles(history(), 13n, A);
  assert.deepEqual([own.complete, own.desk, own.site], [true, DESK_ID, SITE_ID], 'the console history with its own openings');
  for (const [place, id, step] of [[2, DESK_ID, 3], [4, SITE_ID, 6]]) {
    const absent = withOpening(place);
    const n = BigInt(absent.length);
    const H = historyRoles(absent, n, A, reports(id));
    assert.deepEqual([H.complete, H.desk, H.site], [true, DESK_ID, SITE_ID], `step ${step} opened by someone else: complete, desk and site circuits as with the own opening`);
    assert.deepEqual(rolesOf([DESK_ID, SITE_ID], H, null), [DESK_ID, SITE_ID], `step ${step} opened by someone else: the roles of the two tape-outs`);
    const failed = withOpening(place, 'failed');
    const F2 = historyRoles(failed, 13n, A, reports(id));
    assert.deepEqual([F2.complete, F2.desk, F2.site], [true, DESK_ID, SITE_ID], `step ${step}: the own opening failed and someone else opened: the same roles`);
    assert.equal(historyComplete(absent, n, A), false, `step ${step} absent and no node reports the opening: an absent opening that no node reports stands in for nothing`);
    assert.equal(historyComplete(failed, 13n, A), false, `step ${step} failed and no node reports the opening: an absent opening that no node reports stands in for nothing`);
  }
  // the purchase and the desk tape-out, the desk container opened by someone else, then the site tape-out
  const early = withOpening(2).slice(0, 3);
  const E = historyRoles(early, 3n, A, reports(DESK_ID));
  assert.deepEqual([E.complete, E.desk, E.site], [true, DESK_ID, SITE_ID], 'the desk tape-out, its opening by someone else, then the site tape-out: the roles of the two tape-outs');
  assert.deepEqual(rolesOf([DESK_ID], historyRoles(early.slice(0, 2), 2n, A), null), [DESK_ID], 'the one tape-out of a complete history gets the desk role');
  // an opening of the other circuit does not stand in, and then no circuit gets a role from the history
  const other = historyRoles(early, 3n, A, reports(SITE_ID));
  assert.equal(other.complete, false, 'an opening of another circuit does not stand in for step 3');
  assert.deepEqual(rolesOf([DESK_ID], other, null), [], 'with that history the one tape-out gets no role');
});

// brief section 9 item 4 (the reviewed rebuild): recognition reads no implementation pin, so a build with a new pin of
// the hub, DomainBinding or SiteRegistry recognises the session 1 transactions the same way
test('recognition is the same with a changed implementation pin', () => {
  const pins = (b) => ({ hubImplementation: '0x' + b.repeat(20), bindingImplementation: '0x' + b.repeat(20), registryImplementation: '0x' + b.repeat(20) });
  const F1 = { ...F, ...pins('c1') };
  const F2 = { ...F, ...pins('c2') };
  const desk = createAddress(A, 6n);
  const ep = '0x' + 'e5'.repeat(32);
  const deploy = F.creationCode + deskArgs({ hub: HUB, owner: A, circuits: P, tokenId: DESK_ID, shareBps: 2000, minPostage: '500000000000000', rateInterval: 60, codeLength: 295, prefixLength: 242, prefix: F.codeRule.prefix });
  const steps = [
    ['mint', tx(TR, callData('mint', 0n, 2n), 680000000000000n)],
    ['tapeout', tx(P, callData('tapeout', NETLIST, 0n, 1n), 1300000000000000n)],
    ['open', tx(OP, callData('open', P, DESK_ID), 80000000000000000n)],
    ['tapeout', tx(P, callData('tapeout', NETLIST, 0n, 1n), 1300000000000000n)],
    ['open', tx(OP, callData('open', P, SITE_ID), 80000000000000000n)],
    ['key', tx(HUB, callData('publishKey', P, SITE_ID, 1n, 0n, '0x' + '4b'.repeat(32), XLAYER_CHAIN_BIT))],
    ['deploy', { to: null, input: deploy, value: '0x0' }],
    ['handover', tx(P, callData('safeTransferFrom', A, desk, DESK_ID))],
    ['switch-on', tx(desk, callData('switchOn', P, SITE_ID, 500000000000000n))],
    ['consent', tx(HUB, callData('hubSend', P, SITE_ID, ep, '0x' + '0'.repeat(64), consentPayload(F.consent)))],
    ['fund', tx(VIS, '0x', 1500000000000000n)],
    ['withdraw-site', tx(desk, callData('withdrawSite', ep, A))],
    ['withdraw-desk', tx(desk, callData('withdrawDesk', A))],
    ['bind', tx(BD, callData('bind', utf8(siteName(SITE_ID, 12)), B, 1n))],
    ['file', tx(RG, callData('putFile', B, utf8('index.html'), utf8('text/html; charset=utf-8'), '0x' + 'ab'.repeat(32), utf8('<p>x</p>')))],
  ];
  const seen = [];
  for (const [kind, t] of steps) {
    const c1 = classifyTx(t, F1);
    assert.deepEqual(classifyTx(t, F2), c1, `${kind}: recognised the same with a changed implementation pin`);
    assert.equal(c1 && c1.kind, kind, `${kind}: recognised as the console step`);
    // a tape-out's circuit comes from its receipt, not its calldata: the desk circuit, then the site circuit
    const tid = kind === 'tapeout' ? { tid: seen.some((s) => s.kind === 'tapeout') ? SITE_ID : DESK_ID } : {};
    seen.push({ ...c1, ...tid, ok: true, nonce: BigInt(seen.length) });
  }
  assert.equal(historyComplete(seen, BigInt(seen.length), A), true, 'the recognised session 1 steps make a complete history');
});

// ------------------------------------------------------------------ round 6: one purchase in step 1, withdrawals by share

// T11: step 1 buys both NAND transistors in one call, so the supply cap is checked once, before any spend; the units
// are kept, a purchase of one is still recognised (an older session shape, locked with its reason in the console), and
// the history holds one purchase before the two tape-outs
test('step 1 buys both NAND transistors in one purchase', () => {
  const two = classifyTx(tx(TR, callData('mint', 0n, 2n), 680000000000000n), F);
  assert.deepEqual(two && [two.kind, two.units], ['mint', 2n], 'a purchase of 2 NAND transistors is step 1 with its 2 units');
  const one = classifyTx(tx(TR, callData('mint', 0n, 1n), 670000000000000n), F);
  assert.deepEqual(one && [one.kind, one.units], ['mint', 1n], 'a purchase of 1 is recognised with its unit');
  assert.equal(classifyTx(tx(TR, callData('mint', 0n, 3n), 690000000000000n), F), null, 'a purchase of 3 is not a console step');
  assert.equal(classifyTx(tx(TR, callData('mint', 1n, 2n), 680000000000000n), F), null, 'a purchase of another transistor id is not');
  assert.equal(classifyTx(tx(OP, callData('mint', 0n, 2n), 680000000000000n), F), null, 'a purchase from another contract is not');
  const h = history();
  assert.equal(h.filter((t) => t.kind === 'mint').length, 1, 'the history fixture holds one purchase');
  const perCircuit = [{ kind: 'mint', ok: true, nonce: 0n, units: 1n }, { kind: 'tapeout', ok: true, nonce: 1n, tid: DESK_ID }, { kind: 'open', ok: true, nonce: 2n, tid: DESK_ID }, { kind: 'mint', ok: true, nonce: 3n, units: 1n }];
  assert.equal(historyComplete(perCircuit, 4n, A), false, 'a second purchase after step 3 is not in this build order');
});

// T13: any number of withdrawals after step 12, in any order with session 2, each to the desk of the history
test('withdrawals after step 12 come in any number and any order', () => {
  const h = history();
  const desk = h.find((t) => t.kind === 'handover').desk;
  const more = [['withdraw-desk'], ['file'], ['withdraw-site'], ['withdraw-desk'], ['bind', SITE_ID], ['withdraw-site']].map(([kind, tid], i) => ({
    kind, ok: true, nonce: BigInt(h.length + i), ...(tid === undefined ? {} : { tid }), ...(kind.startsWith('withdraw') ? { to: desk } : {}),
  }));
  const all = [...h, ...more];
  assert.equal(historyComplete(all, BigInt(all.length), A), true, 'withdrawals after step 12 in any number and any order are the console history');
  const elsewhere = all.map((t, i) => (i === all.length - 1 ? { ...t, to: '0x' + 'c3'.repeat(20) } : t));
  assert.equal(historyComplete(elsewhere, BigInt(all.length), A), false, 'a withdrawal from another desk is not');
});
