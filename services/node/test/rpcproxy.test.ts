// POST /rpc: the app's reads through the node's RPC, and nothing else through it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../src/http.ts";
import { RpcProxy } from "../src/rpcproxy.ts";

const URL_WITH_KEY = "https://rpc.example/?api-key=secret";

function fakeFetch(answer: (body: unknown) => Response) {
  const calls: { url: string; body: unknown }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    return answer(body);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const refused = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof HttpError, `expected a refusal, got ${String(err)}`);
  assert.equal(err.status, status);
  assert.ok(!err.message.includes("secret"), "the RPC's key never goes back to the client");
};

test("a read goes through as it came, and its answer comes back", async () => {
  const f = fakeFetch((body) =>
    Response.json({
      jsonrpc: "2.0",
      id: (body as { id: unknown }).id,
      result:
        (body as { method: string }).method === "getEpochInfo"
          ? { blockHeight: 433352961, absoluteSlot: 455315795 }
          : { value: null },
    }),
  );
  const proxy = new RpcProxy(URL_WITH_KEY, f.fn);
  const params = [
    "SysvarC1ock11111111111111111111111111111111",
    { encoding: "base64", commitment: "confirmed" },
  ];
  const out = await proxy.forward({ jsonrpc: "2.0", id: "7", method: "getAccountInfo", params });
  assert.deepEqual(out, { jsonrpc: "2.0", id: "7", result: { value: null } });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, URL_WITH_KEY);
  assert.deepEqual(f.calls[0].body, { jsonrpc: "2.0", id: "7", method: "getAccountInfo", params });
  await proxy.forward({
    jsonrpc: "2.0",
    id: 8,
    method: "getMultipleAccounts",
    params: [["SysvarC1ock11111111111111111111111111111111"], { encoding: "base64" }],
  });
  await proxy.forward({
    jsonrpc: "2.0",
    id: 9,
    method: "getLatestBlockhash",
    params: [{ commitment: "confirmed" }],
  });
  // The transfer the account's own address signed, and what the app asks to follow it.
  await proxy.forward({
    jsonrpc: "2.0",
    id: 10,
    method: "sendTransaction",
    params: ["AQID", { encoding: "base64" }],
  });
  await proxy.forward({ jsonrpc: "2.0", id: 11, method: "getSignatureStatuses", params: [["sig"]] });
  await proxy.forward({
    jsonrpc: "2.0",
    id: 12,
    method: "getBalance",
    params: ["SysvarC1ock11111111111111111111111111111111"],
  });
  await proxy.forward({
    jsonrpc: "2.0",
    id: 13,
    method: "getBlockHeight",
    params: [{ commitment: "finalized" }],
  });
  assert.equal(f.calls.length, 7);
});

test("anything but the app's reads and its own signed transfers is refused before it reaches the RPC", async () => {
  const f = fakeFetch(() => Response.json({}));
  const proxy = new RpcProxy(URL_WITH_KEY, f.fn);
  for (const method of [
    "getProgramAccounts",
    "getSignaturesForAddress",
    "requestAirdrop",
    "simulateTransaction",
    "getEpochInfo",
  ]) {
    await refused(proxy.forward({ jsonrpc: "2.0", id: 1, method, params: [] }), 403);
  }
  await refused(proxy.forward({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] }), 400);
  await refused(
    proxy.forward({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: ["A".repeat(1_701)] }),
    400,
  );
  await refused(
    proxy.forward({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [Array(11).fill("x")] }),
    400,
  );
  await refused(proxy.forward([{ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [] }]), 400);
  await refused(proxy.forward(undefined), 400);
  await refused(proxy.forward({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: { a: 1 } }), 400);
  await refused(proxy.forward({ jsonrpc: "2.0", id: {}, method: "getAccountInfo", params: [] }), 400);
  const many = Array.from({ length: 101 }, () => "SysvarC1ock11111111111111111111111111111111");
  await refused(proxy.forward({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [many] }), 400);
  await refused(proxy.forward({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [] }), 400);
  assert.equal(f.calls.length, 0);
});

