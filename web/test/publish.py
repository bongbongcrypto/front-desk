#!/usr/bin/env python3
# Publishes the built page (mainnet config, web/dist/index.html) to DeWEB SiteRegistry on the anvil fork of X Layer as
# the impersonated K1 site holder, one transaction per 24,000-byte chunk (putFile, then appendChunk), reads it back the
# way the TapeKit kernel does (fileInfo, then readRange in 98,304-byte segments) and logs each transaction, its gas,
# the bytes, gas per byte and the cost. It fails unless the sha256 of the bytes read back equals the build's .sha256.
# Bite check: a decoy file whose declared hash is right but whose bytes differ by one must be caught by the same
# verify routine, then it is removed. The registry accepts any declared hash, so only the bytes read back count.
# Standard library only.
#   GitHub Actions, on the fork after the journeys:  python3 -I web/test/publish.py
#   read-only (no send path; eth_call only):          python3 -I web/test/publish.py --read-only <rpc url> <file>
# A second run on the same fork refuses before it sends: the page is there, so it would be a replacement.
import hashlib
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from decimal import ROUND_HALF_UP, Decimal

REG = '0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6'  # DeWEB SiteRegistry proxy on X Layer (TapeKit kernel config)
REG_IMPL = '0xa85c4143d1d4a77f54b8e4ecc9e6d1418afea45f'  # its ERC-1967 implementation, read 2026-11-25
IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
PATH = 'index.html'
CTYPE = 'text/html; charset=utf-8'
CHUNK = 24000
SEG = 98304  # the kernel's readRange segment
DECOY = 'publish-bite-check.txt'
MAINNET_PRICE = 20_000_000  # 0.02 gwei in wei, the X Layer gas price in the plan (eth_gasPrice read 20,000,001 on 11-25)
OUT = os.environ.get('PUBLISH_OUT', 'web/test/out/publish.json')
MAX_FILE = CHUNK * 350  # CHUNK_MAX x CHUNKS_MAX: the registry holds no larger file

# ------------------------------------------------------------------ keccak-256 (selectors are recomputed, not trusted)

_RC = [0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000, 0x000000000000808B,
       0x0000000080000001, 0x8000000080008081, 0x8000000000008009, 0x000000000000008A, 0x0000000000000088,
       0x0000000080008009, 0x000000008000000A, 0x000000008000808B, 0x800000000000008B, 0x8000000000008089,
       0x8000000000008003, 0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
       0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008]
_ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
_M = (1 << 64) - 1


def _rol(v, n):
    return ((v << n) | (v >> (64 - n))) & _M if n else v


