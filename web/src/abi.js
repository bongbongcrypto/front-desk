// Hand-written ABI for the Front Desk page: selectors as checked constants (web/test/page.test.mjs recomputes every
// one with keccak256, and CI compares them with forge inspect), calldata encoding, return and log decoding, revert
// decoding, and OKB amounts. Pure functions: no DOM, no network.

export const ZERO32 = '0x' + '0'.repeat(64);
export const WEI_PER_OKB = 10n ** 18n;
export const MAX_POSTAGE = WEI_PER_OKB; // FrontDesk.MAX_POSTAGE, 1 OKB
export const BPS = 10000n;
// the hub refuses a payload over 16,000 bytes (PayloadTooLarge), so a Sent log can hold no more; equal to seal.js MAX_PAYLOAD
export const MAX_SENT_PAYLOAD = 16000;
// Sent data: inboxIndex, outboxIndex, payload offset, payload length, then the payload padded to whole words
const MAX_SENT_DATA = 32 * 4 + MAX_SENT_PAYLOAD;

// selector -> signature. The test recomputes keccak256(signature)[0..4] for each entry.
export const FN = {
  // desk
  submit: ['0x44770354', 'submit(bytes32,bytes32,bytes,bytes32)'],
  accepting: ['0x4b1aee43', 'accepting(bytes32)'],
  siteOf: ['0x49926497', 'siteOf(bytes32)'],
  receiptOf: ['0x25e372e1', 'receiptOf(bytes32,uint256)'],
  deskEndpoint: ['0x114713dc', 'deskEndpoint()'],
  deskContainer: ['0xb437a05d', 'deskContainer()'],
  deskShareBps: ['0x68138dfd', 'deskShareBps()'],
  minPostage: ['0xa0e91141', 'minPostage()'],
  rateInterval: ['0x6139d4b4', 'rateInterval()'],
  retired: ['0x2eb38ae0', 'retired()'],
  deliveries: ['0x57ba48e9', 'deliveries()'],
  lastSentAt: ['0x8826ff30', 'lastSentAt(address)'],
  delivered: ['0xd9680412', 'delivered(bytes32,bytes32)'],
  hub: ['0x365a86fc', 'hub()'],
  switchOn: ['0xfa9cfa3b', 'switchOn(address,uint256,uint256)'],
  // hub
  keyFor: ['0x3145c6cb', 'keyFor(address,uint256)'],
  inboxCount: ['0x9343ecd9', 'inboxCount(bytes32)'],
  inboxAt: ['0x3e605450', 'inboxAt(bytes32,uint256)'],
  endpointOf: ['0x4b893642', 'endpointOf(address)'],
  // TapeOut factory and DomainBinding (site checker), TapeKit kernel at the pinned commit
  cpuAt: ['0x4bc7cbbd', 'cpuAt(uint256)'],
  isContainerLive: ['0xdcca979e', 'isContainerLive(address)'],
};

export const TOPIC = {
  Delivered: ['0x8c906f13ba5581de88379935b9586c73f74ac502fd4ca6cd13025d370c1202d7', 'Delivered(bytes32,uint256,address,bytes32,uint256,uint256,uint256)'],
  Sent: ['0xd75bb8082dd3ae8bb88682115ee1412a8e8051cc81d0e4c01dc3b06c0cf61020', 'Sent(bytes32,address,bytes32,uint256,uint256,bytes)'],
};

export const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

/** TapeSend endpoint of a container: uint32(0), uint64(chainId), then the 20-byte container (as seal.js endpoint). */
export function endpointFor(container, chainId) {
  const c = strip0x(container);
  if (c.length !== 40) throw new Error('endpointFor: need a 20-byte address');
  return '0x' + '0'.repeat(8) + BigInt(chainId).toString(16).padStart(16, '0') + c;
}

// ------------------------------------------------------------------ words

const HEX = /^0x[0-9a-fA-F]*$/;

function strip0x(h) {
  if (typeof h !== 'string' || !HEX.test(h)) throw new Error('expected 0x hex');
  return h.slice(2).toLowerCase();
}

