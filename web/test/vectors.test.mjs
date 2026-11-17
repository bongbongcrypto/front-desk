// Our sealing module against the pinned TapeKit reference module (send/module) and its TAP-10 vectors.
// CI checks out TapeKit at the pinned commit into lib/tapekit (ci/setup.sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { x25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import * as ours from '../seal.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tapekit = process.env.TAPEKIT_DIR ?? path.join(here, '..', '..', 'lib', 'tapekit');
const moduleDir = path.join(tapekit, 'send', 'module');
const ref = await import(pathToFileURL(path.join(moduleDir, 'src', 'index.js')).href);
const V = JSON.parse(fs.readFileSync(path.join(moduleDir, 'test', 'vectors.json'), 'utf8'));
const { fromHex, toHex } = ours;

const HUB = '0xe61a9c7213a6aa616c246a2b569e555b417b25ee';
const SITE = '0xc96d31100fb12ff4a24630ea157053ae537eb79a';
const DESK = '0xc0b4900262d0bc13f2c67c0fc4cf92c04e0ab814';
const seeded = (label) => sha256(new TextEncoder().encode(label));

function queue(...items) {
  const q = items.map((x) => (typeof x === 'string' ? fromHex(x) : x));
  return (n) => {
    const v = q.shift();
    assert.equal(v.length, n, 'random request order');
    return v;
  };
}

test('pinned reference module is the one checked out', () => {
  assert.equal(ref.FORMAT_VERSION, 2);
  assert.equal(ref.MAX_PAYLOAD, ours.MAX_PAYLOAD);
  assert.equal(ref.MAX_SLOTS, ours.MAX_SLOTS);
});

test('TAP-10 sealed vector: byte-identical payload (chain 56, two slots)', () => {
  const s = V.sealed;
  const recipients = s.input.recipientSecretKeys.map((k) => x25519.getPublicKey(fromHex(k, 32)));
  const payload = ours.seal({
    content: fromHex(s.input.content), recipients, to: s.input.to, from: s.input.from, hub: s.input.hub, ref: s.input.ref,
    chainId: s.input.chainId, random: queue(s.input.ephemeralSecret, s.input.nonce, s.input.contentKey),
  });
  assert.equal(toHex(payload), s.payload);
  assert.equal(payload.length, s.payloadLength);
  for (const k of s.input.recipientSecretKeys) {
    const r = ours.open({ payload, secretKey: fromHex(k, 32), to: s.input.to, from: s.input.from, hub: s.input.hub, ref: s.input.ref, chainId: s.input.chainId });
    assert.equal(toHex(r.content), s.input.content);
  }
});

test('TAP-10 public vector', () => {
  assert.equal(toHex(ours.encodePublic(fromHex(V.public.content))), V.public.payload);
});

test('TAP-10 content: our note encoding equals the vector content', () => {
  const s = V.sealed.input;
  const m = JSON.parse(s.contentText);
  assert.equal(toHex(ours.encodeNote({ subject: m.subject, body: m.body, ts: m.ts })), s.content);
});

test('TAP-10 opening status vectors', () => {
  for (const c of V.opening) {
    let got;
    try {
      ours.open({ payload: fromHex(c.payload), secretKey: fromHex(c.secretKey, 32), to: c.to, from: c.from, hub: c.hub, ref: c.ref, chainId: 56 });
      got = 'ok';
    } catch (e) {
      assert.ok(e instanceof ours.SealError, `${c.name}: ${e}`);
      got = e.code;
    }
    assert.equal(got, c.expect, c.name);
  }
});

test('TAP-10 rejected recipient keys', () => {
  for (const k of V.rejectedRecipientKeys) {
    assert.throws(() => ours.checkPublicKey(fromHex(k.key, 32)), (e) => e.code === 'bad-key', k.name);
    assert.throws(
      () => ours.seal({ content: new Uint8Array(1), recipients: [fromHex(k.key, 32)], to: SITE, from: DESK, hub: HUB }),
      (e) => e.code === 'bad-key',
      k.name,
    );
  }
});

// ------------------------------------------------------------------ X Layer (chain 196), the desk's real context

const site = seeded('front-desk/test/site-key');
const demo = seeded('front-desk/test/demo-key');
const sitePub = x25519.getPublicKey(site);
const demoPub = x25519.getPublicKey(demo);
const content = ours.encodeNote({ subject: 'Hello', body: ours.deskNoteBody({ visitor: '0x00000000000000000000000000000000000000aa', reply: '@someone', text: 'A note for the site.' }), ts: 1800000000000 });
const ctx = { to: SITE, from: DESK, hub: HUB, ref: '0x' + '00'.repeat(32), chainId: 196 };
const rnd = () => queue(seeded('e'), seeded('n').slice(0, 24), seeded('k'));

