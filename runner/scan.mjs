// Leak scan and upload gate. GitHub Actions only.
// - scanFiles(dirs, secrets): every file under the dirs is searched for each secret as hex (any case, with or without
//   0x), as raw bytes and as base64; returns the files with their sha256 and the ones that hold a secret. Nothing found
//   is printed but the file name.
// - node runner/scan.mjs scan <result.json> <dir>...   secrets from SIGNER_KEY (the owner key, the visitor key, and the
//   TAP-10 site signature and key when <dir> holds a session state); exits 1 on a leak
// - node runner/scan.mjs gate <result.json> <dir> <dest>   copies the files of <dir> the scan listed as clean, with the
//   same sha256, into <dest>; a file written after the scan is left out, and a left-out ledger.json exits 1. No key.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() ? [path.join(d, e.name)] : [])) : []);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

export function scanFiles(dirs, secrets) {
  const needles = secrets.filter(Boolean).map((h) => {
    const hex = h.replace(/^0x/, '').toLowerCase();
    const raw = Buffer.from(hex, 'hex');
    return { hex, raw, b64: raw.toString('base64') };
  });
  const files = [];
  const leaks = [];
  for (const d of dirs) {
    for (const f of walk(path.resolve(d))) {
      const buf = fs.readFileSync(f);
      const text = buf.toString('latin1');
      const low = text.toLowerCase();
      const hit = needles.some((n) => low.includes(n.hex) || buf.includes(n.raw) || text.includes(n.b64));
      files.push({ path: f, sha256: sha(buf), clean: !hit });
      if (hit) leaks.push(f);
    }
  }
  return { files, leaks };
}

export function writeResult(file, r) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), leaks: r.leaks, files: r.files }, null, 2) + '\n');
}

async function main() {
  const [mode, result, ...rest] = process.argv.slice(2);
  if (mode === 'scan') {
    const { readKey, visitorKey, tap10KeyPair, addressOf } = await import('./sign.mjs');
    const { hexOf } = await import('../web/src/console-abi.js');
    const key = readKey('SIGNER_KEY');
    const secrets = [hexOf(key), hexOf(visitorKey(key))];
    for (const d of rest) {
      const res = path.join(d, 'results.json');
      const html = path.join(d, 'console.html');
      const sk = path.join(d, 'site-key.json');
      // the TAP-10 signature exists only when the owner chose to derive the site key in the job
      if (!fs.existsSync(res) || !fs.existsSync(html) || !fs.existsSync(sk) || JSON.parse(fs.readFileSync(sk, 'utf8')).decision !== 'derive') continue;
      const R = JSON.parse(fs.readFileSync(res, 'utf8'));
      const CFG = JSON.parse(/<script type="application\/json" id="fd-config">([^<]*)<\/script>/.exec(fs.readFileSync(html, 'utf8'))[1]);
      if (R.siteId != null && R.siteContainer) {
        const kp = tap10KeyPair(key, { tokenId: BigInt(R.siteId), cpuIndex: CFG.cpuIndex, container: R.siteContainer, holder: addressOf(key), hub: CFG.hub });
        secrets.push(hexOf(kp.secretKey), hexOf(kp.signature));
      }
    }
    const r = scanFiles(rest, secrets);
    writeResult(result, r);
    console.log(`scanned ${r.files.length} files for ${secrets.length} secrets: ${r.leaks.length ? `LEAK in ${r.leaks.join(', ')}` : 'none found'}`);
    process.exit(r.leaks.length ? 1 : 0);
  }
  if (mode === 'gate') {
    const [dir, dest] = rest;
    const r = JSON.parse(fs.readFileSync(result, 'utf8'));
    if (r.leaks.length) {
      console.log(`the scan found a secret in ${r.leaks.length} file(s); nothing is copied`);
      process.exit(1);
    }
    const root = path.resolve(dir);
    const listed = new Map(r.files.map((f) => [f.path, f]));
    let kept = 0;
    let left = 0;
    for (const f of walk(root)) {
      const l = listed.get(f);
      if (!l || !l.clean || l.sha256 !== sha(fs.readFileSync(f))) {
        left++;
        console.log(`left out (not scanned as it is now): ${path.relative(root, f)}`);
        continue;
      }
      const to = path.join(dest, path.relative(root, f));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(f, to);
      kept++;
    }
    console.log(`gate: ${kept} files copied to ${dest}, ${left} left out`);
    // the ledger is what the next run resumes from: a ledger left out is a failure, never a quiet gap
    if (fs.existsSync(path.join(root, 'ledger.json')) && !fs.existsSync(path.join(dest, 'ledger.json'))) {
      console.log('the ledger was left out: the state is not complete');
      process.exit(1);
    }
    return;
  }
  console.error('usage: scan.mjs scan <result.json> <dir>... | gate <result.json> <dir> <dest>');
  process.exit(2);
}

// Exit 1 means a leak was found; any other failure exits 2, so a broken scan never passes for one that bites.
if (process.argv[1] && process.argv[1].endsWith('scan.mjs')) {
  main().catch((e) => {
    console.error(`scan failed: ${e && e.message ? e.message : 'unknown error'}`);
    process.exit(2);
  });
}
