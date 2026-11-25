// Plain words for every refusal the page can meet when it simulates or sends submit. Pure: no DOM, no network.
// Each answer is { state, text }. `state` is the screen state the page shows (data-state on the status line).
import { formatOkb } from './abi.js';

const time = (unixSeconds) => {
  const d = new Date(Number(unixSeconds) * 1000);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'unknown time';
};

const HUB = (what) => ({ state: 'hub-refused', text: `The TapeSend hub refused the note: ${what}` });

export function explainRevert(r) {
  const a = r.args || [];
  switch (r.name) {
    case 'DeskRetired':
      return { state: 'desk-retired', text: 'This desk is retired. It takes no new notes.' };
    case 'DeskNotReady':
      return { state: 'desk-not-ready', text: 'The desk does not hold its circuit right now, so it cannot deliver notes.' };
    case 'UnknownSite':
      return { state: 'unknown-site', text: 'This site never switched the desk on. Notes cannot be sent to it here.' };
    case 'SiteOff':
      return { state: 'site-off', text: 'The site owner switched the desk off. Notes are paused for this site.' };
    case 'SiteHolderChanged':
      return { state: 'holder-changed', text: 'The site changed hands. The new holder has not switched the desk on yet.' };
    case 'SiteKeyChanged':
      return {
        state: 'key-changed',
        text: 'The site key changed after this note was sealed, or the site has no usable key now. Nothing was charged. Seal the note again.',
      };
    case 'NoUsableKey':
      return { state: 'no-key', text: 'The site has no usable TapeSend key, so a note cannot be sealed to it.' };
    case 'PostageTooLow':
      return { state: 'postage-low', text: `Postage of ${formatOkb(a[0])} OKB is below this site's floor of ${formatOkb(a[1])} OKB.` };
    case 'PostageTooHigh':
      return { state: 'postage-high', text: `Postage of ${formatOkb(a[0])} OKB is above the desk's cap of ${formatOkb(a[1])} OKB.` };
    case 'RateLimited':
      return { state: 'rate-limited', text: `This account sent a note a moment ago. The next note is allowed at ${time(a[0])}.` };
    case 'DuplicateNote':
      return { state: 'duplicate', text: 'This exact sealed note was already delivered. Seal it again to send a new copy.' };
    case 'Reentrancy':
      return { state: 'failed', text: 'The desk refused a nested call.' };
    case 'PayloadTooLarge':
      return HUB(`the sealed note is ${a[0]} bytes and the limit is ${a[1]}. Shorten the note.`);
    case 'EmptyPayload':
      return HUB('the note is empty.');
    case 'BoxFull':
      return HUB("the site's inbox is full.");
    case 'BadEndpoint':
      return HUB('the site address is not valid.');
    case 'NotOpened':
      return HUB("the desk's container is not opened.");
    case 'NotHolder':
      return HUB('the desk does not hold its circuit.');
    case 'NotCPU':
    case 'CircuitsChanged':
    case 'RegistryFailed':
      return HUB(`the desk's circuit failed a hub check (${r.name}).`);
    case 'Error':
      return { state: 'failed', text: `The call failed: ${a[0]}` };
    case 'Panic':
      return { state: 'failed', text: `The call failed with panic code ${a[0]}.` };
    default:
      return { state: 'failed', text: r.raw ? `The call failed with an unknown reason (${String(r.raw).slice(0, 10)}).` : 'The call failed and the node gave no reason.' };
  }
}

// Refusals of the desk's switchOn, for the site checker. `ctx` carries the connected account and the holder read.
export function explainSwitchOn(r, ctx = {}) {
  const a = r.args || [];
  switch (r.name) {
    case 'NotSiteHolder':
      return { state: 'not-holder', text: `The connected account ${ctx.account || 'unknown'} is not this site's holder${ctx.holder ? ` (${ctx.holder})` : ''}. Connect the holder's wallet.` };
    case 'NotOpened':
      return { state: 'not-opened', text: "The site's container is not opened, so the desk cannot be switched on for it." };
    case 'NoUsableKey':
      return { state: 'no-key', text: 'The site has no usable TapeSend key. Publish one in the TapeSend app, then check again.' };
    case 'PostageBelowMinimum':
      return { state: 'floor-low', text: `A floor of ${formatOkb(a[0])} OKB is below the desk minimum of ${formatOkb(a[1])} OKB.` };
    case 'PostageTooHigh':
      return { state: 'floor-high', text: `A floor of ${formatOkb(a[0])} OKB is above the desk cap of ${formatOkb(a[1])} OKB.` };
    case 'NotCPU':
      return { state: 'not-cpu', text: 'The desk does not accept this processor: it failed the code check.' };
    case 'SiteBound':
      return { state: 'site-bound', text: 'This site is already bound to another token on the desk.' };
    case 'DeskRetired':
      return { state: 'desk-retired', text: 'This desk is retired. It takes no new sites.' };
    default:
      return { state: 'switch-failed', text: explainRevert(r).text };
  }
}

