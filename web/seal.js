// Front Desk browser sealing: the TAP-10 v2 payload format (X25519, HKDF-SHA256, XChaCha20-Poly1305).
// Runs in the visitor's browser. Written for Front Desk on top of the audited @noble primitives; checked in CI
// byte for byte against the TapeKit reference module (send/module) and its published vectors.
import { x25519 } from '@noble/curves/ed25519.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { randomBytes } from '@noble/hashes/utils.js';

export const XLAYER_CHAIN_ID = 196;
export const MAX_PAYLOAD = 16000;
export const MAX_SLOTS = 16;
export const SUBJECT_MAX = 200;

const FORMAT = 0x02;
const KIND_PUBLIC = 0x00;
const KIND_SEALED = 0x01;
const HEAD = 93; // magic 2, version 1, kind 1, E 32, N 24, commitment 32, n 1
const SLOT = 56; // fingerprint 8, wrapped key 32 + tag 16
const TAG = 16;
const P25519 = (1n << 255n) - 19n;
const utf8 = (s) => new TextEncoder().encode(s);
const LABEL_CONTEXT = utf8('TAP-10/X/v2');
const LABEL_WRAP = utf8('TAP-10/wrap/v2');
const LABEL_COMMIT = utf8('TAP-10/commit/v2');
// Any fixed scalar works for the low-order test: clamping clears the cofactor, so a low-order point always gives zero.
const PROBE = sha256(utf8('front-desk/low-order-probe'));

export class SealError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SealError';
    this.code = code; // bad-input | bad-key | too-large | unsupported | damaged | not-for-key
  }
}

// ------------------------------------------------------------------ bytes

export function fromHex(hex, length) {
  if (typeof hex !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new SealError('bad-input', 'expected 0x hex');
  const out = new Uint8Array((hex.length - 2) >> 1);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.substr(2 + 2 * i, 2), 16);
  if (length !== undefined && out.length !== length) throw new SealError('bad-input', `expected ${length} bytes`);
  return out;
}

export function toHex(bytes) {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

function asBytes(v, length, name) {
  const b = typeof v === 'string' ? fromHex(v) : v;
  if (!(b instanceof Uint8Array) || b.length !== length) throw new SealError('bad-input', `${name} must be ${length} bytes`);
  return b;
}

// ------------------------------------------------------------------ endpoints and digests

/**
 * TapeSend endpoint: uint32(0) ‖ uint64(chainId) ‖ container (32 bytes).
 * A 20-byte address is placed on `chainId`; a 32-byte endpoint is checked and used as it is.
 */
export function endpoint(value, chainId = XLAYER_CHAIN_ID) {
  const b = typeof value === 'string' ? fromHex(value.toLowerCase()) : value;
  if (b.length === 32) {
    if (b[0] | b[1] | b[2] | b[3]) throw new SealError('bad-input', 'endpoint: top 4 bytes must be zero');
    if (b.subarray(4, 12).every((x) => x === 0)) throw new SealError('bad-input', 'endpoint: chain id is zero');
    if (b.subarray(12).every((x) => x === 0)) throw new SealError('bad-input', 'endpoint: container is zero');
    return b;
  }
  if (b.length !== 20) throw new SealError('bad-input', 'endpoint: need a 20-byte address or a 32-byte endpoint');
  const id = BigInt(chainId);
  if (id < 1n || id >= 1n << 64n) throw new SealError('bad-input', 'chain id out of range');
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) out[11 - i] = Number((id >> BigInt(8 * i)) & 0xffn);
  out.set(b, 12);
  return out;
}

/** The hub's digest of a note: keccak256(ref ‖ keccak256(payload)). */
export function digestOf(ref, payload) {
  return toHex(keccak_256(join(asBytes(ref ?? new Uint8Array(32), 32, 'ref'), keccak_256(payload))));
}

/** First 8 bytes of SHA-256 of an X25519 public key. */
export function fingerprint(publicKey) {
  return sha256(publicKey).slice(0, 8);
}

