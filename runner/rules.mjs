// What each step of the session may send, from the console's own build config: the target, the function selector and
// the value. Anything else is refused by the signer before it signs. The transistor contract is read from the
// processor; the desk is the creation address of the owner's saved deploy (createAddress(owner, nonce)), never an
// address the page names; the visitor is the account derived from the owner key.
// A paid step's value must equal the fee the contract asks for, read from the chain when the step is signed: the
// purchase units x mintPrice + protocolFee (units 1 or 2 from the calldata), TAPEOUT_FEE, the opener's FEE, and months
// (1 to 120, from the calldata) x monthlyFee. The note's postage is bounded by the visitor's cap and budget alone.
import { SEL } from '../web/src/console-abi.js';
import { FN } from '../web/src/abi.js';

const lower = (s) => String(s).toLowerCase();
const wordAt = (data, i) => BigInt('0x' + (data.slice(10 + 64 * i, 74 + 64 * i) || '0'));

/** The fees a paid step must carry, read from the chain. `read(to, data)` returns the uint answer as a bigint. */
export async function readFees(read, CFG, transistors) {
  const [mintPrice, protocolFee, tapeoutFee, openFee, monthlyFee] = await Promise.all([
    read(transistors, SEL.mintPrice), read(transistors, SEL.protocolFee), read(CFG.processor, SEL.TAPEOUT_FEE), read(CFG.opener, SEL.FEE), read(CFG.binding, SEL.monthlyFee),
  ]);
  return { mintPrice, protocolFee, tapeoutFee, openFee, monthlyFee };
}

/** steps -> rule; `ctx` = { CFG, transistors, owner, visitor, desk(), read(to, data) -> bigint } */
export function rulesFrom(ctx) {
  const { CFG } = ctx;
  const FLOOR = BigInt(CFG.floorWei);
  const at = (target, selectors, value = 'zero', fee = null) => ({ target, selectors, value, fee });
  const rd = (to, data) => ctx.read(to, data);
  const table = {
    'desk-mint': at(() => ctx.transistors, [SEL.mint], 'paid', async (data) => {
      const units = wordAt(data, 1);
      if (units !== 1n && units !== 2n) throw new Error(`the purchase is for ${units} units, not 1 or 2`);
      return units * (await rd(ctx.transistors, SEL.mintPrice)) + (await rd(ctx.transistors, SEL.protocolFee));
    }),
    'desk-tapeout': at(() => CFG.processor, [SEL.tapeout], 'paid', () => rd(CFG.processor, SEL.TAPEOUT_FEE)),
    'site-tapeout': at(() => CFG.processor, [SEL.tapeout], 'paid', () => rd(CFG.processor, SEL.TAPEOUT_FEE)),
    'desk-open': at(() => CFG.opener, [SEL.open], 'paid', () => rd(CFG.opener, SEL.FEE)),
    'site-open': at(() => CFG.opener, [SEL.open], 'paid', () => rd(CFG.opener, SEL.FEE)),
    'site-key': at(() => CFG.hub, [SEL.publishKey]),
    deploy: at(() => null, null),
    handover: at(() => CFG.processor, [SEL.safeTransferFrom]),
    'switch-on': at(() => ctx.desk(), [SEL.switchOn]),
    consent: at(() => CFG.hub, [SEL.hubSend]),
    fund: at(() => ctx.visitor, [], 'fund'),
    'withdraw-site': at(() => ctx.desk(), [SEL.withdrawSite]),
    'withdraw-desk': at(() => ctx.desk(), [SEL.withdrawDesk]),
    bind: at(() => CFG.binding, [SEL.bind], 'paid', async (data) => {
      const months = wordAt(data, 2);
      if (months < 1n || months > 120n) throw new Error(`the name is bound for ${months} months, not 1 to 120`);
      return months * (await rd(CFG.binding, SEL.monthlyFee));
    }),
    file: at(() => CFG.registry, [SEL.putFile, SEL.appendChunk]),
    note: at(() => ctx.desk(), [FN.submit[0]], 'paid'),
  };
  // who may send each step: the owner, except the visitor's note
  const sender = (step) => (step === 'note' ? ctx.visitor : ctx.owner);

  return async function rules(step, tx) {
    const r = table[step];
    if (!r) return `${step} is not a step that sends`;
    if (lower(tx.from) !== lower(sender(step))) return `step ${step} is not sent from ${tx.from}`;
    if (step === 'deploy') {
      if (tx.to !== null) return 'the deploy step sends a contract creation alone';
      if (!CFG.creationCode || !tx.data.startsWith(lower(CFG.creationCode))) return 'the creation code is not the desk code of this console build';
      if (tx.value !== 0n) return 'a creation carries no value';
      return null;
    }
    if (tx.to === null) return 'a contract creation is allowed at the deploy step alone';
    const target = r.target();
    if (!target) return 'its target is not known yet (no desk deployed by this account)';
    if (tx.to !== lower(target)) return `the target ${tx.to} is not ${lower(target)}`;
    if (r.selectors.length === 0) {
      if (tx.data !== '0x') return 'a plain transfer carries no calldata';
    } else if (!r.selectors.some((s) => tx.data.startsWith(s))) return `the calldata ${tx.data.slice(0, 10)} is not ${r.selectors.join(' or ')}`;
    if (r.value === 'zero' && tx.value !== 0n) return `this step sends no value, not ${tx.value} wei`;
    if (r.value === 'fund' && tx.value !== 3n * FLOOR) return `the visitor is funded with 3 x the floor (${3n * FLOOR} wei), not ${tx.value} wei`;
    if (r.fee) {
      let fee;
      try {
        fee = await r.fee(tx.data);
      } catch (e) {
        return `its fee could not be read (${e.message})`;
      }
      if (tx.value !== fee) return `the value ${tx.value} wei is not the fee ${fee} wei the chain asks for`;
    }
    return null;
  };
}
