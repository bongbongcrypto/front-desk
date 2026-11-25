// JSON-RPC client for the page. Tries each node in order; a network error, a timeout, an HTTP error, a rate limit or
// an empty answer moves on to the next node. A revert is an answer, not a failure: it is returned as RevertError and
// never retried elsewhere. When every node fails the caller gets RpcDownError: the value is unknown, never zero.
// With a chainId, a node is read from after it answered that chain id, and a node a call fails over to is asked
// again; a node that answers another chain is skipped like a dead one.

export class RevertError extends Error {
  constructor(data, message) {
    super(message || 'execution reverted');
    this.name = 'RevertError';
    this.data = data; // 0x revert data, or null when the node gave none
  }
}

export class RpcDownError extends Error {
  constructor(tried, last) {
    super(`no node answered (${tried.join(', ')}): ${last}`);
    this.name = 'RpcDownError';
    this.tried = tried;
  }
}

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

/** Find 0x revert data in the error shapes nodes and wallets use. */
export function revertDataOf(err) {
  const seen = new Set();
  const walk = (v, depth) => {
    if (v == null || depth > 5 || seen.has(v)) return null;
    if (typeof v === 'string') return /^0x[0-9a-fA-F]{8,}$/.test(v) ? v : null;
    if (typeof v !== 'object') return null;
    seen.add(v);
    for (const k of ['data', 'error', 'cause', 'originalError', 'info']) {
      const r = walk(v[k], depth + 1);
      if (r) return r;
    }
    return null;
  };
  return walk(err, 0);
}

function isRevert(error) {
  if (!error) return false;
  const msg = String(error.message || '').toLowerCase();
  return error.code === 3 || msg.includes('revert') || revertDataOf(error) !== null;
}

let nextId = 1;

export function createRpc(urls, { timeoutMs = 10000, fetchImpl, chainId = null } = {}) {
  const doFetch = fetchImpl ?? ((...a) => fetch(...a));
  let preferred = 0;
  const state = { lastUrl: null };
  const expect = chainId === null ? null : String(chainId).toLowerCase();
  const checked = new Set(); // nodes whose eth_chainId answer was the expected chain

  async function once(url, method, params) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
        signal: ctl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text) throw new Error('empty answer');
      const body = JSON.parse(text);
      if (body.error) {
        if (isRevert(body.error)) throw new RevertError(revertDataOf(body.error), body.error.message);
        // a node-side refusal (rate limit, method missing) is a node failure, so the next node is tried
        throw new RpcError(body.error.code, body.error.message || 'rpc error');
      }
      if (!('result' in body)) throw new Error('answer without result');
      return body.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function chainOk(i, url) {
    const id = await once(url, 'eth_chainId', []);
    const wrong = String(id).toLowerCase() !== expect; // guard: a node on another chain is not read from
    if (wrong) {
      checked.delete(i);
      throw new Error(`${new URL(url).host} answers for chain ${id}, not ${expect}`);
    }
    checked.add(i);
  }

  async function call(method, params = []) {
    const tried = [];
    let last = 'no node configured';
    let refused = null; // a node answered with a JSON-RPC error: the request itself was refused, not the network
    // the order is fixed when the call starts: another call may move `preferred` while this one waits on a node
    const start = preferred;
    for (let k = 0; k < urls.length; k++) {
      const i = (start + k) % urls.length;
      const url = urls[i];
      tried.push(new URL(url).host);
      try {
        // eth_chainId itself is returned as answered, so the caller can name a wrong chain; any other read needs a
        // node that answered the expected chain, and a node this call fails over to is asked again
        if (expect && method !== 'eth_chainId' && (k > 0 || !checked.has(i))) await chainOk(i, url);
        const r = await once(url, method, params);
        if (expect && method === 'eth_chainId') {
          if (String(r).toLowerCase() === expect) checked.add(i);
          else checked.delete(i);
        }
        preferred = i;
        state.lastUrl = url;
        return r;
      } catch (e) {
        if (e instanceof RevertError) {
          preferred = i;
          state.lastUrl = url;
          throw e;
        }
        if (e instanceof RpcError) refused = e;
        last = e && e.message ? e.message : String(e);
      }
    }
    if (refused) throw refused;
    throw new RpcDownError(tried, last);
  }

  return { call, state };
}
