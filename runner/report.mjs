// Spend report from a session ledger, and the rehearsal's money checks. GitHub Actions only; reads, sends nothing.
//   node runner/report.mjs <ledger.json> [--chain-rpc <url>] [--mainnet-rpc https://rpc.xlayer.tech] [--budget-wei N]
//     [--margin-bps 1000] [--owner 0x..]
// Prints per phase and overall, for each account: the values, the gas at the price paid (the fork's in a rehearsal)
// and the same gas used at the runner's price rule on mainnet now (eth_gasPrice plus the base fee).
// Checks (exit 1 on a failure): every transaction mined; no step other than the file chunks sent twice by an account;
// nonces 0..n-1 with no gap; the chain nonce equals the ledger count (with --chain-rpc); the owner's spend at both
// prices fits the budget less the margin (with --budget-wei).
import fs from 'node:fs';
import { rpcCall, costOf, priceRule } from './sign.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
// a rejected entry the chain never knew and an entry replaced by another of its nonce cost nothing and hold no nonce
const ledger = JSON.parse(fs.readFileSync(args[0], 'utf8')).filter((e) => e.status !== 'rejected' && e.status !== 'replaced');
const okb = (w) => {
  const s = (w < 0n ? -w : w).toString().padStart(19, '0');
  return `${w < 0n ? '-' : ''}${s.slice(0, -18)}.${s.slice(-18).replace(/0+$/, '') || '0'} OKB`;
};
const fails = [];
let mainnetPrice = null;
if (opt('--mainnet-rpc')) {
  const u = opt('--mainnet-rpc');
  const gp = BigInt(await rpcCall(u, 'eth_gasPrice'));
  mainnetPrice = await priceRule((m, p) => rpcCall(u, m, p));
  console.log(`mainnet now: eth_gasPrice ${gp} wei; the runner's price rule (eth_gasPrice plus the base fee) gives ${mainnetPrice} wei`);
}
const atMainnet = (e) => (e.receipt.status === '0x1' ? BigInt(e.value) : 0n) + BigInt(e.receipt.gasUsed) * mainnetPrice + BigInt(e.receipt.l1Fee ?? '0x0');
const lines = ['| account | phase | transactions | values | gas used | spent at the price paid | spent at mainnet price now |', '|---|---|---|---|---|---|---|'];
const accounts = [...new Set(ledger.map((e) => e.from))];
const totals = {};
for (const a of accounts) {
  const mine = ledger.filter((e) => e.from === a);
  for (const e of mine) if (!e.receipt) fails.push(`${e.hash} (${e.step}) is not mined`);
  const nonces = mine.map((e) => Number(e.nonce)).sort((x, y) => x - y);
  if (nonces.some((n, i) => n !== i)) fails.push(`${a}: ledger nonces ${nonces.join(',')} are not 0..${nonces.length - 1}`);
  const per = {};
  for (const e of mine.filter((x) => x.step !== 'file' && x.receipt && x.receipt.status === '0x1')) per[e.step] = (per[e.step] || 0) + 1;
  for (const [step, n] of Object.entries(per)) if (n > 1) fails.push(`${a}: step ${step} succeeded ${n} times`);
  if (opt('--chain-rpc')) {
    const n = BigInt(await rpcCall(opt('--chain-rpc'), 'eth_getTransactionCount', [a, 'latest']));
    if (n !== BigInt(mine.length)) fails.push(`${a}: chain nonce ${n}, ledger ${mine.length}`);
  }
  const phases = [...new Set(mine.map((e) => e.phase)), 'all'];
  for (const p of phases) {
    const sel = mine.filter((e) => (p === 'all' || e.phase === p) && e.receipt);
    const values = sel.reduce((s, e) => s + (e.receipt.status === '0x1' ? BigInt(e.value) : 0n), 0n);
    const gas = sel.reduce((s, e) => s + BigInt(e.receipt.gasUsed), 0n);
    const paid = sel.reduce((s, e) => s + costOf(e), 0n);
    const now = mainnetPrice === null ? null : sel.reduce((s, e) => s + atMainnet(e), 0n);
    lines.push(`| ${a} | ${p} | ${sel.length} | ${okb(values)} | ${gas} | ${okb(paid)} | ${now === null ? 'not read' : okb(now)} |`);
    if (p === 'all') totals[a] = { paid, now };
  }
}
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Session spend\n\n${lines.join('\n')}\n\n`);
if (opt('--budget-wei')) {
  const budget = BigInt(opt('--budget-wei'));
  const limit = budget - (budget * BigInt(opt('--margin-bps', '1000'))) / 10000n;
  const t = totals[String(opt('--owner', '')).toLowerCase()];
  if (!t) fails.push('the owner has no transactions in the ledger');
  else {
    const line = `owner spend ${okb(t.paid)} at the price paid, ${t.now === null ? 'not read' : okb(t.now)} at the mainnet price now; budget ${okb(budget)}, limit with margin ${okb(limit)}`;
    console.log(line);
    if (t.paid > budget) fails.push(`the owner spent ${okb(t.paid)} at the price paid, over the budget ${okb(budget)}`);
    if (t.now === null || t.now > limit) fails.push(`the owner spend at the mainnet price (${t.now === null ? 'not read' : okb(t.now)}) is over ${okb(limit)}`);
  }
}
for (const f of fails) console.error(`REPORT FAIL: ${f}`);
process.exit(fails.length ? 1 : 0);
