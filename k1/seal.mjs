// K1 step 1: seal a note with OUR browser module (web/seal.js) for the K1 fork run.
// The recipient key is a throwaway X25519 key derived from a public label: it protects nothing and holds nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../web/node_modules/@noble/hashes/sha2.js';
import { seal, encodeNote, deskNoteBody, endpoint, publicKeyOf, toHex, digestOf, fromHex } from '../web/seal.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(here, 'config.json'), 'utf8'));
export const throwawaySecret = () => sha256(new TextEncoder().encode('front-desk/k1/throwaway-site-key/v1'));

const content = encodeNote({
  subject: 'K1 fork note',
  // the visitor claimed in the sealed text is the wallet that pays in K1; the reader compares it with the receipt
  body: deskNoteBody({ visitor: cfg.visitor, reply: 'none', text: 'Sealed in the browser module, delivered by the desk, opened by the reference module.' }),
  ts: 1800000000000,
});
const recipientPublicKey = publicKeyOf(throwawaySecret());
const to = endpoint(cfg.site.container, cfg.chainId);
const from = endpoint(cfg.desk.container, cfg.chainId);
const payload = seal({ content, recipients: [recipientPublicKey], to: toHex(to), from: toHex(from), hub: cfg.hub, ref: cfg.ref, chainId: cfg.chainId });

const out = {
  chainId: cfg.chainId,
  hub: cfg.hub,
  to: toHex(to),
  from: toHex(from),
  ref: cfg.ref,
  visitor: cfg.visitor,
  recipientPublicKey: toHex(recipientPublicKey),
  content: toHex(content),
  payload: toHex(payload),
  digest: digestOf(fromHex(cfg.ref), payload),
};
fs.mkdirSync(path.join(here, 'out'), { recursive: true });
fs.writeFileSync(path.join(here, 'out', 'sealed.json'), JSON.stringify(out, null, 2));
console.log(`sealed ${payload.length} bytes to ${out.to} from ${out.from}; digest ${out.digest}`);
