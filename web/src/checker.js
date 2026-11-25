// Front Desk site checker. A site name (token.area.processor) is resolved on X Layer: the processor from the TapeOut
// factory, then container, holder and TapeSend key from the hub, the gateway status from DomainBinding, and the desk
// switch for the site. A failed read is shown as "could not read", never as "no". The holder can check the desk's
// switchOn with eth_call and then send it from their own wallet. The page publishes no key and binds no name.
// Every chain-supplied or visitor string is rendered with textContent.
import { IMPL_SLOT, calldata, decode, decodeRevert, endpointFor, formatOkb, parseOkb, parseSiteName } from './abi.js';
import { explainSwitchOn } from './explain.js';
import { createRpc, RevertError, RpcDownError, RpcError, revertDataOf } from './rpc.js';

const CFG = JSON.parse(document.getElementById('fd-config').textContent);
const $ = (id) => document.getElementById(id);
const lower = (s) => String(s).toLowerCase();
const CHAIN_HEX = '0x' + CFG.chainId.toString(16);
const ZERO_ADDR = '0x' + '0'.repeat(40);
const rpc = createRpc(CFG.rpc, { chainId: CHAIN_HEX });
// each configured node on its own (no failover): every node that answers must agree on a switch-on check
const NODES = CFG.rpc.map((url) => ({ host: new URL(url).host, rpc: createRpc([url], { chainId: CHAIN_HEX }) }));
// the network a pending switch-on names: X Layer on the published checker, the CI fork on a test build (as the note page)
const NET = CFG.networkLabel || (CFG.test ? 'CI fork' : 'X Layer');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// TapeKit kernel/src/config.js L2_CONTRACTS at the pinned commit (shared by Base and X Layer)
const FACTORY = '0x1f09daefa827f02cbb40967cc91b259763760761';
const BINDING = '0x68809fd2fb343aa57d0aeb7f33defe477c9666f9';

const S = { providers: [], provider: null, account: null, busy: false, target: null, minPostage: null, ready: null };

function setStatus(state, text) {
  const el = $('status');
  el.dataset.state = state;
  el.textContent = text;
  document.body.dataset.state = state;
}
const setText = (id, text) => {
  $(id).textContent = text;
};
function row(id, v, text) {
  const dd = $(id);
  dd.dataset.v = v;
  dd.textContent = text;
}
const call = (to, data, from) => rpc.call('eth_call', [from ? { from, to, data } : { to, data }, 'latest']);

function readFailure(e) {
  if (e instanceof RevertError) return `could not read: the contract refused (${decodeRevert(e.data).name})`;
  if (e instanceof RpcDownError) return `could not read: no X Layer node answered (tried ${e.tried.join(' and ')})`;
  if (e instanceof RpcError) return `could not read: the node refused (${e.message})`;
  return `could not read: ${e && e.message ? e.message : String(e)}`;
}

function buttons() {
  $('check').disabled = S.busy;
  $('switch-check').disabled = S.busy || !S.target;
  $('switch-send').disabled = S.busy || !S.ready;
  $('floor').disabled = S.busy; // the floor and the name cannot change while a check or a send runs
  $('name').disabled = S.busy;
}

// ------------------------------------------------------------------ the check

const MISSING = {
  container: "Open the site's container in TapeOut. The hub reports it as not opened.",
  key: 'Publish a TapeSend key for this site in the TapeSend app. This checker does not publish keys.',
  live: 'Bind the name in DomainBinding with bind(name, container, months), or renew it, so the gateway serves the site. This checker does not send it.',
  desk: 'Switch the desk on below, as the holder, with a postage floor.',
  'desk-bound': 'The desk holds this endpoint for another token, so a switch-on from this token is refused.',
  'desk-closed': 'The desk is switched on for this site but does not accept notes now (accepting returned false). Check the key row, and whether the desk is retired.',
};

