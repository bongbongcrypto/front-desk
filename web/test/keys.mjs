// Prints the X25519 public key for a public label: secret = sha256(label). Used for the throwaway site key of the
// page journey and for the published demo key. These keys protect nothing: anyone can derive them from the label.
//   node web/test/keys.mjs <label>
import { sha256 } from '@noble/hashes/sha2.js';
import { publicKeyOf, toHex } from '../seal.js';

const label = process.argv[2];
if (!label) {
  console.error('usage: node web/test/keys.mjs <label>');
  process.exit(1);
}
console.log(toHex(publicKeyOf(sha256(new TextEncoder().encode(label)))));