// ------------------------------------------------------------------ keys

function agree(secret, pub) {
  let s;
  try {
    s = x25519.getSharedSecret(secret, pub);
  } catch {
    throw new SealError('bad-key', 'X25519 agreement failed');
  }
  if (s.every((x) => x === 0)) throw new SealError('bad-key', 'X25519 gave an all-zero secret');
  return s;
}

/** Refuse keys that are not canonical (top bit set, u >= p) or of low order. */
export function checkPublicKey(pub) {
  if (!(pub instanceof Uint8Array) || pub.length !== 32) throw new SealError('bad-key', 'public key must be 32 bytes');
  if (pub[31] & 0x80) throw new SealError('bad-key', 'public key: top bit set');
  let u = 0n;
  for (let i = 31; i >= 0; i--) u = (u << 8n) | BigInt(pub[i]);
  if (u >= P25519) throw new SealError('bad-key', 'public key: not canonical');
  agree(PROBE, pub);
}

export function publicKeyOf(secretKey) {
  return x25519.getPublicKey(asBytes(secretKey, 32, 'secret key'));
}

// ------------------------------------------------------------------ format

function contextOf({ to, from, ref, hub, chainId = XLAYER_CHAIN_ID }) {
  const r = ref === undefined || ref === null ? new Uint8Array(32) : asBytes(ref, 32, 'ref');
  const h = typeof hub === 'string' ? fromHex(hub.toLowerCase(), 20) : asBytes(hub, 20, 'hub');
  return join(LABEL_CONTEXT, endpoint(to, chainId), endpoint(from, chainId), r, h);
}

const commit = (k) => sha256(join(LABEL_COMMIT, k));
const wrapKey = (shared, eph, recipient, ctx) => hkdf(sha256, shared, LABEL_WRAP, join(eph, recipient, ctx), 32);

/** A public (unsealed) note: anyone can read it. */
export function encodePublic(content) {
  const p = join(Uint8Array.of(0x54, 0x53, FORMAT, KIND_PUBLIC), content);
  if (p.length > MAX_PAYLOAD) throw new SealError('too-large', `payload is ${p.length} bytes, limit ${MAX_PAYLOAD}`);
  return p;
}

/**
 * Seal `content` to 1..16 X25519 keys.
 * @param {{content: Uint8Array, recipients: Uint8Array[], to: string, from: string, hub: string,
 *          ref?: string|Uint8Array, chainId?: number, random?: (n: number) => Uint8Array}} p
 *   `to` = the site's container or endpoint, `from` = the desk's container (never the desk contract).
 *   `random` exists only for test vectors.
 */
export function seal(p) {
  const rnd = p.random ?? randomBytes;
  const keys = p.recipients;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_SLOTS) throw new SealError('bad-input', `need 1 to ${MAX_SLOTS} keys`);
  keys.forEach((k, i) => {
    checkPublicKey(k);
    if (keys.slice(0, i).some((o) => same(o, k))) throw new SealError('bad-input', 'the same key twice');
  });
  const ctx = contextOf(p);
  const e = rnd(32);
  const eph = x25519.getPublicKey(e);
  const nonce = rnd(24);
  const k = rnd(32);
  const head = join(Uint8Array.of(0x54, 0x53, FORMAT, KIND_SEALED), eph, nonce, commit(k), Uint8Array.of(keys.length));
  const slots = join(
    ...keys.map((r) => {
      const kek = wrapKey(agree(e, r), eph, r, ctx);
      return join(fingerprint(r), xchacha20poly1305(kek, nonce, join(head, ctx)).encrypt(k));
    }),
  );
  const body = xchacha20poly1305(k, nonce, join(head, slots, ctx)).encrypt(p.content);
  const out = join(head, slots, body);
  if (out.length > MAX_PAYLOAD) throw new SealError('too-large', `payload is ${out.length} bytes, limit ${MAX_PAYLOAD}`);
  return out;
}

