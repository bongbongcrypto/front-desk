// Session state helpers with no key and no browser: the console's fd-config, the note page config, the price of the
// rest of the session, and the ledger rebuilt from transaction hashes after a lost runner. GitHub Actions only.
//   node runner/state.mjs --trial-note-config <out.json>   the note page config with placeholder desk and site and
//                                                          test false, built before any spend to check its shape
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEL } from '../web/src/console-abi.js';
import { FN, decode } from '../web/src/abi.js';
import { classifyTx } from '../web/src/console-recognise.js';

const lower = (s) => String(s).toLowerCase();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The text of the console's fd-config script, or null. */
export function fdConfigOf(html) {
  const m = /<script type="application\/json" id="fd-config">([^<]*)<\/script>/.exec(Buffer.isBuffer(html) ? html.toString('utf8') : String(html));
  return m ? m[1] : null;
}

/** The note page config the note phase builds: the base settings with the desk, the site circuit and the test label. */
export function noteConfig(base, { desk, circuits, tokenId, endpoint }, test) {
  const c = { ...base, desk, site: { circuits, tokenId: Number(tokenId), endpoint }, test };
  delete c.note;
  return JSON.stringify(c, null, 2) + '\n';
}

// the owner's rows that send, with the console's gas ceiling for each (CFG.gas); file chunks are counted apart
const SENDS = [
  ['desk-mint', 'mint'], ['desk-tapeout', 'tapeout'], ['desk-open', 'open'], ['site-tapeout', 'tapeout'], ['site-open', 'open'],
  ['site-key', 'key'], ['deploy', 'deploy'], ['handover', 'handover'], ['switch-on', 'switchOn'], ['consent', 'consent'], ['fund', 'fund'],
  ['withdraw-site', 'withdraw'], ['withdraw-desk', 'withdraw'], ['bind', 'bind'],
];

/** What the owner's rows not yet mined with status 1 may cost: fees and transfers (fees as read now; one month of the
 *  name, the console's default) plus their gas ceilings and `chunks` file chunks at `gasPrice`. Rounded up: ceilings,
 *  never estimates. */
export function restOfSession({ ledger, owner, fees, CFG, gasPrice, chunks }) {
  const ok = ledger.live(owner).filter((e) => e.receipt && e.receipt.status === '0x1');
  const done = new Set(ok.map((e) => e.step));
  const value = {
    'desk-mint': 2n * fees.mintPrice + fees.protocolFee, 'desk-tapeout': fees.tapeoutFee, 'site-tapeout': fees.tapeoutFee,
    'desk-open': fees.openFee, 'site-open': fees.openFee, fund: 3n * BigInt(CFG.floorWei), bind: fees.monthlyFee,
  };
  let values = 0n;
  let gas = 0n;
  const left = [];
  for (const [step, g] of SENDS) {
    if (done.has(step)) continue;
    values += value[step] ?? 0n;
    gas += BigInt(CFG.gas[g]);
    left.push(step);
  }
  const fileLeft = Math.max(0, chunks - ok.filter((e) => e.step === 'file').length);
  gas += BigInt(fileLeft) * BigInt(CFG.gas.chunk);
  return { values, gas, total: values + gas * BigInt(gasPrice), left, fileLeft };
}

/** After a lost runner: the transactions named by `hashes` (0x hashes, comma or space separated) are read from the
 *  chain, each must be mined and sent by the owner or the visitor, and each is labelled with its row by the console's
 *  own recogniser (the visitor's note by its target and selector). Anything the runner would not have sent is refused.
 *  They are added to the ledger; afterwards each account's live nonces must be 0..n-1 and equal the chain nonce.
 *  Returns the number of transactions added. */