export function word(v) {
  if (typeof v === 'bigint' || typeof v === 'number') {
    const n = BigInt(v);
    if (n < 0n || n >= 1n << 256n) throw new Error('uint256 out of range');
    return n.toString(16).padStart(64, '0');
  }
  if (typeof v === 'boolean') return word(v ? 1n : 0n);
  const h = strip0x(v);
  if (h.length === 40) return h.padStart(64, '0'); // address
  if (h.length === 64) return h; // bytes32
  throw new Error('word: need an address, a bytes32 or a number');
}

export function calldata(name, ...args) {
  const f = FN[name];
  if (!f) throw new Error('unknown function ' + name);
  return f[0] + args.map(word).join('');
}

function bytesToHexBody(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** submit(bytes32 site, bytes32 ref, bytes payload, bytes32 siteKey): head of 4 words, then the bytes tail. */
export function encodeSubmit(site, ref, payload, siteKey) {
  if (!(payload instanceof Uint8Array) || payload.length === 0) throw new Error('payload must be non-empty bytes');
  const len = payload.length;
  const padded = bytesToHexBody(payload).padEnd(Math.ceil(len / 32) * 64, '0');
  return FN.submit[0] + word(site) + word(ref) + word(128n) + word(siteKey) + word(BigInt(len)) + padded;
}

export function words(hex) {
  const h = strip0x(hex);
  if (h.length % 64 !== 0) throw new Error('return data is not whole words');
  const out = [];
  for (let i = 0; i < h.length; i += 64) out.push(h.slice(i, i + 64));
  return out;
}

const asUint = (w) => BigInt('0x' + w);
const asAddr = (w) => '0x' + w.slice(24);
const asB32 = (w) => '0x' + w;
const asBool = (w) => asUint(w) !== 0n;

function need(ws, n, what) {
  if (ws.length < n) throw new Error(`${what}: expected ${n} words, got ${ws.length}`);
  return ws;
}

export const decode = {
  uint: (hex) => asUint(need(words(hex), 1, 'uint')[0]),
  address: (hex) => asAddr(need(words(hex), 1, 'address')[0]),
  bytes32: (hex) => asB32(need(words(hex), 1, 'bytes32')[0]),
  bool: (hex) => asBool(need(words(hex), 1, 'bool')[0]),
  accepting(hex) {
    const w = need(words(hex), 3, 'accepting');
    return { ok: asBool(w[0]), floor: asUint(w[1]), key: asB32(w[2]) };
  },
  siteOf(hex) {
    const w = need(words(hex), 5, 'siteOf');
    return { circuits: asAddr(w[0]), floor: asUint(w[1]), tokenId: asUint(w[2]), holder: asAddr(w[3]), on: asBool(w[4]) };
  },
  receiptOf(hex) {
    const w = need(words(hex), 4, 'receiptOf');
    return { sender: asAddr(w[0]), at: asUint(w[1]), postage: asUint(w[2]), siteShare: asUint(w[3]) };
  },
  keyFor(hex) {
    const w = need(words(hex), 10, 'keyFor');
    return {
      container: asAddr(w[0]), endpoint: asB32(w[1]), opened: asBool(w[2]), current: asAddr(w[3]), suite: Number(asUint(w[4])),
      keyIndex: Number(asUint(w[5])), key: asB32(w[6]), usable: asBool(w[7]), version: Number(asUint(w[8])), chains: asUint(w[9]),
    };
  },
  inboxAt(hex) {
    const w = need(words(hex), 4, 'inboxAt');
    return { from: asAddr(w[0]), blockNumber: asUint(w[1]), timestamp: asUint(w[2]), digest: asB32(w[3]) };
  },
};

/** Delivered(bytes32 indexed site, uint256 indexed inboxIndex, address indexed sender, bytes32 ref, uint256 postage, uint256 siteShare, uint256 deskShare) */
export function decodeDelivered(log) {
  if (!log || !Array.isArray(log.topics) || log.topics.length !== 4 || log.topics[0].toLowerCase() !== TOPIC.Delivered[0]) return null;
  const w = need(words(log.data), 4, 'Delivered');
  return {
    site: log.topics[1].toLowerCase(), inboxIndex: asUint(strip0x(log.topics[2])), sender: asAddr(strip0x(log.topics[3])),
    ref: asB32(w[0]), postage: asUint(w[1]), siteShare: asUint(w[2]), deskShare: asUint(w[3]),
  };
}

/** Sent(bytes32 indexed to, address indexed from, bytes32 indexed ref, uint256 inboxIndex, uint256 outboxIndex, bytes payload) */
export function decodeSent(log) {
  if (!log || !Array.isArray(log.topics) || log.topics.length !== 4 || log.topics[0].toLowerCase() !== TOPIC.Sent[0]) return null;
  // the hub limit is applied before the data is split into words or any buffer is built
  if (typeof log.data !== 'string' || log.data.length > 2 + 2 * MAX_SENT_DATA) throw new Error(`Sent: data over the hub limit of ${MAX_SENT_PAYLOAD} payload bytes`);
  const h = strip0x(log.data);
  const w = words(log.data);
  need(w, 4, 'Sent');
  const off = Number(asUint(w[2]));
  if (off % 32 !== 0 || off / 32 >= w.length) throw new Error('Sent: bad payload offset');
  const len = Number(asUint(w[off / 32]));
  if (len > MAX_SENT_PAYLOAD) throw new Error(`Sent: payload of ${len} bytes is over the hub limit of ${MAX_SENT_PAYLOAD}`);
  const start = (off + 32) * 2;
  if (start + len * 2 > h.length) throw new Error('Sent: payload runs past the data');
  const payload = new Uint8Array(len);
  for (let i = 0; i < len; i++) payload[i] = Number.parseInt(h.substr(start + 2 * i, 2), 16);
  return {
    to: log.topics[1].toLowerCase(), from: asAddr(strip0x(log.topics[2])), ref: log.topics[3].toLowerCase(),
    inboxIndex: asUint(w[0]), outboxIndex: asUint(w[1]), payload,
  };
}

// ------------------------------------------------------------------ reverts

// selector -> [name, argument types]. Desk errors raised by submit and switchOn, the hub errors that
// pass through submit unchanged, and the two generic Solidity errors.
export const ERRORS = {
  '0xab143c06': ['Reentrancy', []],
  '0x5636f588': ['DeskRetired', []],
  '0x3e41fac0': ['DeskNotReady', []],
  '0xca5831d0': ['UnknownSite', []],
  '0x6e2791da': ['SiteOff', []],
  '0x86c1e06d': ['SiteHolderChanged', []],
  '0x8454142d': ['SiteKeyChanged', []],
  '0x847a709f': ['PostageTooLow', ['uint256', 'uint256']],
  '0xf37eca5d': ['PostageTooHigh', ['uint256', 'uint256']],
  '0xf015865e': ['RateLimited', ['uint256']],
  '0xddbcca0a': ['DuplicateNote', []],
  '0x59dde7f0': ['NotSiteHolder', []],
  '0x3cafa764': ['PostageBelowMinimum', ['uint256', 'uint256']],
  '0x24052e5e': ['SiteBound', []],
  '0x43bc5782': ['NoUsableKey', []],
  '0xd98d0ab4': ['BadEndpoint', []],
  '0x2e3f1f34': ['EmptyPayload', []],
  '0x04247564': ['PayloadTooLarge', ['uint256', 'uint256']],
  '0x2ffa540a': ['CircuitsChanged', []],
  '0x853f2907': ['NotCPU', []],
  '0x7623fb52': ['NotHolder', []],
  '0x06215c9b': ['RegistryFailed', []],
  '0x6d36408a': ['NotOpened', []],
  '0x12b9de4e': ['BoxFull', []],
  '0x7db3aba7': ['OutOfRange', []],
  '0x08c379a0': ['Error', ['string']],
  '0x4e487b71': ['Panic', ['uint256']],
};

export const ERROR_SIGNATURE = (name, types) => `${name}(${types.join(',')})`;

/** Decode revert data into { name, args, selector }. Unknown data gives name 'unknown', never a guess. */
export function decodeRevert(data) {
  if (typeof data !== 'string' || !HEX.test(data) || data.length < 10) return { name: 'unknown', args: [], selector: null, raw: data ?? null };
  const selector = data.slice(0, 10).toLowerCase();
  const e = ERRORS[selector];
  if (!e) return { name: 'unknown', args: [], selector, raw: data };
  const [name, types] = e;
  try {
    const w = words('0x' + data.slice(10));
    if (types[0] === 'string') {
      // offset and length are checked against the data before anything is built from them
      const offBytes = asUint(need(w, 1, name)[0]);
      if (offBytes % 32n !== 0n || offBytes / 32n >= BigInt(w.length)) throw new Error('bad string offset');
      const off = Number(offBytes / 32n);
      const lenBig = asUint(w[off]);
      if (lenBig > BigInt((w.length - off - 1) * 32)) throw new Error('string runs past the data');
      const len = Number(lenBig);
      const h = w.slice(off + 1).join('').slice(0, len * 2);
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = Number.parseInt(h.substr(2 * i, 2), 16);
      return { name, args: [new TextDecoder().decode(bytes)], selector, raw: data };
    }
    need(w, types.length, name);
    return { name, args: types.map((_, i) => asUint(w[i])), selector, raw: data };
  } catch {
    return { name: 'unknown', args: [], selector, raw: data };
  }
}

// ------------------------------------------------------------------ amounts

/** Exact decimal OKB text for a wei amount. No rounding: trailing zeros are cut, digits are never dropped. */
export function formatOkb(wei) {
  const n = BigInt(wei);
  if (n < 0n) throw new Error('negative amount');
  const whole = n / WEI_PER_OKB;
  const frac = (n % WEI_PER_OKB).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Exact decimal text of an integer amount with `decimals` places (gwei = 9). No rounding. */
export function formatUnits(n, decimals) {
  const v = BigInt(n);
  if (v < 0n) throw new Error('negative amount');
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${v / base}.${frac}` : `${v / base}`;
}

/** OKB text for a wei amount rounded UP to `decimals` places, for cost ceilings such as gas. */
export function formatOkbUp(wei, decimals) {
  const step = 10n ** BigInt(18 - decimals);
  const up = ((BigInt(wei) + step - 1n) / step) * step;
  return formatOkb(up);
}

/** Parse OKB text into wei exactly. Refuses more than 18 decimals instead of rounding. */
export function parseOkb(text) {
  const t = String(text).trim();
  const m = /^(\d{1,9})(?:\.(\d{1,18}))?$/.exec(t) ?? /^()\.(\d{1,18})$/.exec(t);
  if (!m) throw new Error('Write the postage as a number of OKB, for example 0.0005, with at most 18 decimals.');
  return BigInt(m[1] || '0') * WEI_PER_OKB + BigInt((m[2] ?? '').padEnd(18, '0') || '0');
}

/** The desk's split: deskShare = postage * bps / 10000 rounded down; the remainder goes to the site. */
export function split(postage, bps) {
  const p = BigInt(postage);
  const deskShare = (p * BigInt(bps)) / BPS;
  return { deskShare, siteShare: p - deskShare };
}

/** The receipt check: the digest the hub stored equals the digest the browser sealed (hex, case ignored). */
export function digestMatches(sealed, stored) {
  const ok = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);
  return ok(sealed) && ok(stored) && sealed.toLowerCase() === stored.toLowerCase();
}

export function toQuantity(n) {
  return '0x' + BigInt(n).toString(16);
}

/** Parse a TapeOut site name `token.area.processor`, with or without `.tape`. X Layer is area 2. */
export function parseSiteName(text) {
  const t = String(text ?? '').trim().toLowerCase();
  const m = /^(\d{1,20})\.(\d{1,6})\.(\d{1,9})(?:\.tape)?$/.exec(t);
  if (!m) return { ok: false, error: 'Write the site name as token.area.processor, for example 4.2.12 or 4.2.12.tape.' };
  const area = Number(m[2]);
  if (area !== 2) return { ok: false, error: `Area ${area} is not X Layer. This checker reads X Layer, area 2.` };
  const token = BigInt(m[1]);
  const cpu = BigInt(m[3]);
  return { ok: true, token, cpu, name: `${token}.2.${cpu}` };
}