/**
 * Open a payload with one X25519 secret key.
 * @returns {{kind: 'public'|'sealed', content: Uint8Array}}
 */
export function open(p) {
  const b = p.payload;
  if (!(b instanceof Uint8Array) || b.length < 4 || b.length > MAX_PAYLOAD) throw new SealError('unsupported', 'not a payload');
  if (b[0] !== 0x54 || b[1] !== 0x53 || b[2] !== FORMAT) throw new SealError('unsupported', 'unknown magic or version');
  if (b[3] === KIND_PUBLIC) return { kind: 'public', content: b.slice(4) };
  if (b[3] !== KIND_SEALED) throw new SealError('unsupported', 'unknown kind');
  if (b.length < HEAD) throw new SealError('damaged', 'too short');
  const n = b[HEAD - 1];
  if (n < 1 || n > MAX_SLOTS || b.length < HEAD + n * SLOT + TAG) throw new SealError('damaged', 'bad slot count');
  const head = b.subarray(0, HEAD);
  const eph = b.subarray(4, 36);
  const nonce = b.subarray(36, 60);
  const commitment = b.subarray(60, 92);
  const slots = b.subarray(HEAD, HEAD + n * SLOT);
  try {
    checkPublicKey(eph);
  } catch {
    throw new SealError('damaged', 'ephemeral key is invalid');
  }
  if (!p.secretKey) throw new SealError('not-for-key', 'no secret key given');
  const ctx = contextOf(p);
  const mine = publicKeyOf(p.secretKey);
  const fp = fingerprint(mine);
  let shared = null;
  let k = null;
  let seen = false;
  for (let i = 0; i < n && !k; i++) {
    const s = slots.subarray(i * SLOT, (i + 1) * SLOT);
    if (!same(s.subarray(0, 8), fp)) continue;
    seen = true;
    shared ??= agree(p.secretKey, eph);
    try {
      const c = xchacha20poly1305(wrapKey(shared, eph, mine, ctx), nonce, join(head, ctx)).decrypt(s.subarray(8));
      if (same(commit(c), commitment)) k = c;
    } catch {
      // a slot with our fingerprint that does not open: try the next one
    }
  }
  if (!k) throw seen ? new SealError('damaged', 'a slot for this key did not open') : new SealError('not-for-key', 'no slot for this key');
  try {
    return { kind: 'sealed', content: xchacha20poly1305(k, nonce, join(head, slots, ctx)).decrypt(b.subarray(HEAD + n * SLOT)) };
  } catch {
    throw new SealError('damaged', 'content did not authenticate');
  }
}

// ------------------------------------------------------------------ content

/** TAP-10 section 6 message content, text only. */
export function encodeNote({ subject, body, ts }) {
  if (typeof body !== 'string') throw new SealError('bad-input', 'body must be text');
  const m = { v: 1, kind: 'message' };
  if (subject !== undefined && subject !== '') {
    if (typeof subject !== 'string' || [...subject].length > SUBJECT_MAX) throw new SealError('bad-input', `subject: text of at most ${SUBJECT_MAX} characters`);
    m.subject = subject;
  }
  m.body = body;
  if (ts !== undefined) {
    if (!Number.isSafeInteger(ts) || ts < 0) throw new SealError('bad-input', 'ts must be a non-negative integer');
    m.ts = ts;
  }
  return utf8(JSON.stringify(m));
}

/**
 * The body of a desk note. Every desk note reaches the site from the desk's container, so the visitor's address and
 * an optional reply contact travel inside the sealed text. The address is the visitor's claim; the desk's receipt
 * records who paid.
 */
export function deskNoteBody({ visitor, reply, text }) {
  const lines = [`Front Desk note from ${String(visitor).toLowerCase()}`];
  if (reply) lines.push(`Reply to: ${reply}`);
  lines.push('', String(text));
  return lines.join('\n');
}
