#!/usr/bin/env python3
# DOM snapshots are script-free: one snapshot per screenshot, no <script, no on* attribute. Exits 1 on any problem, or
# when there is no snapshot at all. Standard library only.
#   python3 -I web/test/dom-check.py web/test/out
import html.parser
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else 'web/test/out')
shots = sorted(p for p in root.glob('*/*.png') if not p.name.startswith('fail-'))
snaps = sorted(root.glob('*/snap-*.html'))
bad = []
for p in shots:
    if not (p.parent / f'snap-{p.stem}.html').is_file():
        bad.append(f'{p}: no snapshot')


class Tags(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.found = []

    def handle_starttag(self, tag, attrs):
        if tag == 'script':
            self.found.append('script tag')
        self.found += [f'{tag} {name}=' for name, _ in attrs if name.lower().startswith('on')]

    handle_startendtag = handle_starttag


for p in snaps:
    t = p.read_text(encoding='utf-8')
    if re.search(r'<script', t, re.I):
        bad.append(f'{p}: contains <script')
    tags = Tags()
    tags.feed(t)
    bad += [f'{p}: {x}' for x in tags.found]
print(f'DOM snapshots: {len(snaps)} for {len(shots)} screenshots, {sum(p.stat().st_size for p in snaps)} bytes')
if not snaps or bad:
    print('\n'.join(bad) or 'no snapshots')
    sys.exit(1)
print('no snapshot contains <script or an on*= attribute')
