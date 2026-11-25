// Builds the demo page into one self-contained HTML file. Runs in GitHub Actions after `npm ci` from the committed
// lockfile; never on a key-bearing machine.
//
//   node web/build.mjs --config web/site.config.json --out web/dist/index.html
//   node web/build.mjs --page checker --config web/site.config.json --out web/dist/checker.html
//
// What it does:
// - reads the pinned chain constants from k1/config.json and the page settings from --config;
// - walks the module graph from web/src/app.js (our modules, web/seal.js and the @noble files it imports);
// - removes whole-line comments and indentation (license comments `/*!` stay), rewrites every import specifier to a
//   placeholder `fd:N`, and orders the modules so that dependencies come before dependents;
// - packs the modules as gzip and base64 into the HTML template, next to the config as plain JSON;
// - prints the byte size and the sha256, and writes <out>.sha256 and <out>.manifest.json.
// The same inputs give the same bytes (gzip header time is zero).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const WEB = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(WEB);
// page -> [entry module, HTML template]
const PAGES = {
  index: [path.join(WEB, 'src', 'app.js'), path.join(WEB, 'src', 'index.html')],
  checker: [path.join(WEB, 'src', 'checker.js'), path.join(WEB, 'src', 'checker.html')],
};

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const die = (msg) => {
  console.error(`build failed: ${msg}`);
  process.exit(1);
};
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// ------------------------------------------------------------------ copy rules on our own text

const BANNED = [
  [/—/, 'em dash'],
  [/\u2013/, 'en dash'],
  [/\bonly\b/i, '"only"'],
  [/\bfirst\b/i, '"first"'],
  [/no other way/i, '"no other way"'],
  [/official client/i, '"official client"'],
  [/gas[- ]?sav/i, 'gas saving'],
];
export function copyProblems(text) {
  const out = [];
  text.split('\n').forEach((line, n) => {
    for (const [re, what] of BANNED) if (re.test(line)) out.push(`line ${n + 1}: ${what}: ${line.trim().slice(0, 100)}`);
  });
  return out;
}

// ------------------------------------------------------------------ comment stripping (line based)

export function strip(src) {
  const out = [];
  let inBlock = false;
  let keep = false;
  for (const line of src.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (keep) out.push(t);
      const end = t.indexOf('*/');
      if (end >= 0) {
        inBlock = false;
        const rest = t.slice(end + 2).trim();
        if (rest && !keep) out.push(rest);
      }
      continue;
    }
    if (t.startsWith('/*')) {
      keep = t.startsWith('/*!');
      const end = t.indexOf('*/', 2);
      if (end >= 0) {
        const rest = t.slice(end + 2).trim();
        if (keep) out.push(t);
        else if (rest) out.push(rest);
      } else {
        inBlock = true;
        if (keep) out.push(t);
      }
      continue;
    }
    if (t.startsWith('//') || t === '') continue;
    out.push(t);
  }
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------------ module graph