export async function rebuildLedger({ call, ledger, hashes, owner, visitor, CFG, transistors, run, log }) {
  const list = String(hashes).split(/[\s,]+/).filter(Boolean).map(lower);
  if (!list.length) throw new Error('REBUILD_HASHES names no transaction');
  for (const h of list) if (!/^0x[0-9a-f]{64}$/.test(h)) throw new Error(`${h.slice(0, 80)} is not a transaction hash`);
  const nandId = decode.uint(await call('eth_call', [{ to: transistors, data: SEL.NAND }, 'latest']));
  const f = {
    account: owner, processor: CFG.processor, opener: CFG.opener, hub: CFG.hub, binding: CFG.binding, registry: CFG.registry, transistors, nandId,
    creationCode: CFG.creationCode, consent: CFG.consent, floorWei: CFG.floorWei, cpuIndex: CFG.cpuIndex, desk: CFG.desk, codeRule: CFG.codeRule,
  };
  const have = new Set(ledger.entries.map((e) => lower(e.hash)));
  const got = [];
  for (const h of new Set(list)) {
    if (have.has(h)) {
      log(`rebuild: ${h} is in the ledger already`);
      continue;
    }
    const tx = await call('eth_getTransactionByHash', [h]);
    const rc = await call('eth_getTransactionReceipt', [h]);
    if (!tx || !rc || !rc.blockNumber) throw new Error(`${h} is not a mined transaction on this chain`);
    const from = lower(tx.from);
    if (from !== owner && from !== visitor) throw new Error(`${h} is sent by ${tx.from}, not by the owner or the visitor`);
    got.push({ h, tx, rc, from });
  }
  const entryOf = ({ h, tx, rc, from }, step) => ({
    run, phase: 'rebuild', step, from, to: tx.to ? lower(tx.to) : null, value: BigInt(tx.value).toString(), gas: BigInt(tx.gas).toString(),
    gasPrice: BigInt(tx.gasPrice).toString(), nonce: BigInt(tx.nonce).toString(), hash: h, raw: null, status: 'mined', rebuilt: true, at: new Date().toISOString(),
    receipt: { status: rc.status, blockNumber: rc.blockNumber, gasUsed: rc.gasUsed, effectiveGasPrice: rc.effectiveGasPrice ?? null, l1Fee: rc.l1Fee ?? null, contractAddress: rc.contractAddress ?? null },
  });
  // the owner's in nonce order with the ledger's own, so the first tape-out and opening are the desk's
  const mine = got.filter((g) => g.from === owner).sort((a, b) => Number(BigInt(a.tx.nonce) - BigInt(b.tx.nonce)));
  const okSteps = () => ledger.live(owner).filter((e) => e.receipt && e.receipt.status === '0x1').map((e) => e.step);
  const ROW = { mint: 'desk-mint', key: 'site-key', deploy: 'deploy', handover: 'handover', 'switch-on': 'switch-on', consent: 'consent', fund: 'fund', 'withdraw-site': 'withdraw-site', 'withdraw-desk': 'withdraw-desk', bind: 'bind', file: 'file' };
  for (const g of mine) {
    const k = classifyTx({ to: g.tx.to, input: g.tx.input, value: g.tx.value }, f);
    if (!k || k.kind === 'cancel') throw new Error(`${g.h} is not a transaction the console sends`);
    if (k.kind === 'fund' && k.to !== visitor) throw new Error(`${g.h} is a transfer to ${k.to}, not to the visitor`);
    if (['switch-on', 'withdraw-site', 'withdraw-desk'].includes(k.kind) && k.to !== ledger.deskOf(owner)) throw new Error(`${g.h} is sent to ${k.to}, not to the desk this account deployed`);
    let step = ROW[k.kind];
    if (k.kind === 'tapeout') step = okSteps().includes('desk-tapeout') ? 'site-tapeout' : 'desk-tapeout';
    if (k.kind === 'open') step = okSteps().includes('desk-open') ? 'site-open' : 'desk-open';
    ledger.add(entryOf(g, step));
    log(`rebuild: ${g.h} nonce ${BigInt(g.tx.nonce)} is row ${step} (status ${g.rc.status})`);
  }
  for (const g of got.filter((x) => x.from === visitor)) {
    const desk = ledger.deskOf(owner);
    if (!desk || lower(g.tx.to) !== desk || !lower(g.tx.input).startsWith(FN.submit[0])) throw new Error(`${g.h} from the visitor is not a note to the desk`);
    ledger.add(entryOf(g, 'note'));
    log(`rebuild: ${g.h} is the visitor's note (status ${g.rc.status})`);
  }
  for (const a of [owner, visitor]) {
    const nonces = [...new Set(ledger.live(a).map((e) => Number(e.nonce)))].sort((x, y) => x - y);
    if (nonces.some((n, i) => n !== i)) throw new Error(`${a}: the ledger holds nonces ${nonces.join(',')}, not 0..${nonces.length - 1}; name the missing transactions`);
    let latest = 0n;
    for (let i = 0; i < 10; i++) {
      latest = BigInt(await call('eth_getTransactionCount', [a, 'latest']));
      if (latest === BigInt(nonces.length)) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (latest !== BigInt(nonces.length)) throw new Error(`${a}: the chain nonce is ${latest} and the ledger explains ${nonces.length}; name the missing transactions`);
  }
  return got.length;
}

if (process.argv[1] && process.argv[1].endsWith('state.mjs') && process.argv[2] === '--trial-note-config') {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'site.config.json'), 'utf8'));
  const text = noteConfig(base, { desk: '0x' + '11'.repeat(20), circuits: '0x' + '22'.repeat(20), tokenId: 1, endpoint: '0x' + '33'.repeat(32) }, false);
  fs.writeFileSync(process.argv[3], text);
  console.log(`trial note page config (placeholder desk and site, test false): ${process.argv[3]}`);
}
