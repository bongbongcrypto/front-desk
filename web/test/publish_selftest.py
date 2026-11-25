#!/usr/bin/env python3
# Self-tests of web/test/publish.py with a fake node: no network, no anvil, nothing is sent. Standard library only.
# Each test prints PASS or FAIL with what it saw; the run exits 1 when any test fails.
#   python3 -I web/test/publish_selftest.py
import hashlib
import importlib.util
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
spec = importlib.util.spec_from_file_location('publish', os.path.join(HERE, 'publish.py'))
P = importlib.util.module_from_spec(spec)
spec.loader.exec_module(P)

failed = []


def check(name, fn):
    try:
        fn()
        print(f'PASS {name}')
    except Exception as e:  # a failed assertion or an error both fail the test, with what was seen
        failed.append(name)
        print(f'FAIL {name}: {type(e).__name__}: {e}')


def file_info(size, chunks, ctype=P.CTYPE, sha='00' * 32):
    ct = ctype.encode()
    return '0x' + P.w(size) + P.w(160) + sha + P.w(1) + P.w(chunks) + P.dyn(ct)


class FakeNode:
    """Answers fileInfo with a fixed record and counts readRange calls; stops a runaway read at 5 calls."""

    def __init__(self, info, seg=b''):
        self.info, self.seg, self.reads = info, seg, 0

    def call(self, data, to=P.REG, frm=None):
        if data.startswith(P.SEL['fileInfo']):
            return self.info
        if data.startswith(P.SEL['readRange']):
            self.reads += 1
            if self.reads > 5:
                raise AssertionError(f'readRange asked {self.reads} times; the read does not stop')
            return '0x' + P.w(32) + P.dyn(self.seg)
        raise AssertionError(f'unexpected call {data[:10]}')


def huge_size():
    node = FakeNode(file_info(2 ** 256 - 1, 1))
    problems, _ = P.verify(node, '0x' + '11' * 20, P.PATH, 1000, '00' * 32)
    assert node.reads == 0, f'readRange asked {node.reads} times for a file that declares 2**256-1 bytes'
    assert problems and 'size' in problems[0], f'problems {problems}'


def size_mismatch():
    node = FakeNode(file_info(100, 1))
    problems, _ = P.verify(node, '0x' + '11' * 20, P.PATH, 50, '00' * 32)
    assert node.reads == 0, f'readRange asked {node.reads} times after fileInfo.size differed from the build'
    assert any('fileInfo.size 100 is not 50' in p for p in problems), f'problems {problems}'


def bad_abi_bytes():
    for h, what in [('0x' + P.w(4096), 'an offset past the answer'), ('0x' + P.w(32) + P.w(10 ** 9), 'a length past the answer')]:
        try:
            got = P.abi_bytes(h)
        except ValueError:
            continue
        raise AssertionError(f'{what} decoded to {len(got)} bytes instead of an error')


def good_read():
    data = b'x' * 1000
    sha = hashlib.sha256(data).hexdigest()
    node = FakeNode(file_info(1000, 1, sha=sha), seg=data)
    problems, d = P.verify(node, '0x' + '11' * 20, P.PATH, 1000, sha, expect_bytes=data, expect_chunks=1)
    assert not problems and d['readBackSha256'] == sha and node.reads == 1, f'problems {problems}, reads {node.reads}'


class FakeSender:
    def __init__(self, receipt, tx_hash='0x' + '11' * 32):
        self.receipt, self.tx_hash = receipt, tx_hash

    def __call__(self, method, params):
        if method == 'eth_sendTransaction':
            return self.tx_hash
        if method == 'eth_getTransactionReceipt':
            return dict(self.receipt, transactionHash=self.receipt.get('transactionHash', params[0]))
        raise AssertionError(f'unexpected {method}')


HOLDER = '0x' + '22' * 20


def receipt_of_another_tx():
    for what, node in [
        ('another transaction hash', FakeSender({'status': '0x1', 'transactionHash': '0x' + '33' * 32, 'from': HOLDER, 'to': P.REG})),
        ('another sender', FakeSender({'status': '0x1', 'from': '0x' + '44' * 20, 'to': P.REG})),
        ('another contract', FakeSender({'status': '0x1', 'from': HOLDER, 'to': '0x' + '55' * 20})),
        ('a malformed transaction hash', FakeSender({'status': '0x1', 'from': HOLDER, 'to': P.REG}, tx_hash='0x12')),
    ]:
        try:
            P.send(node, HOLDER, '0x')
        except RuntimeError:
            continue
        raise AssertionError(f'a receipt with {what} was used')
    h, _ = P.send(FakeSender({'status': '0x1', 'from': HOLDER, 'to': P.REG}), HOLDER, '0x')
    assert h == '0x' + '11' * 32


def run_publish(out, page):
    env = dict(os.environ, PUBLISH_OUT=out, PAGE=page, ANVIL='http://127.0.0.1:9')
    return subprocess.run([sys.executable, '-I', os.path.join(HERE, 'publish.py')], cwd=ROOT, env=env,
                          capture_output=True, text=True, timeout=60)


def out_path_refused():
    tmp = tempfile.mkdtemp(prefix='publish-selftest-')
    page = os.path.join(tmp, 'index.html')
    with open(page, 'w', encoding='utf-8') as f:
        f.write('<p>the built page</p>')
    for out in [page, page + '.sha256', page + '.manifest.json', os.path.join(tmp, 'record.json')]:
        before = open(out, 'rb').read() if os.path.exists(out) else None
        r = run_publish(out, page)
        after = open(out, 'rb').read() if os.path.exists(out) else None
        assert r.returncode != 0, f'PUBLISH_OUT={out}: exit 0'
        assert after == before, f'PUBLISH_OUT={out}: the file was written ({len(after or b"")} bytes); stderr {r.stderr[-200:]}'
    # the record path the workflow uses stays allowed: the run fails on the missing anvil and still writes the record
    rec = os.path.join(ROOT, 'web', 'test', 'out', 'publish-selftest.json')
    if os.path.exists(rec):
        os.remove(rec)
    r = run_publish(rec, page)
    assert r.returncode == 1 and os.path.exists(rec), f'the default record path was refused: {r.stdout[-200:]} {r.stderr[-200:]}'
    os.remove(rec)


check('verify: a file that declares 2**256-1 bytes is not read', huge_size)
check('verify: a size that differs from the build is reported before any read', size_mismatch)
check('abi_bytes: an offset or length past the answer is an error', bad_abi_bytes)
check('verify: a good file reads back equal', good_read)
check('send: a receipt for another transaction, sender or contract is refused', receipt_of_another_tx)
check('PUBLISH_OUT: the page, its .sha256, its manifest and paths outside the output folders are refused before any write', out_path_refused)
print(f'publish.py self-tests: {6 - len(failed)} of 6 pass')
sys.exit(1 if failed else 0)
