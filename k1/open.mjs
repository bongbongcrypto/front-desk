// K1 step 3: open the payload that the hub logged on the fork, with the PINNED TapeKit reference module.
// Fails (exit 1) if the delivery file is missing, the digest differs, the module cannot open it, or the text differs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tapekit = process.env.TAPEKIT_DIR ?? path.join(here, '..', 'lib', 'tapekit');
const mod = path.join(tapekit, 'send', 'module');
const ref = await import(pathToFileURL(path.join(mod, 'src', 'index.js')).href);
const { keccak_256 } = await import(pathToFileURL(path.join(mod, 'node_modules', '@noble', 'hashes', 'sha3.js')).href);
const { sha256 } = await import(pathToFileURL(path.join(mod, 'node_modules', '@noble', 'hashes', 'sha2.js')).href);

const fail = (msg) => {
  console.error(`K1 FAILED: ${msg}`);
  process.exit(1);
};
const deliveredPath = path.join(here, 'out', 'delivered.json');
if (!fs.existsSync(deliveredPath)) fail('k1/out/delivered.json is missing: the fork test did not deliver');
const d = JSON.parse(fs.readFileSync(deliveredPath, 'utf8'));
const s = JSON.parse(fs.readFileSync(path.join(here, 'out', 'sealed.json'), 'utf8'));
const cfg = JSON.parse(fs.readFileSync(path.join(here, 'config.json'), 'utf8'));
const lower = (x) => String(x).toLowerCase();

const payload = ref.hexToBytes(d.payload);
const digest = ref.bytesToHex(keccak_256(new Uint8Array([...ref.hexToBytes(d.ref, 32), ...keccak_256(payload)])));
if (lower(digest) !== lower(d.digest)) fail(`digest ${digest} differs from the inbox entry ${d.digest}`);
if (lower(d.payload) !== lower(s.payload)) fail('the logged payload differs from what the browser module sealed');
if (lower(d.fromContainer) !== lower(cfg.desk.container)) fail('inbox entry is not from the desk container');

const secretKey = sha256(new TextEncoder().encode('front-desk/k1/throwaway-site-key/v1'));
const ctx = { to: d.to, from: d.from, hub: d.hub, ref: d.ref, chainId: 196 };
let opened;
try {
  opened = ref.openPayload({ ...ctx, payload, secretKey });
} catch (e) {
  fail(`the reference module could not open the note: ${e.code} ${e.message}`);
}
if (opened.kind !== 'sealed') fail('payload was not sealed');
if (lower(ref.bytesToHex(opened.content)) !== lower(s.content)) fail('opened text differs from the sealed text');
const note = ref.decodeContent(opened.content);
if (note.kind !== 'message') fail('content is not a TAP-10 message');

// the reader's payer check (SPEC 7): the visitor claimed inside the sealed text must be the payer in the receipt
const claimed = /^Front Desk note from (0x[0-9a-f]{40})$/m.exec(note.body)?.[1];
if (!claimed) fail('the sealed text names no visitor');
if (lower(claimed) !== lower(d.payer)) fail(`claimed visitor ${claimed} differs from the receipt payer ${d.payer}`);

// negative controls: the same payload must not open with a wrong sender endpoint or a stranger's key
const expectCode = (fn, code, label) => {
  try {
    fn();
  } catch (e) {
    if (e.code === code) return;
    fail(`${label}: expected ${code}, got ${e.code}`);
  }
  fail(`${label}: opened, but must not`);
};
const wrongFrom = ref.bytesToHex(new Uint8Array([...ref.hexToBytes(d.to, 32)]));
expectCode(() => ref.openPayload({ ...ctx, from: wrongFrom, payload, secretKey }), 'damaged', 'wrong from');
expectCode(() => ref.openPayload({ ...ctx, payload, secretKey: sha256(new TextEncoder().encode('stranger')) }), 'not-for-key', 'stranger key');

const id = ref.messageId(196, d.hub, d.to, d.inboxIndex);
const lines = [
  '## K1 on a fork of X Layer mainnet: passed',
  '',
  `- fork block: ${d.forkBlock}`,
  `- desk (fork only): ${d.desk}, desk container (inbox from): ${d.fromContainer}`,
  `- site endpoint: ${d.to}, inbox index ${d.inboxIndex}`,
  `- payload: ${payload.length} bytes, digest ${d.digest}`,
  `- TAP-10 message id: ${id}`,
  `- submit gas (execution): ${d.submitGas}`,
  `- opened by TapeKit send/module at the pinned commit: subject "${note.subject}", ${note.body.length} characters`,
  `- claimed visitor in the sealed text = receipt payer: ${d.payer}`,
  '- negative controls: wrong from -> damaged, stranger key -> not-for-key; on the fork: copy -> DuplicateNote, stale key -> SiteKeyChanged',
];
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