def keccak256(data):
    rate = 136
    p = bytearray(data) + b'\x01'
    while len(p) % rate:
        p += b'\x00'
    p[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(p), rate):
        for i in range(rate // 8):
            a[i % 5][i // 5] ^= int.from_bytes(p[off + 8 * i:off + 8 * i + 8], 'little')
        for rc in _RC:
            c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
            d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
            a = [[a[x][y] ^ d[x] for y in range(5)] for x in range(5)]
            b = [[0] * 5 for _ in range(5)]
            for x in range(5):
                for y in range(5):
                    b[y][(2 * x + 3 * y) % 5] = _rol(a[x][y], _ROT[x][y])
            a = [[b[x][y] ^ (~b[(x + 1) % 5][y] & b[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
            a[0][0] ^= rc
    return b''.join(a[i % 5][i // 5].to_bytes(8, 'little') for i in range(4))


def sel(sig):
    return '0x' + keccak256(sig.encode()).hex()[:8]


assert keccak256(b'').hex() == 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', 'keccak self-test'
assert sel('transfer(address,uint256)') == '0xa9059cbb', 'keccak self-test'
# registry selectors, each also seen in the live implementation's dispatch on 2026-11-25
SEL = {}
for sig, live in [
    ('putFile(address,string,string,bytes32,bytes)', '0xfab2ed82'),
    ('appendChunk(address,string,uint256,bytes)', '0xe2b51347'),
    ('removeFile(address,string)', '0x0a9c1871'),
    ('fileInfo(address,string)', '0x6c609107'),
    ('readRange(address,string,uint256,uint256)', '0x15a4cae2'),
    ('pathCount(address)', '0xb554782b'),
    ('canEdit(address,address)', '0xbcfe519c'),
    ('CHUNK_MAX()', '0x9a8a305f'),
    ('CHUNKS_MAX()', '0x78d2df64'),
]:
    assert sel(sig) == live, f'{sig}: keccak gives {sel(sig)}, the live dispatch has {live}'
    SEL[sig.split('(')[0]] = live
FILESET = '0x' + keccak256(b'FileSet(address,string,uint32,bytes32,string)').hex()
assert FILESET == '0x13b9b0f05b22c496a9d9a29e7041c56c04670dc98ab327448870f18eb07b6773', 'FileSet topic'

# ------------------------------------------------------------------ ABI

def w(n):
    return format(n, '064x')


def ad(a):
    a = a.lower()
    assert a.startswith('0x') and len(a) == 42, f'bad address {a}'
    return a[2:].rjust(64, '0')


def dyn(b):
    return w(len(b)) + b.hex().ljust((len(b) + 31) // 32 * 64, '0')


def words(h):
    return [int(h[2 + 64 * i:2 + 64 * (i + 1)], 16) for i in range((len(h) - 2) // 64)]


def abi_bytes(h, at=0):
    b = bytes.fromhex(h[2:])
    if len(b) < 32 * at + 32:
        raise ValueError(f'answer of {len(b)} bytes has no word {at}')
    o = int.from_bytes(b[32 * at:32 * at + 32], 'big')
    if o + 32 > len(b):
        raise ValueError(f'bytes offset {o} runs past the answer of {len(b)} bytes')
    n = int.from_bytes(b[o:o + 32], 'big')
    if o + 32 + n > len(b):
        raise ValueError(f'bytes length {n} at offset {o} runs past the answer of {len(b)} bytes')
    return b[o + 32:o + 32 + n]


def put_file(box, path, ctype, sha_hex, data):
    p, t = dyn(path.encode()), dyn(ctype.encode())
    return (SEL['putFile'] + ad(box) + w(160) + w(160 + len(p) // 2) + sha_hex
            + w(160 + (len(p) + len(t)) // 2) + p + t + dyn(data))


def append_chunk(box, path, k, data):
    p = dyn(path.encode())
    return SEL['appendChunk'] + ad(box) + w(128) + w(k) + w(128 + len(p) // 2) + p + dyn(data)


def remove_file(box, path):
    return SEL['removeFile'] + ad(box) + w(64) + dyn(path.encode())


def file_info_call(box, path):
    return SEL['fileInfo'] + ad(box) + w(64) + dyn(path.encode())


def read_range_call(box, path, o, n):
    return SEL['readRange'] + ad(box) + w(128) + w(o) + w(n) + dyn(path.encode())

# ------------------------------------------------------------------ RPC

class Rpc:
    def __init__(self, url):
        self.url, self.id = url, 0
        self.may_send = False  # set only after the anvil checks in fork mode

    def __call__(self, method, params):
        if method == 'eth_sendTransaction':
            host = urllib.parse.urlparse(self.url).hostname
            if not self.may_send or host not in ('127.0.0.1', 'localhost'):
                raise SystemExit(f'refused: eth_sendTransaction to {host} (sends go to the local anvil fork only)')
        self.id += 1
        req = urllib.request.Request(self.url, data=json.dumps(
            {'jsonrpc': '2.0', 'id': self.id, 'method': method, 'params': params}).encode(),
            headers={'content-type': 'application/json', 'user-agent': 'rpc-client'})
        with urllib.request.urlopen(req, timeout=60) as r:
            j = json.load(r)
        if 'error' in j:
            raise RuntimeError(f'{method}: {json.dumps(j["error"])[:300]}')
        return j['result']

    def call(self, data, to=REG, frm=None):
        tx = {'to': to, 'data': data}
        if frm:
            tx['from'] = frm
        return self('eth_call', [tx, 'latest'])


def okb(wei):
    return f'{wei // 10**18}.{wei % 10**18:018d}'


def gwei(wei):
    return f'{wei // 10**9}.{wei % 10**9:09d}'


def log(line, rec=None):
    print(f'[publish] {line}', flush=True)
    if rec is not None:
        rec.setdefault('log', []).append(line)

# ------------------------------------------------------------------ the kernel's read, and the check

def verify(rpc, box, path, expect_len, expect_sha, expect_bytes=None, expect_chunks=None, ctype=CTYPE):
    """Read a file back like the TapeKit kernel and compare. Returns (problems, detail)."""
    h = rpc.call(file_info_call(box, path))
    iw = words(h)
    size, declared, updated, chunks = iw[0], format(iw[2], '064x'), iw[3], iw[4]
    ct = abi_bytes(h, 1).decode('utf-8', 'replace')
    problems = []
    if chunks == 0:
        return ['no such file (chunkCount 0)'], {'chunkCount': 0}
    # a size or chunk count other than the expected one is reported before any read: the node's number is not
    # read up to, and nothing over the registry's own limits is read at all
    if size != expect_len or size > MAX_FILE or chunks > 350:
        return [f'fileInfo.size {size} is not {expect_len}' if size != expect_len else f'fileInfo.size {size} is over {MAX_FILE}'], \
            {'size': size, 'chunkCount': chunks}
    if expect_chunks is not None and chunks != expect_chunks:
        problems.append(f'fileInfo.chunkCount {chunks} is not {expect_chunks}')
    if ct != ctype:
        problems.append(f'fileInfo.contentType {ct!r} is not {ctype!r}')
    parts = []
    for o in range(0, size, SEG):
        seg = abi_bytes(rpc.call(read_range_call(box, path, o, SEG)))
        want = min(SEG, size - o)
        if len(seg) != want:
            problems.append(f'readRange at {o} gave {len(seg)} bytes, not {want}')
        parts.append(seg)
    back = b''.join(parts)
    back_sha = hashlib.sha256(back).hexdigest()
    if len(back) != expect_len:
        problems.append(f'read back {len(back)} bytes, not {expect_len}')
    if back_sha != expect_sha:
        problems.append(f'sha256 of the bytes read back {back_sha} is not {expect_sha}')
    if expect_bytes is not None and back != expect_bytes:
        diff = next((i for i, (x, y) in enumerate(zip(back, expect_bytes)) if x != y), min(len(back), len(expect_bytes)))
        problems.append(f'bytes read back differ from the file at offset {diff}')
    return problems, {'size': size, 'declaredSha256': declared, 'updatedAt': updated, 'chunkCount': chunks,
                      'contentType': ct, 'segments': [len(p) for p in parts], 'readBackBytes': len(back),
                      'readBackSha256': back_sha}


def expected_gas(k, n_bytes):
    # fitted on X Layer mainnet receipts of 2026-11-25 (holder path, empty container): ~216.75 gas per byte
    if k == 0:
        return 1_501_129 + 216.75 * (n_bytes - 5_513)
    return 163_775 + 216.75 * n_bytes

# ------------------------------------------------------------------ read-only mode (eth_call only, nothing is sent)

def read_only(url, file_path):
    rpc = Rpc(url)  # may_send stays False: eth_sendTransaction is refused
    cfg = json.load(open('k1/config.json', encoding='utf-8'))
    box = cfg['site']['container']
    holder = '0x' + rpc.call('0x6352211e' + w(cfg['site']['tokenId']), to=cfg['site']['circuits'])[-40:]
    data = open(file_path, 'rb').read()
    sha = hashlib.sha256(data).hexdigest()
    log(f'read-only on {urllib.parse.urlparse(url).hostname}: site holder {holder}, container {box}')
    log(f'implementation {"0x" + rpc("eth_getStorageAt", [REG, IMPL_SLOT, "latest"])[-40:]}')
    log(f'CHUNK_MAX {words(rpc.call(SEL["CHUNK_MAX"]))[0]} CHUNKS_MAX {words(rpc.call(SEL["CHUNKS_MAX"]))[0]}')
    log(f'canEdit(holder) {words(rpc.call(SEL["canEdit"] + ad(box) + ad(holder)))[0]}, '
        f'pathCount {words(rpc.call(SEL["pathCount"] + ad(box)))[0]}')
    r = rpc.call(put_file(box, PATH, CTYPE, sha, data[:CHUNK]), frm=holder)
    log(f'putFile chunk 0 ({len(data[:CHUNK])} bytes) simulated from the holder: {r}')
    try:
        rpc.call(put_file(box, PATH, CTYPE, sha, data[:CHUNK]), frm='0x000000000000000000000000000000000000f00d')
        log('putFile from a stranger did NOT revert')
    except RuntimeError as e:
        log(f'putFile from a stranger: {e}')
    # the read-back on a live multi-segment file (11-25 publish, container 0xda8e, app.js, 119,913 bytes)
    live_box, live_holder = '0xda8e66fdaf3111fce53e8cbe0f7224ee500bec12', '0x44b50416759638987f91acc8269cbde3ac579db8'
    live_sha = '70148b8664f8d7ddd46eb11a906e1f7aa3dc97437367caeae0793f5fd30f743e'
    p, d = verify(rpc, live_box, 'app.js', 119913, live_sha, expect_chunks=5, ctype='text/javascript; charset=utf-8')
    log(f'live read-back app.js: problems {p}, segments {d.get("segments")}, sha {d.get("readBackSha256")}')
    p, d = verify(rpc, live_box, 'app.js', 119913, '00' * 32, expect_chunks=5, ctype='text/javascript; charset=utf-8')
    log(f'live read-back app.js against a wrong sha: problems {p}')
    r = rpc.call(append_chunk(live_box, 'app.js', 5, data[CHUNK:2 * CHUNK]), frm=live_holder)
    log(f'appendChunk 5 on the live app.js simulated from its holder: {r}')
    r = rpc.call(remove_file(live_box, 'config.json'), frm=live_holder)
    log(f'removeFile simulated from its holder: {r}')
    try:
        rpc('eth_sendTransaction', [{'from': holder, 'to': REG, 'data': '0x'}])
        log('send guard did NOT refuse')
    except SystemExit as e:
        log(f'send guard: {e}')

# ------------------------------------------------------------------ fork mode

def receipt(rpc, h):
    for _ in range(100):
        r = rpc('eth_getTransactionReceipt', [h])
        if r:
            return r
        time.sleep(0.1)
    raise RuntimeError(f'no receipt for {h}')


def send(rpc, frm, data):
    h = rpc('eth_sendTransaction', [{'from': frm, 'to': REG, 'data': data, 'value': '0x0'}])
    if not (isinstance(h, str) and len(h) == 66 and h.startswith('0x') and all(c in '0123456789abcdefABCDEF' for c in h[2:])):
        raise RuntimeError(f'the node returned no transaction hash: {str(h)[:80]}')
    r = receipt(rpc, h)
    # the receipt is used for its logs and gas when it is this transaction's, from this sender to the registry
    got = (str(r.get('transactionHash', '')).lower(), str(r.get('from', '')).lower(), str(r.get('to', '')).lower())
    if got != (h.lower(), frm.lower(), REG):
        raise RuntimeError(f'receipt for {h} names transaction {got[0]}, from {got[1]}, to {got[2]}')
    if r['status'] != '0x1':
        raise RuntimeError(f'transaction {h} reverted')
    return h, r


def fork(rec):
    url = os.environ.get('ANVIL', 'http://127.0.0.1:8545')
    rpc = Rpc(url)
    host = urllib.parse.urlparse(url).hostname
    client = rpc('web3_clientVersion', [])
    chain = rpc('eth_chainId', [])
    if host not in ('127.0.0.1', 'localhost') or not client.lower().startswith('anvil') or chain != '0xc4':
        raise RuntimeError(f'not the local anvil fork of X Layer: host {host}, client {client}, chain {chain}')
    rpc.may_send = True
    block0 = int(rpc('eth_blockNumber', []), 16)
    log(f'anvil fork ({client}) of chain 196 at {url}, block {block0}', rec)

    cfg = json.load(open('k1/config.json', encoding='utf-8'))
    fork_json = json.load(open('web/test/out/fork.json', encoding='utf-8'))
    box = cfg['site']['container'].lower()
    hub_box = '0x' + rpc.call(sel('accountOf(address,uint256)') + ad(cfg['site']['circuits']) + w(cfg['site']['tokenId']),
                              to=cfg['hub'])[-40:]
    holder = '0x' + rpc.call('0x6352211e' + w(cfg['site']['tokenId']), to=cfg['site']['circuits'])[-40:]
    if hub_box != box:
        raise RuntimeError(f'hub.accountOf(site) is {hub_box}, not k1/config.json site.container {box}')
    if holder != fork_json['siteHolder'].lower():
        raise RuntimeError(f'site holder on the fork is {holder}, not fork.json siteHolder {fork_json["siteHolder"]}')
    if rpc('eth_getCode', [holder, 'latest']) != '0x':
        raise RuntimeError(f'site holder {holder} has code')
    impl = '0x' + rpc('eth_getStorageAt', [REG, IMPL_SLOT, 'latest'])[-40:]
    if impl != REG_IMPL:
        raise RuntimeError(f'SiteRegistry implementation {impl} is not the pinned {REG_IMPL}')
    cmax, nmax = words(rpc.call(SEL['CHUNK_MAX']))[0], words(rpc.call(SEL['CHUNKS_MAX']))[0]
    if (cmax, nmax) != (CHUNK, 350):
        raise RuntimeError(f'CHUNK_MAX {cmax}, CHUNKS_MAX {nmax}')
    if words(rpc.call(SEL['canEdit'] + ad(box) + ad(holder)))[0] != 1:
        raise RuntimeError('canEdit(site container, holder) is false')
    paths0 = words(rpc.call(SEL['pathCount'] + ad(box)))[0]
    if paths0 != 0 or words(rpc.call(file_info_call(box, PATH)))[4] != 0:
        raise RuntimeError(f'site already has files on the fork (pathCount {paths0}): this would be a replacement')
    # the only state set here: the holder is impersonated again (fork-setup.sh already did, and funded it)
    rpc('anvil_impersonateAccount', [holder])
    log(f'site {fork_json.get("siteName")} container {box}, holder {holder} (plain account, impersonated on the fork; '
        f'no other state set: canEdit is true, no DomainBinding liveness or operator needed), registry {REG} '
        f'implementation {impl}, CHUNK_MAX {cmax}, CHUNKS_MAX {nmax}, pathCount 0', rec)

    file_path = os.environ.get('PAGE', 'web/dist/index.html')
    data = open(file_path, 'rb').read()
    sha = hashlib.sha256(data).hexdigest()
    sha_file = open(file_path + '.sha256', encoding='utf-8').read().split()[0]
    man = json.load(open(file_path + '.manifest.json', encoding='utf-8'))
    if sha_file != sha or man['sha256'] != sha or man['bytes'] != len(data):
        raise RuntimeError(f'{file_path} ({len(data)} bytes, {sha}) differs from its .sha256 {sha_file} or manifest')
    n = -(-len(data) // CHUNK)
    if not 0 < n <= nmax:
        raise RuntimeError(f'{n} chunks')
    rec.update(file=file_path, bytes=len(data), buildSha256=sha, txCount=n)
    log(f'file {file_path}: {len(data)} bytes, sha256 {sha} (equals its .sha256 and manifest), {n} chunks of '
        f'at most {CHUNK} bytes', rec)

    bal0 = int(rpc('eth_getBalance', [holder, 'latest']), 16)
    fork_price = int(rpc('eth_gasPrice', []), 16)
    txs = []
    for k in range(n):
        chunk = data[k * CHUNK:(k + 1) * CHUNK]
        cd = put_file(box, PATH, CTYPE, sha, chunk) if k == 0 else append_chunk(box, PATH, k, chunk)
        h, r = send(rpc, holder, cd)
        logs = [x for x in r['logs'] if x['address'].lower() == REG and x['topics'][0] == FILESET]
        if len(logs) != 1 or logs[0]['topics'][1] != '0x' + ad(box):
            raise RuntimeError(f'chunk {k}: {len(logs)} FileSet logs for the container')
        lw = words(logs[0]['data'])
        if lw[1] != min((k + 1) * CHUNK, len(data)) or format(lw[2], '064x') != sha:
            raise RuntimeError(f'chunk {k}: FileSet size {lw[1]}, hash {format(lw[2], "064x")}')
        t = {'k': k, 'fn': 'appendChunk' if k else 'putFile', 'tx': h, 'block': int(r['blockNumber'], 16),
             'dataBytes': len(chunk), 'inputBytes': (len(cd) - 2) // 2, 'gasUsed': int(r['gasUsed'], 16),
             'effectiveGasPrice': int(r['effectiveGasPrice'], 16)}
        t['expectedGas'] = round(expected_gas(k, len(chunk)))
        t['gapPct'] = round(100 * (t['gasUsed'] - t['expectedGas']) / t['expectedGas'], 3)
        txs.append(t)
        log(f'tx {k + 1}/{n} {t["fn"]}{"" if k == 0 else f" expectIndex {k}"}: {h} block {t["block"]}, data '
            f'{t["dataBytes"]} bytes, input {t["inputBytes"]} bytes, gasUsed {t["gasUsed"]} (model {t["expectedGas"]}, '
            f'gap {t["gapPct"]}%), status 0x1, FileSet size {lw[1]}', rec)
    bal1 = int(rpc('eth_getBalance', [holder, 'latest']), 16)
    total = sum(t['gasUsed'] for t in txs)
    fork_cost = sum(t['gasUsed'] * t['effectiveGasPrice'] for t in txs)
    if bal0 - bal1 != fork_cost:
        raise RuntimeError(f'holder balance fell by {bal0 - bal1} wei, not by gasUsed x effectiveGasPrice {fork_cost}')
    main_cost = total * MAINNET_PRICE
    per_byte = (Decimal(total) / Decimal(len(data))).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)
    prices = sorted({t['effectiveGasPrice'] for t in txs})
    rec.update(txs=txs, totalGas=total, gasPerByte=str(per_byte), forkEffectiveGasPricesWei=prices,
               forkEthGasPriceWei=fork_price, forkCostWei=fork_cost, forkCostOkb=okb(fork_cost),
               holderBalanceDropWei=bal0 - bal1, costAt002GweiWei=main_cost, costAt002GweiOkb=okb(main_cost))
    log(f'total: {n} transactions, {total} gas for {len(data)} bytes, {per_byte} gas per byte (rounded half up to '
        f'0.01), value 0 in each', rec)
    log(f'cost at the fork gas price (anvil, not X Layer; effectiveGasPrice {", ".join(gwei(p) for p in prices)} gwei, '
        f'eth_gasPrice {gwei(fork_price)} gwei): {okb(fork_cost)} OKB ({fork_cost} wei), equal to the drop in the '
        f'holder balance', rec)
    log(f'cost at 0.02 gwei (20,000,000 wei, X Layer): {okb(main_cost)} OKB ({main_cost} wei, exact)', rec)

    problems, d = verify(rpc, box, PATH, len(data), sha, expect_bytes=data, expect_chunks=n)
    last_ts = int(rpc('eth_getBlockByNumber', [hex(txs[-1]['block']), False])['timestamp'], 16)
    if d.get('updatedAt') != last_ts:
        problems.append(f'fileInfo.updatedAt {d.get("updatedAt")} is not the last chunk block time {last_ts}')
    if d.get('declaredSha256') != sha:
        problems.append(f'fileInfo.sha256 {d.get("declaredSha256")} is not the build sha256')
    paths = words(rpc.call(SEL['pathCount'] + ad(box)))[0]
    if paths != 1:
        problems.append(f'pathCount {paths}, not 1')
    rec.update(readBack=d, readBackSha256=d.get('readBackSha256'), equal=not problems, problems=problems)
    log(f'read-back: fileInfo size {d.get("size")}, chunkCount {d.get("chunkCount")}, contentType '
        f'{d.get("contentType")!r}, updatedAt {d.get("updatedAt")}, pathCount {paths}; readRange segments '
        f'{d.get("segments")}; read-back sha256 {d.get("readBackSha256")}', rec)
    log(f'read-back sha256 equals the build .sha256: {"yes" if not problems else "NO"}'
        + ('' if not problems else f' ({"; ".join(problems)})'), rec)
    if problems:
        raise RuntimeError('the page read back from the fork is not the build')

    # bite check: right declared hash, one wrong byte. The same verify routine must catch it on the bytes.
    want = data[:1000]
    bad = bytearray(want)
    bad[500] ^= 0x01
    want_sha = hashlib.sha256(want).hexdigest()
    h, r = send(rpc, holder, put_file(box, DECOY, 'text/plain; charset=utf-8', want_sha, bytes(bad)))
    p, d = verify(rpc, box, DECOY, len(want), want_sha, expect_bytes=want, expect_chunks=1, ctype='text/plain; charset=utf-8')
    caught = (d.get('declaredSha256') == want_sha and len(p) == 2 and p[0].startswith('sha256 of the bytes read back')
              and p[1] == 'bytes read back differ from the file at offset 500')
    h2, _ = send(rpc, holder, remove_file(box, DECOY))
    paths = words(rpc.call(SEL['pathCount'] + ad(box)))[0]
    p2, _ = verify(rpc, box, PATH, len(data), sha, expect_bytes=data, expect_chunks=n)
    rec.update(biteCheck={'putFile': h, 'removeFile': h2, 'problems': p, 'caught': caught, 'pathCountAfter': paths,
                          'pageStillVerifies': not p2})
    log(f'bite check: decoy {DECOY} ({h}) declares the right sha256 {want_sha[:16]}... with byte 500 flipped; '
        f'fileInfo.sha256 matches, verify reports: {"; ".join(p)} -> {"caught" if caught else "NOT CAUGHT"}; '
        f'removed ({h2}), pathCount {paths}, page still verifies: {"yes" if not p2 else "NO"}', rec)
    if not caught or paths != 1 or p2:
        raise RuntimeError('bite check failed')
    log(f'SiteRegistry publish on the fork: {n} transactions, {total} gas, read-back sha256 equals the build', rec)


def out_refused(out, page):
    """Why the record path is refused, or None. Checked before anything is read, sent or written."""
    real = os.path.realpath(out)
    if not real.endswith('.json'):
        return f'PUBLISH_OUT {out} is not a .json file'
    built = {os.path.realpath(page + x) for x in ('', '.sha256', '.manifest.json')}
    if real in built:
        return f'PUBLISH_OUT {out} is the page or its .sha256 or manifest'
    dirs = [os.path.realpath(os.path.join('web', 'test', 'out'))]
    if os.environ.get('RUNNER_TEMP'):
        dirs.append(os.path.realpath(os.environ['RUNNER_TEMP']))
    if not any(real.startswith(d + os.sep) for d in dirs):
        return f'PUBLISH_OUT {out} is outside web/test/out and $RUNNER_TEMP'
    return None


def main():
    if len(sys.argv) == 4 and sys.argv[1] == '--read-only':
        read_only(sys.argv[2], sys.argv[3])
        return
    if len(sys.argv) != 1:
        raise SystemExit('usage: publish.py | publish.py --read-only <rpc url> <file>')
    why = out_refused(OUT, os.environ.get('PAGE', 'web/dist/index.html'))
    if why:
        raise SystemExit(f'refused: {why}')
    rec = {'result': 'fail'}
    try:
        fork(rec)
        rec['result'] = 'pass'
    except Exception as e:  # the record is written before the step fails
        rec['error'] = str(e)
        log(f'FAILED: {e}', rec)
    finally:
        os.makedirs(os.path.dirname(OUT), exist_ok=True)
        with open(OUT, 'w', encoding='utf-8') as f:
            json.dump(rec, f, indent=2)
    sys.exit(0 if rec['result'] == 'pass' else 1)


if __name__ == '__main__':
    main()