test("an RPC that fails is a 502, without its URL", async () => {
  await refused(
    new RpcProxy(URL_WITH_KEY, fakeFetch(() => new Response("no", { status: 429 })).fn).forward({
      method: "getLatestBlockhash",
    }),
    502,
  );
  const down = (async () => {
    throw new TypeError(`fetch failed: ${URL_WITH_KEY}`);
  }) as unknown as typeof fetch;
  await refused(new RpcProxy(URL_WITH_KEY, down).forward({ method: "getLatestBlockhash" }), 502);
});

test("block height uses fresh epoch blockHeight and preserves ids, commitments and minContextSlot", async () => {
  let calls = 0;
  const f = fakeFetch((body) =>
    Response.json({
      jsonrpc: "2.0",
      id: (body as { id: unknown }).id,
      result: { absoluteSlot: 455315795, blockHeight: 433352961 + calls++ },
    }),
  );
  const proxy = new RpcProxy(URL_WITH_KEY, f.fn);
  const requests = [
    { id: 0, params: [{ commitment: "confirmed", minContextSlot: 455300000 }] },
    { id: "finalized-check", params: [{ commitment: "finalized" }] },
    { id: 4, params: [] },
    { id: 5 },
  ];
  for (const [i, request] of requests.entries()) {
    assert.deepEqual(await proxy.forward({ method: "getBlockHeight", ...request }), {
      jsonrpc: "2.0",
      id: request.id,
      result: 433352961 + i,
    });
    assert.deepEqual(f.calls[i].body, {
      jsonrpc: "2.0",
      id: request.id,
      method: "getEpochInfo",
      params: request.params ?? [],
    });
  }
  assert.equal(f.calls.length, requests.length, "expiry reads must not reuse a cached response");
});

test("missing, malformed or impossible epoch height fails closed without falling back to slots", async () => {
  const invalid = [
    null,
    {},
    455315795,
    { absoluteSlot: 455315795 },
    { absoluteSlot: 455315795, blockHeight: "433352961" },
    { absoluteSlot: 455315795, blockHeight: -1 },
    { absoluteSlot: 455315795, blockHeight: 1.5 },
    { absoluteSlot: 5, blockHeight: 6 },
    { blockHeight: 5 },
    { absoluteSlot: 9007199254740992, blockHeight: 9007199254740992 },
  ];
  for (const result of invalid) {
    const f = fakeFetch(() => Response.json({ jsonrpc: "2.0", id: 1, result }));
    await refused(new RpcProxy(URL_WITH_KEY, f.fn).forward({ method: "getBlockHeight" }), 502);
    assert.equal(f.calls.length, 1);
  }
  await refused(
    new RpcProxy(URL_WITH_KEY, fakeFetch(() => new Response("not-json")).fn).forward({
      method: "getBlockHeight",
    }),
    502,
  );
});

test("epoch RPC errors remain errors and a no-skipped-slot chain remains valid", async () => {
  const answer = {
    jsonrpc: "2.0",
    id: "wait",
    error: { code: -32016, message: "Minimum context slot has not been reached" },
  };
  const f = fakeFetch(() => Response.json(answer));
  assert.deepEqual(
    await new RpcProxy(URL_WITH_KEY, f.fn).forward({
      id: "wait",
      method: "getBlockHeight",
      params: [{ minContextSlot: 123 }],
    }),
    answer,
  );
  const local = fakeFetch(() => Response.json({ result: { absoluteSlot: 0, blockHeight: 0 } }));
  assert.deepEqual(await new RpcProxy(URL_WITH_KEY, local.fn).forward({ method: "getBlockHeight" }), {
    jsonrpc: "2.0",
    id: 1,
    result: 0,
  });
});