const SPEC = /\b(from|import)\s*(['"])([^'"\n]+)\2/g;

function resolve(spec, fromFile) {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const p = path.resolve(path.dirname(fromFile), spec);
    if (!p.startsWith(WEB + path.sep)) die(`${rel(fromFile)} imports ${spec} outside web/`);
    if (!fs.existsSync(p)) die(`${rel(fromFile)} imports ${spec}: file not found`);
    return p;
  }
  const m = /^(@noble\/[a-z]+)\/(.+)$/.exec(spec);
  if (!m) die(`${rel(fromFile)} imports ${spec}: allowed are relative paths and @noble/* files`);
  const pkgDir = path.join(WEB, 'node_modules', m[1]);
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  let target = pkg.exports && pkg.exports['./' + m[2]];
  if (target && typeof target === 'object') target = target.import ?? target.default;
  if (typeof target !== 'string') die(`${spec}: not exported by ${m[1]}`);
  const p = path.resolve(pkgDir, target);
  if (!fs.existsSync(p)) die(`${spec}: ${target} missing in ${m[1]}`);
  return p;
}

function collect(ENTRY) {
  const ids = new Map(); // abs path -> id
  const mods = []; // { id, file, deps, code }
  const order = [];
  const visiting = new Set();
  const done = new Set();
  const idOf = (file) => {
    if (!ids.has(file)) {
      ids.set(file, ids.size);
      mods.push({ id: ids.get(file), file });
    }
    return ids.get(file);
  };
  const visit = (file) => {
    if (done.has(file)) return;
    if (visiting.has(file)) die(`import cycle at ${rel(file)}`);
    visiting.add(file);
    const id = idOf(file);
    const raw = fs.readFileSync(file, 'utf8');
    if (/(["'])fd:\d+\1/.test(raw)) die(`${rel(file)} already contains the placeholder text fd:`);
    let code = strip(raw);
    if (/\bimport\s*\(/.test(code)) die(`${rel(file)} has a dynamic import`);
    if (/\bimport\.meta\b/.test(code)) die(`${rel(file)} uses import.meta`);
    if (/\brequire\s*\(/.test(code)) die(`${rel(file)} uses require`);
    const deps = [];
    code = code.replace(SPEC, (all, kw, q, spec) => {
      const dep = resolve(spec, file);
      deps.push(dep);
      return `${kw} ${q}fd:${idOf(dep)}${q}`;
    });
    for (const d of deps) visit(d);
    const m = mods[id];
    m.code = code;
    m.deps = deps.map((d) => ids.get(d));
    m.rawSha256 = sha(raw);
    visiting.delete(file);
    done.add(file);
    order.push(id);
  };
  visit(ENTRY);
  return { mods, order, entry: ids.get(ENTRY), sealId: ids.get(path.join(WEB, 'seal.js')) };
}

function nameOf(file) {
  const nm = path.join(WEB, 'node_modules') + path.sep;
  if (file.startsWith(nm)) return file.slice(nm.length).split(path.sep).join('/');
  return rel(file);
}

// ------------------------------------------------------------------ config

function pageConfig(file) {
  const k1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'k1', 'config.json'), 'utf8'));
  const site = JSON.parse(fs.readFileSync(file, 'utf8'));
  const addr = (v, what) => {
    if (v === null) return null;
    if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) die(`${what} must be an address or null`);
    return v.toLowerCase();
  };
  const HTTPS = /^https:\/\/[a-z0-9.-]+(\/[\w./-]*)?$/;
  if (!Array.isArray(site.rpc) || !site.rpc.length || !site.rpc.every((u) => HTTPS.test(u))) die('rpc must be a list of https URLs');
  // the receipt link is built from this value, so it must be a plain https URL (never javascript: or data:)
  if (site.explorerTx !== null && !(typeof site.explorerTx === 'string' && HTTPS.test(site.explorerTx))) die('explorerTx must be an https URL or null');
  // the page sends to this endpoint and refuses to run when the hub reports another one for the site
  if (site.site !== null && !(site.site && typeof site.site.endpoint === 'string' && /^0x[0-9a-fA-F]{64}$/.test(site.site.endpoint))) die('site.endpoint must be the site endpoint (bytes32) when site is set');
  const cfg = {
    chainId: k1.chainId,
    hub: addr(k1.hub, 'k1 hub'),
    hubImplementation: addr(k1.hubImplementation, 'k1 hubImplementation'),
    rpc: site.rpc,
    desk: addr(site.desk, 'desk'),
    site: site.site === null ? null : { circuits: addr(site.site.circuits, 'site.circuits'), tokenId: String(BigInt(site.site.tokenId)), endpoint: site.site.endpoint.toLowerCase() },
    demoKeyLabel: String(site.demoKeyLabel || ''),
    explorerTx: site.explorerTx === null ? null : String(site.explorerTx),
    test: site.test ? String(site.test) : false,
    testSenders: (site.testSenders || []).map((a) => addr(a, 'testSenders')),
    // the network the receipt's postmark names, set from the test flag and never from the config text
    networkLabel: site.test ? 'CI fork' : 'X Layer',
  };
  if (cfg.chainId !== 196) die('chain id must be 196');
  // the test label is shown as the page banner, so the copy rules apply to it like to the page text
  if (cfg.test) {
    const p = copyProblems(cfg.test);
    if (p.length) die(`test label breaks the copy rules: ${p.join('; ')}`);
  }
  return cfg;
}

// ------------------------------------------------------------------ main

export function build(configFile, page = 'index') {
  if (!PAGES[page]) die(`unknown page ${page}`);
  const [ENTRY, TEMPLATE] = PAGES[page];
  const template = fs.readFileSync(TEMPLATE, 'utf8');
  const problems = [];
  for (const f of [...Object.values(PAGES).map((x) => x[1]), ...fs.readdirSync(path.join(WEB, 'src')).filter((n) => n.endsWith('.js')).map((n) => path.join(WEB, 'src', n))]) {
    for (const p of copyProblems(fs.readFileSync(f, 'utf8'))) problems.push(`${rel(f)} ${p}`);
  }
  if (problems.length) die('copy rules:\n' + problems.join('\n'));
  if (!template.includes('<!--FD_CONFIG-->') || !template.includes('<!--FD_CODE-->')) die('template markers missing');

  const cfg = pageConfig(configFile);
  const { mods, order, entry, sealId } = collect(ENTRY);
  const pack = {
    entry: String(entry),
    seal: sealId === undefined ? null : String(sealId),
    order: order.map(String),
    names: Object.fromEntries(mods.map((m) => [String(m.id), nameOf(m.file)])),
    code: Object.fromEntries(mods.map((m) => [String(m.id), m.code])),
  };
  const json = Buffer.from(JSON.stringify(pack), 'utf8');
  const gz = zlib.gzipSync(json, { level: 9 });
  const b64 = gz.toString('base64');
  const cfgJson = JSON.stringify(cfg).replace(/</g, '\\u003c');
  const html = template
    .replace('<!--FD_CONFIG-->', `<script type="application/json" id="fd-config">${cfgJson}</script>`)
    .replace('<!--FD_CODE-->', `<script type="text/plain" id="fd-code" data-gzip-sha256="${sha(gz)}">${b64}</script>`);
  const bytes = Buffer.from(html, 'utf8');
  const manifest = {
    sha256: sha(bytes),
    bytes: bytes.length,
    parts: { shellAndConfig: bytes.length - b64.length, codeBase64: b64.length, codeGzip: gz.length, codeUnpacked: json.length },
    config: cfg,
    modules: order.map((id) => ({ id, name: nameOf(mods[id].file), sourceSha256: mods[id].rawSha256, strippedBytes: Buffer.byteLength(mods[id].code) })),
  };
  return { html: bytes, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configFile = path.resolve(arg('--config', path.join(WEB, 'site.config.json')));
  const out = path.resolve(arg('--out', path.join(WEB, 'dist', 'index.html')));
  const { html, manifest } = build(configFile, arg('--page', 'index'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  fs.writeFileSync(out + '.sha256', `${manifest.sha256}  ${path.basename(out)}\n`);
  fs.writeFileSync(out + '.manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  const p = manifest.parts;
  console.log(`${rel(out)}: ${manifest.bytes} bytes, sha256 ${manifest.sha256}`);
  console.log(`  shell and config ${p.shellAndConfig}, code ${p.codeBase64} as base64 (${p.codeGzip} gzip, ${p.codeUnpacked} unpacked), ${manifest.modules.length} modules`);
  console.log(`  target 100000 bytes: ${manifest.bytes <= 100000 ? 'within' : `over by ${manifest.bytes - 100000}`}`);
}
