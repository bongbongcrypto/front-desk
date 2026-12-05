// What each step of the session may send, from the console's own build config: the target, the function selector and
// the value. Anything else is refused by the signer before it signs. The transistor contract is read from the
// processor; the desk is the creation address of the owner's saved deploy (createAddress(owner, nonce)), never an
// address the page names; the visitor is the account derived from the owner key.
import { SEL } from '../web/src/console-abi.js';
import { FN } from '../web/src/abi.js';

const lower = (s) => String(s).toLowerCase();

/** steps -> rule; `ctx` = { CFG, transistors, owner, visitor, desk() } */
export function rulesFrom(ctx) {
  const { CFG } = ctx;
  const FLOOR = BigInt(CFG.floorWei);
  const at = (target, selectors, value = 'zero') => ({ target, selectors, value });
  const table = {
    'desk-mint': at(() => ctx.transistors, [SEL.mint], 'paid'),
    'desk-tapeout': at(() => CFG.processor, [SEL.tapeout], 'paid'),
    'site-tapeout': at(() => CFG.processor, [SEL.tapeout], 'paid'),
    'desk-open': at(() => CFG.opener, [SEL.open], 'paid'),
    'site-open': at(() => CFG.opener, [SEL.open], 'paid'),
    'site-key': at(() => CFG.hub, [SEL.publishKey]),
    deploy: at(() => null, null),
    handover: at(() => CFG.processor, [SEL.safeTransferFrom]),
    'switch-on': at(() => ctx.desk(), [SEL.switchOn]),
    consent: at(() => CFG.hub, [SEL.hubSend]),
    fund: at(() => ctx.visitor, [], 'fund'),
    'withdraw-site': at(() => ctx.desk(), [SEL.withdrawSite]),
    'withdraw-desk': at(() => ctx.desk(), [SEL.withdrawDesk]),
    bind: at(() => CFG.binding, [SEL.bind], 'paid'),
    file: at(() => CFG.registry, [SEL.putFile, SEL.appendChunk]),
    note: at(() => ctx.desk(), [FN.submit[0]], 'paid'),
  };
  // who may send each step: the owner, except the visitor's note
  const sender = (step) => (step === 'note' ? ctx.visitor : ctx.owner);

  return function rules(step, tx) {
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
    return null;
  };
}
