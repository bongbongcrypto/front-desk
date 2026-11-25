// Checks the shipped bytes, not the source tree: unpacks the code block of a built page exactly as the page's loader
// does, writes each module to a temp folder, and runs the TAP-10 vectors and a cross-open with the pinned TapeKit
// reference module against the shipped sealing code (comment stripping included).
//   DIST=web/dist/index.html node --test web/test/bundle.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.env.DIST ?? path.join(here, '..', 'dist', 'index.html'));
const tapekit = process.env.TAPEKIT_DIR ?? path.join(here, '..', '..', 'lib', 'tapekit');
const moduleDir = path.join(tapekit, 'send', 'module');

const html = fs.readFileSync(dist, 'utf8');
const b64 = /<script type="text\/plain" id="fd-code"[^>]*>([^<]*)<\/script>/.exec(html)?.[1];
const cfg = JSON.parse(/<script type="application\/json" id="fd-config">([^<]*)<\/script>/.exec(html)?.[1] ?? 'null');
const pack = JSON.parse(zlib.gunzipSync(Buffer.from(b64 ?? '', 'base64')).toString('utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-bundle-'));
const file = (id) => path.join(dir, `m${id}.mjs`);
for (const id of pack.order) {
  const src = pack.code[id].replace(/(["'])fd:(\d+)\1/g, (m, q, n) => {
    assert.ok(pack.order.indexOf(n) < pack.order.indexOf(id), `module ${n} must come before ${id}`);
    return q + './' + path.basename(file(n)) + q;
  });
  fs.writeFileSync(file(id), src);
}

test('the page carries its config and a complete module pack', () => {
  assert.equal(cfg.chainId, 196);
  assert.ok(/^0x[0-9a-f]{40}$/.test(cfg.hub));
  assert.equal(new Set(pack.order).size, Object.keys(pack.code).length);
  assert.equal(pack.order.at(-1), pack.entry, 'the entry module comes last');
  assert.equal(pack.names[pack.seal], 'web/seal.js');
  const names = Object.values(pack.names);
  for (const n of ['@noble/curves/ed25519.js', '@noble/ciphers/chacha.js', '@noble/hashes/sha3.js', 'web/src/app.js']) assert.ok(names.includes(n), n);
  assert.ok(!html.includes('—'), 'no em dash in the page');
});

test('every shipped module parses', () => {
  for (const id of pack.order) execFileSync(process.execPath, ['--check', file(id)], { stdio: 'pipe' });
});

test('shipped sealing code: TAP-10 vector byte for byte, and cross-open with the pinned reference module', async () => {
  const ours = await import(pathToFileURL(file(pack.seal)).href);
  const ref = await import(pathToFileURL(path.join(moduleDir, 'src', 'index.js')).href);
  const V = JSON.parse(fs.readFileSync(path.join(moduleDir, 'test', 'vectors.json'), 'utf8'));
  const s = V.sealed.input;
  const q = [s.ephemeralSecret, s.nonce, s.contentKey].map((h) => ours.fromHex(h));
  const random = (n) => {
    const v = q.shift();
    assert.equal(v.length, n);
    return v;
  };
  const recipients = s.recipientSecretKeys.map((k) => ours.publicKeyOf(ours.fromHex(k, 32)));
  const payload = ours.seal({ content: ours.fromHex(s.content), recipients, to: s.to, from: s.from, hub: s.hub, ref: s.ref, chainId: s.chainId, random });
  assert.equal(ours.toHex(payload), V.sealed.payload);

  // a desk-style note on chain 196 with two slots, opened by the reference module with each key
  const site = '0x0000000000000000000000c4c96d31100fb12ff4a24630ea157053ae537eb79a';
  const from = '0x0000000000000000000000c4d09abd74ca548c7a0de26e20125f35605ff35517';
  const secrets = ['a', 'b'].map((x) => new Uint8Array(32).fill(x.charCodeAt(0)));
  const content = ours.encodeNote({ body: ours.deskNoteBody({ visitor: '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc', reply: '', text: 'bundle check' }), ts: 1 });
  const p2 = ours.seal({ content, recipients: secrets.map(ours.publicKeyOf), to: site, from, hub: cfg.hub, ref: '0x' + '00'.repeat(32), chainId: 196 });
  for (const sk of secrets) {
    const o = ref.openPayload({ payload: p2, secretKey: sk, to: site, from, hub: cfg.hub, ref: '0x' + '00'.repeat(32), chainId: 196 });
    assert.equal(ours.toHex(o.content), ours.toHex(content));
    const back = ours.open({ payload: p2, secretKey: sk, to: site, from, hub: cfg.hub, ref: '0x' + '00'.repeat(32), chainId: 196 });
    assert.equal(ours.toHex(back.content), ours.toHex(content));
  }
});