async function check(nameText) {
  // every check drops the site checked before and its switch-on, a check of a bad name included
  S.target = S.ready = null; // guard: a new check clears the old site
  $('holder').hidden = true;
  $('form-block').hidden = true;
  buttons();
  const parsed = parseSiteName(nameText);
  if (!parsed.ok) {
    setStatus('bad-name', `${parsed.error} Nothing was checked, and the site checked before is cleared.`);
    return;
  }
  $('result').hidden = false;
  $('switch-tx').hidden = true;
  for (const id of ['r-circuits', 'r-holder', 'r-container', 'r-key', 'r-live', 'r-desk']) row(id, '', 'not read yet');
  $('missing').replaceChildren();
  setText('r-name', `${parsed.name} (token ${parsed.token} on processor ${parsed.cpu}, X Layer)`);
  setStatus('checking', `Reading ${parsed.name} on X Layer.`);

  // processor
  let circuits;
  try {
    circuits = decode.address(await call(FACTORY, calldata('cpuAt', parsed.cpu)));
  } catch (e) {
    if (e instanceof RevertError) circuits = ZERO_ADDR; // the factory has no processor at this index
    else {
      row('r-circuits', 'unknown', readFailure(e));
      setStatus('rpc-down', `The processor for ${parsed.name} could not be read. ${readFailure(e)}. Try again in a moment.`);
      return;
    }
  }
  if (circuits === ZERO_ADDR) {
    row('r-circuits', 'no', `no processor at index ${parsed.cpu}`);
    setStatus('no-processor', `X Layer has no TapeOut processor at index ${parsed.cpu}. Check the name.`);
    return;
  }
  row('r-circuits', 'yes', circuits);

  // container, holder and key from the hub
  let kf;
  try {
    kf = decode.keyFor(await call(CFG.hub, calldata('keyFor', circuits, parsed.token)));
  } catch (e) {
    const why = readFailure(e);
    for (const id of ['r-holder', 'r-container', 'r-key', 'r-live', 'r-desk']) row(id, 'unknown', why);
    setStatus(e instanceof RevertError ? 'hub-refused' : 'rpc-down', `The TapeSend hub did not report token ${parsed.token} on this processor: ${why}. The token may not exist.`);
    return;
  }
  // the endpoint is the container's on X Layer; a node that reports another one is not followed, and no config block
  // is given for it
  const derived = endpointFor(kf.container, CFG.chainId);
  if (lower(kf.endpoint) !== derived) { // guard: the endpoint is derived from the container
    for (const id of ['r-holder', 'r-container', 'r-key', 'r-live', 'r-desk']) row(id, 'unknown', `the hub reported endpoint ${kf.endpoint}, not ${derived} of container ${kf.container}`);
    setStatus('endpoint-mismatch', `The node reported endpoint ${kf.endpoint} for ${parsed.name}, which is not the endpoint ${derived} of its container ${kf.container}. Nothing more is read for it, and no config block is given.`);
    return;
  }
  row('r-holder', kf.current === ZERO_ADDR ? 'no' : 'yes', kf.current === ZERO_ADDR ? 'no holder' : kf.current);
  row('r-container', kf.opened ? 'yes' : 'no', kf.opened ? `opened: ${kf.container}` : `not opened (${kf.container})`);
  row('r-key', kf.usable ? 'yes' : 'no', kf.usable ? `usable, key ${kf.key}` : 'no usable TapeSend key');

  const missing = [];
  if (!kf.opened) missing.push('container');
  if (!kf.usable) missing.push('key');
  let unknown = 0;

  // gateway
  if (kf.container === ZERO_ADDR) {
    row('r-live', 'no', 'no container');
    missing.push('live');
  } else {
    try {
      const live = decode.bool(await call(BINDING, calldata('isContainerLive', kf.container)));
      row('r-live', live ? 'yes' : 'no', live ? 'live (DomainBinding isContainerLive is true)' : 'not live (DomainBinding isContainerLive is false)');
      if (!live) missing.push('live');
    } catch (e) {
      row('r-live', 'unknown', readFailure(e));
      unknown++;
    }
  }

  // desk
  let current = null;
  if (!CFG.desk) {
    row('r-desk', 'unknown', 'desk not deployed yet');
    unknown++;
  } else {
    try {
      const [site, acc] = (current = await Promise.all([
        call(CFG.desk, calldata('siteOf', kf.endpoint)).then(decode.siteOf),
        call(CFG.desk, calldata('accepting', kf.endpoint)).then(decode.accepting),
      ]));
      if (site.circuits === ZERO_ADDR) {
        row('r-desk', 'no', 'not switched on');
        missing.push('desk');
      } else if (lower(site.circuits) !== lower(circuits) || site.tokenId !== parsed.token) {
        row('r-desk', 'no', `this endpoint is bound to token ${site.tokenId} on ${site.circuits}`);
        missing.push('desk-bound');
      } else if (!site.on) {
        row('r-desk', 'no', 'switched off by the holder');
        missing.push('desk');
      } else if (lower(site.holder) !== lower(kf.current)) {
        row('r-desk', 'no', `switched on by ${site.holder}, who no longer holds the site`);
        missing.push('desk');
      } else if (!acc.ok) {
        row('r-desk', 'no', `switched on, floor ${formatOkb(site.floor)} OKB, but not accepting notes now`);
        missing.push('desk-closed');
      } else {
        row('r-desk', 'yes', `switched on, floor ${formatOkb(acc.floor)} OKB`);
      }
    } catch (e) {
      row('r-desk', 'unknown', readFailure(e));
      unknown++;
    }
  }

  for (const k of missing) {
    const li = document.createElement('li');
    li.dataset.item = k;
    li.textContent = MISSING[k];
    $('missing').append(li);
  }
  if (!missing.length) {
    const li = document.createElement('li');
    li.textContent = unknown ? 'Nothing is missing among the parts that could be read.' : 'Nothing is missing.';
    $('missing').append(li);
  }

  S.target = { name: parsed.name, circuits, token: parsed.token, holder: kf.current, endpoint: kf.endpoint };
  if (CFG.desk) {
    // a site already switched on keeps its floor in the field: a switch-on sets the floor again
    const on = current && current[0].on && lower(current[0].circuits) === lower(circuits) && current[0].tokenId === parsed.token;
    if (on) $('floor').value = formatOkb(current[0].floor);
    else if (S.minPostage !== null) $('floor').value = formatOkb(S.minPostage);
    $('floor-note').hidden = !on;
    if (on) setText('floor-note', `The site is switched on with a floor of ${formatOkb(current[0].floor)} OKB. Switching on again replaces it with the floor above.`);
    $('holder').hidden = false;
    $('form-block').hidden = false;
    setText('config-block', configBlock(circuits, parsed.token, kf.endpoint));
  }
  const tail = [missing.length ? `${missing.length} missing` : 'nothing missing', unknown ? `${unknown} could not be read` : ''].filter(Boolean).join(', ');
  setStatus('checked', `Checked ${parsed.name}: ${tail}.`);
}

