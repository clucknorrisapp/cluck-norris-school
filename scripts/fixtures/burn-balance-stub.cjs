// Offline fetch stub for scripts/sec-burn-balance-unknown-test.cjs. getAsset answers a fungible token;
// getTokenAccountsByOwner answers per BAL_MODE: an RPC error at 200, a 429, an empty list, or one account.
// Everything not on localhost is refused, so the test never reaches the network.
const realFetch = globalThis.fetch;
globalThis.fetch = async function (url, init) {
  const u = String(url && url.url ? url.url : url); let host = ""; try { host = new URL(u).host; } catch (_) {}
  if (/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return realFetch(url, init);
  let j = {}; try { j = JSON.parse(init && init.body); } catch (_) {}
  const m = j && j.method, json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (m === "getAsset") return json(200, { jsonrpc: "2.0", id: j.id, result: { token_info: { decimals: 6, supply: "1000000000000", symbol: "TST" }, content: { metadata: { name: "Test" } }, ownership: { token_program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } } });
  if (m === "getTokenAccountsByOwner") {
    const mode = process.env.BAL_MODE;
    if (mode === "429") return json(429, { jsonrpc: "2.0", id: j.id, error: { code: -32429, message: "rate limited" } });
    if (mode === "empty") return json(200, { jsonrpc: "2.0", id: j.id, result: { context: { slot: 1 }, value: [] } });
    if (mode === "one") return json(200, { jsonrpc: "2.0", id: j.id, result: { context: { slot: 1 }, value: [{ pubkey: "ACC1", account: { data: { parsed: { info: { tokenAmount: { amount: "2500000" } } } } } }] } });
    return json(200, { jsonrpc: "2.0", id: j.id, error: { code: -32005, message: "Node is behind" } });
  }
  throw new TypeError("offline stub: refused " + host + " " + m);
};