test('chain 196, two slots: our payload equals the reference payload byte for byte', () => {
  const a = ours.seal({ ...ctx, content, recipients: [sitePub, demoPub], random: rnd() });
  const b = ref.seal({ ...ctx, content, recipients: [sitePub, demoPub], random: rnd() });
  assert.equal(toHex(a), toHex(b));
});

test('chain 196: sealed by us, opened by the reference module (both slots) and decoded as TAP-10 content', () => {
  const payload = ours.seal({ ...ctx, content, recipients: [sitePub, demoPub] });
  for (const sk of [site, demo]) {
    const r = ref.openPayload({ ...ctx, payload, secretKey: sk });
    assert.equal(r.kind, 'sealed');
    assert.equal(toHex(r.content), toHex(content));
    const d = ref.decodeContent(r.content);
    assert.equal(d.kind, 'message');
    assert.equal(d.subject, 'Hello');
    assert.match(d.body, /^Front Desk note from 0x0{38}aa\nReply to: @someone\n\nA note for the site\.$/);
  }
});

test('chain 196: sealed by the reference module, opened by us', () => {
  const payload = ref.seal({ ...ctx, content, recipients: [demoPub, sitePub] });
  for (const sk of [site, demo]) assert.equal(toHex(ours.open({ ...ctx, payload, secretKey: sk }).content), toHex(content));
});

test('chain 196: the context binds every field (wrong from, to, ref, hub, chain all fail as damaged)', () => {
  const payload = ours.seal({ ...ctx, content, recipients: [sitePub] });
  const wrong = [
    { from: SITE },
    { to: DESK },
    { ref: '0x' + '01'.repeat(32) },
    { hub: '0x' + '11'.repeat(20) },
    { chainId: 56 },
  ];
  // sibling success first
  assert.equal(toHex(ref.openPayload({ ...ctx, payload, secretKey: site }).content), toHex(content));
  for (const w of wrong) {
    assert.throws(() => ref.openPayload({ ...ctx, ...w, payload, secretKey: site }), (e) => e.code === 'damaged', JSON.stringify(w));
    assert.throws(() => ours.open({ ...ctx, ...w, payload, secretKey: site }), (e) => e.code === 'damaged', JSON.stringify(w));
  }
  assert.throws(() => ours.open({ ...ctx, payload, secretKey: seeded('stranger') }), (e) => e.code === 'not-for-key');
});

test('endpoint and digest match the hub format', () => {
  const ep = ours.endpoint(SITE, 196);
  assert.equal(toHex(ep), '0x00000000' + '00000000000000c4' + SITE.slice(2));
  assert.equal(toHex(ours.endpoint(toHex(ep))), toHex(ep));
  assert.throws(() => ours.endpoint('0x01' + toHex(ep).slice(4)), (e) => e.code === 'bad-input');
  // keccak256(ref ‖ keccak256(payload)) for ref = 0 and payload 0x545302, computed independently
  const p = Uint8Array.of(0x54, 0x53, 0x02);
  assert.equal(ours.digestOf(new Uint8Array(32), p), '0x9f482e5ab6ed140b35bcd9f9f6f6b953aba149e8e598cd4b1746d3fe92e8da32');
  assert.equal(ours.digestOf('0x' + '00'.repeat(32), p), ours.digestOf(undefined, p));
});

test('limits: 1 to 16 keys, no duplicates, payload at most 16,000 bytes', () => {
  assert.throws(() => ours.seal({ ...ctx, content, recipients: [] }), (e) => e.code === 'bad-input');
  assert.throws(() => ours.seal({ ...ctx, content, recipients: [sitePub, sitePub] }), (e) => e.code === 'bad-input');
  const keys = Array.from({ length: 17 }, (_, i) => x25519.getPublicKey(seeded(`k${i}`)));
  ours.seal({ ...ctx, content, recipients: keys.slice(0, 16) }); // sibling success
  assert.throws(() => ours.seal({ ...ctx, content, recipients: keys }), (e) => e.code === 'bad-input');
  const overhead = 93 + 56 + 16;
  ours.seal({ ...ctx, content: new Uint8Array(16000 - overhead), recipients: [sitePub] }); // exactly at the limit
  assert.throws(() => ours.seal({ ...ctx, content: new Uint8Array(16001 - overhead), recipients: [sitePub] }), (e) => e.code === 'too-large');
});
