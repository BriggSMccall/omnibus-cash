import { test } from "node:test";
import assert from "node:assert/strict";
import { base58 } from "@scure/base";
import { ed25519 } from "@noble/curves/ed25519.js";
import { deriveKeys } from "../../../packages/sdk/src/keys.ts";
import { custodyRequest } from "../../../packages/sdk/src/custodial.ts";
import type { CustodyAction } from "../../../packages/sdk/src/custodial.ts";
import {
  exchange,
  quantity,
  holderMessage,
  validateBitcoinAddress,
  lightningText,
} from "../../../packages/sdk/src/bitcoin.ts";
import { verifyInclusion, commitment } from "../../../packages/sdk/src/reserves.ts";
import { BitcoinService } from "../src/custody/bitcoin.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { CustodyBills } from "../src/custody/bills.ts";
import { CustodyRpc } from "../src/custody/chain.ts";
import { marketSource } from "../src/custody/bitcoin-provider.ts";
const alice = deriveKeys(new Uint8Array(32).fill(22)),
  bob = deriveKeys(new Uint8Array(32).fill(44));
const dest = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
async function setup(offline = false) {
  let now = 1000000,
    payouts = 0,
    conf = 6;
  const ledger = new CustodyLedger(":memory:", () => now);
  new CustodyBills(ledger, false);
  const r = (action: CustodyAction, fields: Record<string, unknown> = {}, key = alice) =>
    custodyRequest(key, action, fields, now);
  ledger.register(r("register", { handle: "alice" }));
  ledger.register(r("register", { handle: "bob" }, bob));
  ledger.change(alice.controller, 1000000000n, 0n);
  const sol = {
    state: async () => ({
      slot: 100,
      reserve: 2000000000n,
      payerLamports: 500000000n,
      liabilities: ledger.liabilities(),
    }),
    treasuryToken: "USDC",
    rpc: new CustodyRpc("https://example.invalid"),
  };
  const chain = {
    balance: async () => ({ balance: 100000000n, height: 100, identity: "btc" }),
    address: async () => dest,
    payments: async () => [{ reference: "tx:1", address: dest, amount: "1000000", confirmations: conf }],
    confirmed: async () => true,
    payout: async () => {
      payouts++;
      throw Error("ambiguous");
    },
  };
  const service = new BitcoinService(
    ledger,
    sol,
    {
      chain: offline ? undefined : chain,
      confirmations: 6,
      paymentLimit: 10000000n,
      chainFee: 100n,
      lightningFee: 10n,
      btcBudget: 1000000n,
      usdcBudget: 1000000000n,
      market: async () => ({
        at: now,
        bid: "99900000000",
        ask: "100000000000",
        askSize: "100000000",
        bidSize: "100000000",
      }),
      token: { mint: bob.controller, minimum: 10n },
    },
    new Uint8Array(32).fill(55),
  );
  await service.tick();
  if (!offline) {
    await service.receive(r("bitcoin-receive", { rail: "chain" }));
    await service.tick();
  }
  const commit = (id: string) => service.commit(r("bitcoin-commit", { id }), () => {});
  return {
    service,
    r,
    ledger,
    commit,
    payouts: () => payouts,
    advance: () => {
      now += 86400;
    },
    reorg: () => {
      conf = 1;
    },
  };
}
test("Precision, fee tiers, wrong network, invalid checksum, amount validation", () => {
  assert.equal(quantity("0.00000001", "BTC"), 1n);
  for (const input of ["1e-7", "0.000000001", "-2", "0", "1."]) assert.throws(() => quantity(input, "BTC"));
  assert.equal(exchange("USDC", 1000000000n, 100000000000n, false).fee, "5000000");
  assert.equal(exchange("USDC", 1000000000n, 100000000000n, true).fee, "2500000");
  assert.throws(() => validateBitcoinAddress(dest.slice(0, -1) + "x"));
  assert.throws(() => lightningText("lntb10m123"));
});
test("Offline service reports no BTC reserve and permits no deposit or trade", async () => {
  const { service: s, r } = await setup(true);
  assert.equal(s.reports!.latest()!.report.body.BTC.reserve, null);
  await assert.rejects(s.receive(r("bitcoin-receive", { rail: "chain" })), /offline/);
  await assert.rejects(
    s.quote(r("bitcoin-quote", { kind: "convert", asset: "USDC", amount: "1000000" })),
    /offline/,
  );
});
test("Confirmed output credited once, exact retry, unauthorized and replayed quote, reorg pauses", async () => {
  const { service: s, r, commit, reorg } = await setup();
  await s.tick();
  assert.equal(s.total(), 1000000n);
  const { id } = await s.quote(
    r("bitcoin-quote", { kind: "send", asset: "BTC", amount: "20000", to: "bob.strt" }),
  );
  await assert.rejects(
    s.commit(r("bitcoin-commit", { id }, bob), () => {}),
    /unavailable/,
  );
  const req = r("bitcoin-commit", { id });
  await s.commit(req, () => {});
  await s.commit(req, () => {});
  await assert.rejects(commit(id), /already/);
  assert.equal(s.balance(bob.controller).available, "20000");
  assert.equal(s.total(), 1000000n);
  reorg();
  await assert.rejects(s.tick(), /reorganization/);
  assert.equal(s.enabled, false);
});
test("Atomic conversion, overdraw rollbacks, expired quotes and inventory", async () => {
  const { service: s, r, ledger, commit, advance } = await setup();
  const quote = () => s.quote(r("bitcoin-quote", { kind: "convert", asset: "USDC", amount: "1000000000" }));
  const q = await quote();
  await commit(q.id);
  assert.equal(s.total(), 1995000n);
  assert.equal(ledger.row(alice.controller).available, "0");
  await assert.rejects(commit((await quote()).id), /inventory/);
  const sell = await s.quote(r("bitcoin-quote", { kind: "convert", asset: "BTC", amount: "50000" }));
  await commit(sell.id);
  assert.equal(ledger.row(alice.controller).available, sell.output);
  const old = await quote();
  advance();
  await assert.rejects(commit(old.id), /expired/);
});
test("Never auto-retry an ambiguous payout", async () => {
  const { service: s, r, commit, payouts } = await setup();
  const q = await s.quote(
    r("bitcoin-quote", {
      kind: "withdraw",
      asset: "BTC",
      amount: "2000",
      to: "1BitcoinEaterAddressDontSendf59kuE",
    }),
  );
  await commit(q.id);
  await assert.rejects(s.tick(), /ambiguous/);
  await s.tick();
  assert.equal(s.balance(alice.controller).reserved, "2100");
  assert.equal(payouts(), 1);
});
test("Daily private inclusion binds owner, both roots and optional inscription contents", async () => {
  const { service: s, advance, r } = await setup();
  advance();
  await s.tick();
  const report = s.reports!.latest()!.report,
    hash = commitment(report);
  const proof = s.reports!.proof(r("reserve-proof", { report: hash.report }));
  const verify = (account = alice.controller, data = hash) =>
    verifyInclusion(report, proof, account, report.publicKey, "live", data);
  assert.ok(verify().included);
  assert.throws(() => verify(bob.controller));
  assert.throws(() => verify(alice.controller, { ...hash, BTC: "0" }));
  proof.BTC.leaf.available = "1";
  assert.throws(() => verify());
});
test("Wallet signature is bound to account, wallet, token, expiry and single-use nonce", async () => {
  const { service: s, r } = await setup();
  const wallet = bob.controller;
  const { mint, nonce, expires } = s.challenge(r("holder-challenge", { wallet }));
  const signature = base58.encode(
    ed25519.sign(
      new TextEncoder().encode(holderMessage(alice.controller, wallet, mint, nonce, expires)),
      bob.controllerSeed,
    ),
  );
  assert.throws(() => s.link(r("holder-link", { wallet, nonce, signature: "wrong" })));
  s.link(r("holder-link", { wallet, nonce, signature }));
  assert.throws(() => s.link(r("holder-link", { wallet, nonce, signature })));
});
test("Reject crossed order books and parse exact best size", async () => {
  const book = (bid: string) =>
    marketSource(async () =>
      Response.json({ error: [], result: { XBTUSDC: { asks: [["100.10", "0.005"]], bids: [[bid, "0.45"]] } } }),
    );
  assert.equal((await book("100")()).askSize, "500000");
  await assert.rejects(book("102")());
});
test("Lightning REST adapter checks network, identity, amount and hash and waits for the final streamed result", async () => {
  const { bech32 } = await import("@scure/base");
  const { lndClient, lndLightning } = await import("../src/custody/bitcoin-provider.ts");
  const identity = "02" + "1".repeat(64),
    hash = "a".repeat(64);
  const invoice = bech32.encode("lnbc200u", new Array(118).fill(0), false);
  let network = "mainnet",
    state = "OPEN",
    paid = "20000000",
    payout = "SUCCEEDED",
    msat = "20000000";
  const fake: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get("grpc-metadata-macaroon"), "abcd");
    const path = new URL(String(input)).pathname;
    if (path === "/v1/getinfo")
      return Response.json({
        synced_to_chain: true,
        identity_pubkey: identity,
        block_height: 930000,
        chains: [{ network, chain: "bitcoin" }],
      });
    if (path === "/v1/invoices")
      return Response.json({ payment_request: invoice, r_hash: Buffer.from(hash, "hex").toString("base64") });
    if (path === "/v1/payreq/" + invoice)
      return Response.json({ payment_hash: hash, num_msat: msat, timestamp: "1000", expiry: "1800" });
    if (path === "/v1/invoice/" + hash)
      return Response.json({ r_hash: Buffer.from(hash, "hex").toString("base64"), state, amt_paid_msat: paid });
    if (path === "/v2/router/send" || path.startsWith("/v2/router/track/")) {
      if (path.endsWith("send")) assert.equal(JSON.parse(String(init?.body)).fee_limit_sat, "10");
      return new Response(
        ["IN_FLIGHT", payout]
          .map((status) => JSON.stringify({ result: { status, payment_hash: hash } }))
          .join("\n"),
      );
    }
    throw Error("Unexpected call " + path);
  };
  const ln = lndLightning(lndClient("https://ln.example.invalid", "abcd", identity, fake));
  assert.equal((await ln.invoice("20000")).hash, hash);
  assert.equal(await ln.incoming(hash, "20000"), "pending");
  state = "SETTLED";
  assert.equal(await ln.incoming(hash, "20000"), "completed");
  paid = "19000000";
  assert.equal(await ln.incoming(hash, "20000"), "review");
  assert.equal(
    await ln.pay({
      id: "payment",
      kind: "pay",
      asset: "BTC",
      amount: "20000",
      output: "20000",
      total: "20010",
      fee: "10",
      invoiceHash: hash,
      expires: 2800,
      to: invoice,
    }),
    "completed",
  );
  payout = "FAILED";
  assert.equal(await ln.lookup(hash), "failed");
  msat = "20000001";
  await assert.rejects(ln.decode(invoice), /whole number/);
  network = "testnet";
  await assert.rejects(ln.decode(invoice), /network/);
});
test("Lightning service settles incoming exactly once, rejects own invoices and releases a definitive failure", async () => {
  const { bech32 } = await import("@scure/base");
  const { service: s, r, commit } = await setup();
  const invoice = bech32.encode("lnbc200u", new Array(118).fill(0), false);
  let hash = "b".repeat(64);
  s.cfg.ln = {
    async invoice() {
      return { hash, request: invoice, expires: 1000600 };
    },
    async incoming() {
      return "completed";
    },
    async decode() {
      return { hash, amount: "20000", expires: 1000600 };
    },
    async pay() {
      return "failed";
    },
    async lookup() {
      return "review";
    },
  };
  await s.receive(r("bitcoin-receive", { rail: "lightning", amount: "20000" }));
  await s.tick();
  await s.tick();
  assert.equal(s.total(), 1020000n);
  const pay = () => s.quote(r("bitcoin-quote", { kind: "pay", asset: "BTC", to: invoice }));
  await assert.rejects(pay(), /previously/);
  hash = "c".repeat(64);
  await commit((await pay()).id);
  assert.equal(s.balance(alice.controller).reserved, "20010");
  await s.tick();
  assert.equal(s.balance(alice.controller).reserved, "0");
  assert.equal(s.balance(alice.controller).available, "1020000");
  await assert.rejects(pay(), /previously/);
});
test("Modified signatures, wrong keys and forged report digests fail verification", async () => {
  const { service: s, r } = await setup(true);
  const report = s.reports!.latest()!.report,
    hash = commitment(report);
  const proof = s.reports!.proof(r("reserve-proof", { report: hash.report }));
  const verify = () => verifyInclusion(report, proof, alice.controller, report.publicKey, "live", hash);
  assert.ok(verify().included);
  assert.throws(() => verifyInclusion(report, proof, alice.controller, "0".repeat(64), "live"));
  const copy = report.signature;
  report.signature = "0".repeat(128);
  assert.throws(verify);
  report.signature = copy;
  hash.report = "a".repeat(64);
  assert.throws(verify);
});

test("Malformed market data cannot populate the quote cache", async () => {
  for (const payload of [
    null,
    {},
    { error: [], result: { XBTUSDC: { asks: [], bids: [] } } },
    { error: [], result: { XBTUSDC: { asks: ["12"], bids: ["11"] } } },
  ]) {
    let calls = 0;
    const market = marketSource(async () => {
      calls++;
      return Response.json(payload);
    });
    await assert.rejects(market(), { status: 503 });
    await assert.rejects(market(), { status: 503 });
    assert.equal(calls, 2);
  }
});