// the note page's config block for this site: the same shape the build writes, no demo key, not a test build
function configBlock(circuits, token, endpoint) {
  const cfg = {
    chainId: CFG.chainId, hub: CFG.hub, hubImplementation: CFG.hubImplementation, rpc: CFG.rpc, desk: CFG.desk,
    site: { circuits: lower(circuits), tokenId: token.toString(), endpoint: lower(endpoint) }, demoKeyLabel: '', explorerTx: 'https://www.oklink.com/x-layer/evm/tx/',
    test: false, testSenders: [], networkLabel: 'X Layer',
  };
  return `<script type="application/json" id="fd-config">${JSON.stringify(cfg).replace(/</g, '\\u003c')}</script>`;
}

async function onCheck(ev) {
  if (ev) ev.preventDefault();
  if (S.busy) return;
  S.busy = true;
  buttons();
  try {
    await check($('name').value);
  } catch (e) {
    setStatus('failed', `The check stopped: ${e && e.message ? e.message : String(e)}`);
  } finally {
    S.busy = false;
    buttons();
  }
}

// ------------------------------------------------------------------ wallet (EIP-6963, then window.ethereum)

function discoverWallets() {
  window.addEventListener('eip6963:announceProvider', (ev) => {
    const d = ev.detail;
    if (d && d.provider && typeof d.provider.request === 'function' && !S.providers.some((p) => p.provider === d.provider)) S.providers.push(d);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

async function connect() {
  const chosen = S.providers[0] ? S.providers[0].provider : window.ethereum && typeof window.ethereum.request === 'function' ? window.ethereum : null;
  if (!chosen) {
    setStatus('no-wallet', "No wallet found in this browser. Switching on needs the holder's wallet on X Layer.");
    return false;
  }
  try {
    const accounts = await chosen.request({ method: 'eth_requestAccounts' });
    if (!Array.isArray(accounts) || !/^0x[0-9a-fA-F]{40}$/.test(accounts[0] || '')) throw new Error('the wallet gave no account');
    S.provider = chosen;
    S.account = lower(accounts[0]);
    document.body.dataset.wallet = 'connected';
    setText('wallet-line', `Connected: ${S.account}`);
  } catch (e) {
    if (e && e.code === 4001) setStatus('rejected', 'The wallet request was rejected. Nothing was sent.');
    else setStatus('wallet-error', `The wallet did not connect: ${e && e.message ? e.message : String(e)}`);
    return false;
  }
  let id = lower(await S.provider.request({ method: 'eth_chainId' }));
  if (id !== CHAIN_HEX) {
    try {
      await S.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
      id = lower(await S.provider.request({ method: 'eth_chainId' }));
    } catch {}
  }
  if (id !== CHAIN_HEX) {
    setStatus('wrong-network', 'The wallet is on another network. Switch it to X Layer (chain 196). Nothing was sent.');
    return false;
  }
  return true;
}

// ------------------------------------------------------------------ switch-on (holder)

// the hub implementation is read before a switch-on is checked and again before it is sent. A change, or a read that
// fails, stops the write; reading the rows continues.
async function implPinned() {
  let impl;
  try {
    impl = decode.address(await rpc.call('eth_getStorageAt', [CFG.hub, IMPL_SLOT, 'latest']));
  } catch (e) {
    setStatus('impl-unknown', `The hub implementation was not confirmed, so nothing was sent (${readFailure(e)}).`);
    return false;
  }
  if (lower(impl) !== lower(CFG.hubImplementation)) {
    setStatus('impl-differs', `The hub implementation is ${impl}, not the one this checker was built against. Reading continues. Switching on is paused.`);
    return false;
  }
  return true;
}

// each configured node is asked on its own for the hub implementation, so one node cannot report the pinned one for
// the others. Every node that answers must report the pinned implementation; a node that does not answer is passed over
// here (the switch-on check names it, and implPinned needs one answer)
async function implOnNodes() {
  for (const node of NODES) {
    let impl;
    try {
      impl = decode.address(await node.rpc.call('eth_getStorageAt', [CFG.hub, IMPL_SLOT, 'latest']));
    } catch (e) {
      if (e instanceof RpcDownError || e instanceof RpcError) continue;
      // guard: an unreadable or reverted implementation answer is a disagreement
      setStatus('node-disagrees', `${node.host} gave a hub implementation answer that could not be read (${e && e.message ? e.message : String(e)}). Switching on stays closed.`);
      return false;
    }
    if (lower(impl) !== lower(CFG.hubImplementation)) {
      setStatus('impl-differs', `${node.host} reports hub implementation ${impl}, not the one this checker was built against. Reading continues. Switching on is paused.`);
      return false;
    }
  }
  return true;
}

async function onSwitchCheck() {
  if (S.busy || !S.target) return;
  const target = S.target;
  S.busy = true;
  S.ready = null;
  buttons();
  try {
    let floor;
    const floorText = $('floor').value;
    try {
      floor = parseOkb(floorText);
    } catch (e) {
      setStatus('bad-floor', e.message);
      return;
    }
    if (!(await implPinned())) return;
    if (!(await implOnNodes())) return; // guard: each node's implementation before the check
    if (!(await connect())) return;
    const data = calldata('switchOn', target.circuits, target.token, floor);
    // the desk check runs on each configured node on its own, and every node that answers must give the same result.
    // A node's answer counts as "would accept" when it is a 32-byte word (0x and 64 hex digits) equal to the site's
    // endpoint, case-insensitive. A revert is a refusal, explained below. A node that does not answer (network error,
    // timeout, refused by the browser, bad JSON, another chain, a JSON-RPC error such as a rate limit) does not block
    // and is named. Any other exception while reading or handling an answer (a null result, a word of another length,
    // a word that is another endpoint, anything unparsable) counts as a disagreement, never as silence. No answer at
    // all keeps switching on closed
    const want = lower(target.endpoint);
    const answers = [];
    const silent = [];
    for (const node of NODES) { // guard: the switch-on check runs on every node that answers
      try {
        const r = await node.rpc.call('eth_call', [{ from: S.account, to: CFG.desk, data }, 'latest']);
        if (typeof r !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r)) throw new Error(`the answer ${String(JSON.stringify(r)).slice(0, 80)} is not a 32-byte word`); // a non-string answer stops here, an array that holds the endpoint included
        if (lower(r) !== want) throw new Error(`the answer ${lower(r)} is not the site's endpoint ${want}`); // guard: a switch-on answer is the site's endpoint
        answers.push({ host: node.host, result: want, revert: null });
      } catch (e) {
        if (e instanceof RevertError) answers.push({ host: node.host, result: null, revert: e.data || '' });
        else if (e instanceof RpcDownError || e instanceof RpcError) silent.push(node.host); // guard: a checker node that does not answer is named and not counted
        else answers.push({ host: node.host, result: null, revert: null, unreadable: e && e.message ? e.message : String(e) });
      }
    }
    if (!answers.length) { // guard: at least one node runs the switch-on check
      setStatus('node-unconfirmed', `The desk check could not run on any node (${silent.join(' and ')} did not answer), so switching on stays closed. Try again in a moment.`);
      return;
    }
    const odd = answers.find((a) => a.unreadable !== undefined);
    if (odd) { // guard: an unreadable switch-on answer is a disagreement
      setStatus('node-disagrees', `The nodes disagree on this switch-on: ${odd.host} gave an answer that is not a pass for this site (${odd.unreadable}). Switching on stays closed.`);
      return;
    }
    const split = answers.find((a) => a.result !== answers[0].result || a.revert !== answers[0].revert);
    if (split) { // guard: the nodes that answer give the same result
      const say = (a) => (a.revert === null ? 'would accept it' : `refuses it (${decodeRevert(a.revert || null).name})`);
      setStatus('node-disagrees', `The nodes disagree on this switch-on: ${answers[0].host} says the desk ${say(answers[0])}, ${split.host} says it ${say(split)}. Switching on stays closed.`);
      return;
    }
    const refused = answers.find((a) => a.revert !== null);
    if (refused) {
      const x = explainSwitchOn(decodeRevert(refused.revert || null), { account: S.account, holder: target.holder });
      setStatus(x.state, x.text);
      return;
    }
    const checkedOn = `Checked on ${answers.length} of ${NODES.length} node${NODES.length === 1 ? '' : 's'}${silent.length ? `; ${silent.join(' and ')} did not answer` : ''}`;
    // the check ran for the floor read when it started; a field that changed since then needs a new check
    if ($('floor').value !== floorText) {
      setStatus('floor-changed', `The floor changed while the check ran for ${formatOkb(floor)} OKB. Check it again. Nothing was sent.`);
      return;
    }
    // the site may not change during the check either: the result is kept for the site it ran for
    if (S.target !== target) {
      setStatus('name-changed', 'The site changed while the check ran. Check it again. Nothing was sent.');
      return;
    }
    S.ready = { data, floor, account: S.account, target };
    setStatus('switch-ok', `The desk would accept this switch-on from ${S.account} with a floor of ${formatOkb(floor)} OKB. ${checkedOn}. Send it from your wallet.`);
  } finally {
    S.busy = false;
    buttons();
  }
}

async function onSwitchSend() {
  if (S.busy || !S.ready) return;
  const ready = S.ready;
  S.busy = true;
  buttons();
  let hash = null;
  try {
    // the floor field, the hub implementation, the wallet's network and its account are read again right before sending
    let fieldFloor = null;
    try {
      fieldFloor = parseOkb($('floor').value);
    } catch {}
    if (fieldFloor !== ready.floor) {
      setStatus('floor-changed', `The floor field differs from the checked floor of ${formatOkb(ready.floor)} OKB. Check it again. Nothing was sent.`);
      return;
    }
    // the name field is read again too: a name changed without an input event still stops the old site's switch-on
    const nameNow = parseSiteName($('name').value);
    if (!nameNow.ok || nameNow.name !== ready.target.name) { // guard: the switch-on is for the site in the name field
      setStatus('name-changed', `The site name differs from the checked site ${ready.target.name}. Check it again. Nothing was sent.`);
      return;
    }
    if (!(await implPinned())) return;
    if (!(await implOnNodes())) return; // guard: each node's implementation before the send
    let chain;
    let accounts;
    try {
      chain = lower(await S.provider.request({ method: 'eth_chainId' }));
      accounts = await S.provider.request({ method: 'eth_accounts' });
    } catch (e) {
      setStatus('wallet-error', `The wallet could not be read just before sending, so nothing was sent: ${e && e.message ? e.message : String(e)}`);
      return;
    }
    if (chain !== CHAIN_HEX) {
      setStatus('wrong-network', 'The wallet moved to another network after the check. Switch it back to X Layer (chain 196) and check again. Nothing was sent.');
      return;
    }
    if (!Array.isArray(accounts) || lower(accounts[0] || '') !== ready.account) {
      setStatus('account-changed', 'The wallet account changed after the check. Check again from the holder account. Nothing was sent.');
      return;
    }
    setStatus('confirm', 'Confirm the switch-on in your wallet.');
    try {
      hash = await S.provider.request({ method: 'eth_sendTransaction', params: [{ from: ready.account, to: CFG.desk, data: ready.data, value: '0x0', chainId: CHAIN_HEX }] });
    } catch (e) {
      if (e && e.code === 4001) setStatus('rejected', 'You rejected the switch-on in the wallet. Nothing was sent.');
      else {
        const data = revertDataOf(e);
        if (data) {
          const x = explainSwitchOn(decodeRevert(data), { account: ready.account, holder: ready.target.holder });
          setStatus(x.state, x.text);
        } else setStatus('wallet-error', `The wallet did not send: ${e && e.message ? e.message : String(e)}`);
      }
      return;
    }
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('the wallet returned no transaction hash');
    hash = lower(hash);
    $('switch-tx').hidden = false;
    setText('switch-tx', `Switch-on transaction: ${hash}`);
    setStatus('switch-pending', `Sent. Waiting for ${NET} to include ${hash}.`);
    let receipt = null;
    for (let i = 0; i < 60 && !receipt; i++) {
      try {
        const r = await rpc.call('eth_getTransactionReceipt', [hash]);
        if (r && r.blockNumber) receipt = r;
      } catch {}
      if (!receipt) await sleep(2000);
    }
    if (!receipt) {
      setStatus('switch-unknown', `Transaction ${hash} is not included yet, or the node could not tell. Look it up on the explorer before sending again.`);
      return;
    }
    // a receipt counts when it is this transaction's and has a clear status; anything else is unknown
    if (lower(receipt.transactionHash || '') !== hash || (receipt.status !== '0x1' && receipt.status !== '0x0')) {
      setStatus('switch-unknown', `The node answered for ${hash} with a receipt for another transaction or without a clear status. Look it up on the explorer before sending again.`);
      return;
    }
    if (receipt.status === '0x0') {
      setStatus('switch-failed', `Transaction ${hash} failed. The desk was not switched on.`);
      return;
    }
    // still busy: Check and the name field stay locked until the check below and the read-back end
    await check(ready.target.name);
    $('switch-tx').hidden = false;
    // "switched on" is shown when the desk itself reads back the site on, with this floor, from this holder
    let site = null;
    try {
      site = decode.siteOf(await call(CFG.desk, calldata('siteOf', ready.target.endpoint)));
    } catch {}
    const same = site && lower(site.circuits) === lower(ready.target.circuits) && site.tokenId === ready.target.token;
    if (!same || !site.on || site.floor !== ready.floor || lower(site.holder) !== ready.account) { // guard: read-back is this site
      setStatus('switch-unknown', `Transaction ${hash} was included, but the desk ${site ? 'does not show' : 'could not be read to confirm'} the site switched on with a floor of ${formatOkb(ready.floor)} OKB from ${ready.account}. Look it up on the explorer.`);
      return;
    }
    setStatus('switched-on', `Switched on in transaction ${hash}, floor ${formatOkb(ready.floor)} OKB. The rows above are read again.`);
  } catch (e) {
    if (hash) setStatus('switch-unknown', `Transaction ${hash} was sent. Its result could not be read: ${e && e.message ? e.message : String(e)}`);
    else setStatus('failed', `The switch-on stopped: ${e && e.message ? e.message : String(e)}`);
  } finally {
    S.busy = false;
    S.ready = null;
    buttons();
  }
}

// ------------------------------------------------------------------ start

async function start() {
  if (CFG.test) {
    $('test-label').textContent = CFG.test;
    $('test-label').hidden = false;
  }
  setText('foot-addresses', `Factory ${FACTORY}. Hub ${CFG.hub}. DomainBinding ${BINDING}. Desk ${CFG.desk || 'not deployed yet'}. Chain ${CFG.chainId}.`);
  $('ask').addEventListener('submit', onCheck);
  $('switch-check').addEventListener('click', onSwitchCheck);
  $('switch-send').addEventListener('click', onSwitchSend);
  $('floor').addEventListener('input', () => {
    S.ready = null;
    buttons();
  });
  $('name').addEventListener('input', () => { S.target = S.ready = null; buttons(); }); // guard: a name edit clears the old site

  discoverWallets();
  buttons();
  try {
    const chain = await rpc.call('eth_chainId');
    if (lower(chain) !== CHAIN_HEX) {
      setStatus('rpc-wrong-chain', `The node answered for chain ${parseInt(chain, 16)}, not X Layer (${CFG.chainId}). Nothing is read from it.`);
      $('check').disabled = true;
      return;
    }
    if (CFG.desk) {
      try {
        S.minPostage = decode.uint(await call(CFG.desk, calldata('minPostage')));
        setText('min-postage', `${formatOkb(S.minPostage)} OKB`);
        if (!$('floor').value) $('floor').value = formatOkb(S.minPostage);
      } catch (e) {
        setText('min-postage', readFailure(e));
      }
    } else setText('min-postage', 'not set, desk not deployed yet');
    setStatus('ready', CFG.desk ? 'Paste a site name and check it.' : 'Paste a site name and check it. The desk is not deployed yet, so its row stays unknown.');
  } catch (e) {
    setStatus('rpc-down', `Could not reach X Layer: ${readFailure(e)}. Reload to try again.`);
  } finally {
    document.body.dataset.ready = '1';
  }
}

start();
