// Pure helpers for the owner console: function selectors computed from their signatures with keccak256, calldata for
// every console transaction (static words and dynamic bytes), EIP-55 checksums, the token id a tape-out receipt
// minted, the expected balance drop of a receipt, chunking of site files and the registry answers. No DOM, no network.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { word } from './abi.js';

const enc = new TextEncoder();
export const utf8 = (s) => enc.encode(String(s));

export function hexOf(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function bytesOf(hex) {
  if (typeof hex !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error('expected 0x hex with whole bytes');
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.substr(2 + 2 * i, 2), 16);
  return out;
}

export const keccakHex = (bytes) => '0x' + hexOf(keccak_256(bytes));
export const sha256Hex = (bytes) => hexOf(sha256(bytes));
export const sel = (signature) => keccakHex(utf8(signature)).slice(0, 10);

// name -> signature. Each selector is computed from its signature; the CI cross-check compares them with forge inspect
// of FrontDesk and of the interfaces in contracts/test/fork, and the registry and binding ones with the live dispatch.
export const SIG = {
  // transistors (ERC-1155 of the processor)
  NAND: 'NAND()',
  mintPrice: 'mintPrice()',
  protocolFee: 'protocolFee()',
  owed: 'owed(address)',
  balanceOf1155: 'balanceOf(address,uint256)',
  mint: 'mint(uint256,uint256)',
  // processor (ERC-721)
  transistors: 'transistors()',
  TAPEOUT_FEE: 'TAPEOUT_FEE()',
  tapeout: 'tapeout(bytes,uint32,uint32)',
  ownerOf: 'ownerOf(uint256)',
  balanceOf721: 'balanceOf(address)',
  safeTransferFrom: 'safeTransferFrom(address,address,uint256)',
  // container opener
  FEE: 'FEE()',
  open: 'open(address,uint256)',
  isOpened: 'isOpened(address,uint256)',
  // hub
  publishKey: 'publishKey(address,uint256,uint8,uint16,bytes32,uint64)',
  hubSend: 'send(address,uint256,bytes32,bytes32,bytes)',
  keyFor: 'keyFor(address,uint256)',
  accountOf: 'accountOf(address,uint256)',
  endpointOf: 'endpointOf(address)',
  inboxCount: 'inboxCount(bytes32)',
  inboxAt: 'inboxAt(bytes32,uint256)',
  circuitCodeLength: 'circuitCodeLength()',
  circuitCodePrefixLength: 'circuitCodePrefixLength()',
  circuitCodePrefix: 'circuitCodePrefix()',
  // desk
  owner: 'owner()',
  hub: 'hub()',
  deskCircuits: 'deskCircuits()',
  deskTokenId: 'deskTokenId()',
  deskShareBps: 'deskShareBps()',
  minPostage: 'minPostage()',
  rateInterval: 'rateInterval()',
  deskCodeLength: 'circuitCodeLength()',
  retired: 'retired()',
  deskContainer: 'deskContainer()',
  deskEndpoint: 'deskEndpoint()',
  switchOn: 'switchOn(address,uint256,uint256)',
  siteOf: 'siteOf(bytes32)',
  accepting: 'accepting(bytes32)',
  siteBalance: 'siteBalance(bytes32)',
  deskBalance: 'deskBalance()',
  deliveries: 'deliveries()',
  withdrawSite: 'withdrawSite(bytes32,address)',
  withdrawDesk: 'withdrawDesk(address)',
  // TapeOut factory and DomainBinding
  cpuAt: 'cpuAt(uint256)',
  bind: 'bind(string,address,uint256)',
  monthlyFee: 'monthlyFee()',
  isLive: 'isLive(string,address)',
  isContainerLive: 'isContainerLive(address)',
  containerPaidUntil: 'containerPaidUntil(address)',
  // SiteRegistry
  putFile: 'putFile(address,string,string,bytes32,bytes)',
  appendChunk: 'appendChunk(address,string,uint256,bytes)',
  fileInfo: 'fileInfo(address,string)',
  readRange: 'readRange(address,string,uint256,uint256)',
  canEdit: 'canEdit(address,address)',
  CHUNK_MAX: 'CHUNK_MAX()',
  CHUNKS_MAX: 'CHUNKS_MAX()',
};
export const SEL = Object.fromEntries(Object.entries(SIG).map(([k, s]) => [k, sel(s)]));

// event topics
export const TOPICS = {
  Transfer: keccakHex(utf8('Transfer(address,address,uint256)')),
  FileSet: keccakHex(utf8('FileSet(address,string,uint32,bytes32,string)')),
  SiteWithdrawn: keccakHex(utf8('SiteWithdrawn(bytes32,address,address,uint256)')),
  DeskWithdrawn: keccakHex(utf8('DeskWithdrawn(address,uint256)')),
};

// ------------------------------------------------------------------ calldata

/** The body of a dynamic bytes value: its length word, then the bytes padded to whole words. */
function dynBody(bytes) {
  return word(BigInt(bytes.length)) + hexOf(bytes).padEnd(Math.ceil(bytes.length / 32) * 64, '0');
}

/** ABI arguments. Each item is a static value (number, bigint, boolean, address or bytes32 hex) or a Uint8Array for
 *  a dynamic bytes or string argument. */
export function encodeArgs(items) {
  const headBytes = 32 * items.length;
  let head = '';
  let tail = '';
  for (const v of items) {
    if (v instanceof Uint8Array) {
      head += word(BigInt(headBytes + tail.length / 2));
      tail += dynBody(v);
    } else head += word(v);
  }
  return head + tail;
}

export function callData(name, ...items) {
  const s = SEL[name];
  if (!s) throw new Error('unknown function ' + name);
  return s + encodeArgs(items);
}

// one NAND of the two constants: opcode 0x00, a = 0, b = 0 (TAP-02 section 2); nIn 0, nOut 1, as the rehearsal
export const NETLIST = new Uint8Array(7);
export const XLAYER_CHAIN_BIT = 1n << 2n;

/** Constructor words of FrontDesk, in the constructor's order. */
export function deskArgs(a) {
  return encodeArgs([a.hub, a.owner, a.circuits, BigInt(a.tokenId), BigInt(a.shareBps), BigInt(a.minPostage), BigInt(a.rateInterval), BigInt(a.codeLength), BigInt(a.prefixLength), a.prefix]);
}

/** The consent message: a public TAP-10 payload (magic 0x5453, version 2, kind 0x00) followed by the JSON text. */
export function consentPayload(json) {
  const body = utf8(json);
  const out = new Uint8Array(4 + body.length);
  out.set([0x54, 0x53, 0x02, 0x00]);
  out.set(body, 4);
  return out;
}

// ------------------------------------------------------------------ addresses

/** EIP-55 checksum form of an address. */
export function checksum(address) {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('not an address');
  const low = address.slice(2).toLowerCase();
  const h = hexOf(keccak_256(utf8(low)));
  let out = '0x';
  for (let i = 0; i < 40; i++) out += Number.parseInt(h[i], 16) >= 8 ? low[i].toUpperCase() : low[i];
  return out;
}

/** An address the owner typed is used when it is written exactly in its checksummed form. */
export function checksummedOrNull(text) {
  const t = String(text ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return null;
  return checksum(t) === t ? t.toLowerCase() : null;
}

/** The address a contract creation sent by `account` at `nonce` makes: the last 20 bytes of keccak256(rlp([account,
 *  nonce])). The nonce in rlp: 0 is the empty string (0x80), 1 to 127 is that one byte, a larger one is its big-endian
 *  bytes after the prefix 0x80 plus their count. The list is always under 56 bytes, so its prefix is 0xc0 plus its
 *  length. The CI cross-check compares this with cast compute-address. */
export function createAddress(account, nonce) {
  if (typeof account !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(account)) throw new Error('not an address');
  let n = BigInt(nonce);
  if (n < 0n || n >= 1n << 64n) throw new Error('nonce out of range');
  const nb = [];
  while (n > 0n) {
    nb.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  const nonceRlp = nb.length === 0 ? [0x80] : nb.length === 1 && nb[0] < 0x80 ? nb : [0x80 + nb.length, ...nb];
  const body = [0x94, ...bytesOf(account.toLowerCase()), ...nonceRlp];
  return '0x' + hexOf(keccak_256(Uint8Array.from([0xc0 + body.length, ...body])).subarray(12));
}

// ------------------------------------------------------------------ receipts

const isHex = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v);
const big = (v, what) => {
  if (!isHex(v)) throw new Error(`receipt ${what} is not a hex number`);
  return BigInt(v);
};

export class FeeUnknown extends Error {
  constructor(message) {
    super(message);
    this.name = 'FeeUnknown';
  }
}

/** What the sender's balance must fall by for this receipt: the value sent, gasUsed x effectiveGasPrice, the OP Stack
 *  l1Fee when the receipt carries one (absent = 0), less what the transaction paid back to the sender. A field that is
 *  present and not readable, or an operator fee that is not zero, makes the fee unknown: the caller stops. */
export function expectedDrop(receipt, value, received = 0n) {
  const gas = big(receipt.gasUsed, 'gasUsed') * big(receipt.effectiveGasPrice, 'effectiveGasPrice');
  let l1 = 0n;
  if (receipt.l1Fee !== undefined && receipt.l1Fee !== null) {
    if (!isHex(receipt.l1Fee)) throw new FeeUnknown(`the receipt has an l1Fee that is not a hex number (${String(receipt.l1Fee).slice(0, 40)})`);
    l1 = BigInt(receipt.l1Fee);
  }
  for (const k of ['operatorFeeScalar', 'operatorFeeConstant']) {
    const v = receipt[k];
    if (v === undefined || v === null) continue;
    if (!isHex(v)) throw new FeeUnknown(`the receipt has a ${k} that is not a hex number`);
    if (BigInt(v) !== 0n) throw new FeeUnknown(`the receipt has a ${k} of ${BigInt(v)}, a fee this console does not compute`);
  }
  return { drop: BigInt(value) + gas + l1 - BigInt(received), gas, l1 };
}

/** Token ids an ERC-721 contract minted to `to` in this receipt (Transfer from the zero address). */
export function mintedTokenIds(receipt, contract, to) {
  const z = '0x' + '0'.repeat(64);
  const ids = [];
  for (const l of Array.isArray(receipt.logs) ? receipt.logs : []) {
    if (String(l.address).toLowerCase() !== contract.toLowerCase()) continue;
    const t = l.topics || [];
    if (t.length !== 4 || String(t[0]).toLowerCase() !== TOPICS.Transfer) continue;
    if (String(t[1]).toLowerCase() !== z) continue;
    if (String(t[2]).toLowerCase() !== '0x' + word(to)) continue;
    ids.push(BigInt(t[3]));
  }
  return ids;
}

/** The amount of a withdrawal event (SiteWithdrawn or DeskWithdrawn) the desk logged in this receipt, or null. */
export function withdrawnAmount(receipt, desk, topic) {
  let found = null;
  for (const l of Array.isArray(receipt.logs) ? receipt.logs : []) {
    if (String(l.address).toLowerCase() !== desk.toLowerCase()) continue;
    if (!l.topics || String(l.topics[0]).toLowerCase() !== topic) continue;
    if (found !== null) throw new Error('two withdrawal records in one receipt');
    const h = String(l.data).slice(2);
    if (h.length < 64 || h.length % 64 !== 0) throw new Error('withdrawal record data is not whole words');
    found = BigInt('0x' + h.slice(-64)); // amount is the last data word of both events
  }
  return found;
}

// ------------------------------------------------------------------ site files

export const CHUNK = 24000;
export const CHUNKS_MAX = 350;
export const SEGMENT = 98304; // the kernel's readRange segment

export function chunksOf(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += CHUNK) out.push(bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  return out;
}

/** fileInfo(address,string) answer: size, (string offset), sha256, updatedAt, chunkCount, then the content type. */
export function decodeFileInfo(hex) {
  const b = bytesOf(hex);
  if (b.length < 32 * 5) throw new Error(`fileInfo answer of ${b.length} bytes`);
  const wordAt = (i) => BigInt('0x' + hexOf(b.subarray(32 * i, 32 * i + 32)));
  const ct = dynAt(b, 1);
  return { size: wordAt(0), sha256: hexOf(b.subarray(64, 96)), updatedAt: wordAt(3), chunkCount: wordAt(4), contentType: new TextDecoder().decode(ct) };
}

/** The bytes argument at head word `at` of an ABI answer, with every offset and length checked against the answer. */
export function dynAt(b, at = 0) {
  if (b.length < 32 * at + 32) throw new Error(`answer of ${b.length} bytes has no word ${at}`);
  const o = Number(BigInt('0x' + hexOf(b.subarray(32 * at, 32 * at + 32))));
  if (!Number.isSafeInteger(o) || o + 32 > b.length) throw new Error(`bytes offset ${o} runs past the answer`);
  const n = Number(BigInt('0x' + hexOf(b.subarray(o, o + 32))));
  if (!Number.isSafeInteger(n) || o + 32 + n > b.length) throw new Error(`bytes length ${n} runs past the answer`);
  return b.subarray(o + 32, o + 32 + n);
}

/** The site name the gateway serves: token, area 2 (X Layer), the processor's factory index. */
export const siteName = (tokenId, cpuIndex) => `${BigInt(tokenId)}.2.${BigInt(cpuIndex)}.tape`;
