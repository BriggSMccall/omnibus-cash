import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveKeys } from "../../../packages/sdk/src/keys.ts";
import { custodyRequest } from "../../../packages/sdk/src/custodial.ts";
import type { CustodyAction } from "../../../packages/sdk/src/custodial.ts";
import type { Issuer, IssuerCard } from "../src/buvei.ts";
import { cardTag, diagnosticOf } from "../src/buvei.ts";
import { CustodyCards } from "../src/custody/cards.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { inspectLedger, EXPECTED } from "./ledger-audit-fixture.ts";

const alice = deriveKeys(new Uint8Array(32).fill(31));
const bob = deriveKeys(new Uint8Array(32).fill(32));
function fixture(currency: "USD" | "GBP" = "USD", serviceFeeBps = 0) {
  const dir = mkdtempSync(join(tmpdir(), "custody-card-test-"));
  let now = 1000,
    calls = 0,
    price = currency === "GBP" ? 2404 : 2025,
    lost = false;
  let visible: IssuerCard[] = [];
  let l = new CustodyLedger(join(dir, "ledger.sqlite"), () => now);
  l.bindTreasury(EXPECTED.treasury);
  const issuer: Issuer = {
    configured: true,
    async capacity() {
      return {
        ...(currency === "GBP"
          ? { cardCurrency: "GBP" as const, nativeCostCents: 1825, phoneRequired: true }
          : {}),
        balanceCents: 10000,
        slots: 10,
        costCents: price,
        authorized: true,
        minCents: 1000,
        topupFeeRate: 0.025,
      };
    },
    async issue(_provider, tag, _first, _last, opening) {
      calls++;
      visible = [
        {
          id: "fixture-card",
          status: "ENABLE",
          last4: "1234",
          balanceCents: opening,
          tags: [tag],
          ...(currency === "GBP" ? { currency, bankArea: "GB", support: "PHONE_3DS", brand: "VISA" } : {}),
        },
      ];
      if (lost) throw Error("lost response");
      return { httpStatus: 200, category: "accepted", code: "200", responseHash: null, hint: null };
    },
    async cards() {
      return visible;
    },
    async details() {
      throw Error("unused");
    },
    async purchases() {
      return [];
    },
    async lock() {
      throw Error("unused");
    },
    async recharge() {
      throw Error("unused");
    },
    async ping() {},
  };
  const config = {
    currency,
    provider: "fixture",
    openingMin: 1000,
    openingMax: 50000,
    maxCardFee: 1000,
    serviceFeeBps,
  };
  let cards = new CustodyCards(l, issuer, config);
  const req = (action: CustodyAction, fields: Record<string, unknown> = {}, who = alice) =>
    custodyRequest(who, action, fields, now);
  const d = l.deposit(req("deposit", { amount: "50000000" }), () => {});
  l.credit(req("confirm-deposit"), d.id, "fixture-signature");
  return {
    get l() {
      return l;
    },
    get cards() {
      return cards;
    },
    get calls() {
      return calls;
    },
    req,
    issuer,
    inspect() {
      return inspectLedger(join(dir, "ledger.sqlite"), now);
    },
    setPrice(n: number) {
      price = n;
    },
    lose() {
      lost = true;
    },
    advance(seconds = 300) {
      now += seconds;
    },
    hide() {
      visible = [];
    },
    restart() {
      l.db.close();
      l = new CustodyLedger(join(dir, "ledger.sqlite"), () => now);
      cards = new CustodyCards(l, issuer, config);
    },
    close() {
      l.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const ready = () => {};
test("GBP orders send distinct compact Buvei tags and keep the saved tag across restart", async () => {
  const f = fixture("GBP");
  try {
    const seen = new Set<string>();
    const issue = f.issuer.issue.bind(f.issuer);
    f.issuer.issue = async (...args) => {
      const tag = args[1];
      assert.match(tag, /^OMN[A-Z0-9]{16}$/);
      assert.ok(!seen.has(tag));
      seen.add(tag);
      return issue(...args);
    };
    f.issuer.cards = async () =>
      [...seen].map((tag, i) => ({
        id: "gbp-" + i,
        status: "ENABLE",
        last4: "4321",
        balanceCents: 1000,
        tags: [tag],
        currency: "GBP",
        provider: "fixture",
      }));
    for (let i = 0; i < 2; i++) {
      const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
      const order = f.cards.buy(
        f.req("card-buy", {
          quoteId: q.id,
          firstName: "Alex",
          lastName: "Smith",
          mobilePrefix: "+44",
          mobile: "7700900123",
        }),
        ready,
      );
      f.restart();
      await f.cards.tick(ready);
      assert.ok(seen.has(cardTag(order.id)));
      assert.equal(f.cards.list(f.req("card-orders")).orders[0].status, "active");
    }
    assert.equal(f.calls, 2);
    assert.equal(seen.size, 2);
  } finally {
    f.close();
  }
});
test("card reservation is signed, single-use and included in liabilities until issuance", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const buy = f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" });
    assert.throws(() => f.cards.buy({ ...buy, key: bob.controller }, ready), /signature/);
    const order = f.cards.buy(buy, ready);
    assert.equal(f.l.row(alice.controller).available, "29750000");
    assert.equal(f.l.row(alice.controller).reserved, "20250000");
    assert.equal(f.l.liabilities(), 50000000n);
    assert.deepEqual(f.inspect().problems, {});
    f.restart();
    f.advance();
    assert.deepEqual(f.cards.buy(buy, ready), order);
    await f.cards.tick(ready);
    await f.cards.tick(ready);
    assert.equal(f.calls, 1);
    assert.equal(f.l.row(alice.controller).reserved, "0");
    assert.equal(f.l.liabilities(), 29750000n);
    assert.deepEqual(f.inspect().problems, {});
    assert.equal(f.cards.list(f.req("card-orders")).orders[0].status, "active");
    assert.equal(f.cards.list(f.req("card-orders", {}, bob)).orders.length, 0);
  } finally {
    f.close();
  }
});
test("queued cancellation restores funds once; foreign owners cannot cancel or read a card", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const o = f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    assert.throws(() => f.cards.cancel(f.req("card-cancel", { id: o.id }, bob)), /not found/);
    const r = f.req("card-cancel", { id: o.id });
    f.cards.cancel(r);
    f.restart();
    f.cards.cancel(r);
    await f.cards.tick(ready);
    assert.equal(f.calls, 0);
    assert.equal(f.l.row(alice.controller).available, "50000000");
    assert.deepEqual(f.inspect().problems, {});
    await assert.rejects(f.cards.details(f.req("card-details", { id: o.id }, bob)), /not found/);
  } finally {
    f.close();
  }
});
test("card controls recover after response loss, and sensitive reads check ownership", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const o = f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    await f.cards.tick(ready);
    await assert.rejects(f.cards.details(f.req("card-details", { id: o.id }, bob)), /not found/);
    await assert.rejects(f.cards.history(f.req("card-history", { id: o.id }, bob)), /not found/);
    assert.throws(() => f.cards.lock(f.req("card-lock", { id: o.id, locked: true }, bob)), /not found/);
    let calls = 0;
    f.issuer.lock = async (id, locked) => {
      assert.equal(id, "fixture-card");
      assert.equal(locked, true);
      if (++calls === 1) throw Error("response lost");
    };
    const r = f.req("card-lock", { id: o.id, locked: true });
    f.cards.lock(r);
    await assert.rejects(f.cards.tick(ready));
    f.restart();
    f.cards.lock(r);
    await f.cards.tick(ready);
    assert.equal(calls, 2);
    assert.equal((await f.cards.history(f.req("card-history", { id: o.id }))).control?.status, "completed");
    assert.equal(f.calls, 1);
  } finally {
    f.close();
  }
});
test("an acknowledged GBP card stays issuing through CREATING and restart until ENABLE", async () => {
  const f = fixture("GBP", 8);
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const o = f.cards.buy(
      f.req("card-buy", {
        quoteId: q.id,
        firstName: "Alex",
        lastName: "Smith",
        mobilePrefix: "+44",
        mobile: "7700900123",
      }),
      ready,
    );
    const original = f.issuer.cards.bind(f.issuer);
    const status = () => f.cards.list(f.req("card-orders")).orders[0].status;
    f.issuer.cards = async () => [];
    await f.cards.tick(ready);
    assert.equal(status(), "issuing");
    f.advance(119);
    f.restart();
    f.issuer.cards = async () => [
      { id: "fixture-card", tags: [cardTag(o.id)], status: "CREATING", balanceCents: 0, last4: null },
    ];
    await f.cards.tick(ready);
    assert.equal(status(), "issuing");
    assert.equal(f.l.row(alice.controller).reserved, q.price);
    assert.throws(() => f.cards.cancel(f.req("card-cancel", { id: o.id })), /already|started/);
    f.issuer.cards = original;
    await f.cards.tick(ready);
    await f.cards.tick(ready);
    assert.equal(status(), "active");
    assert.equal(f.calls, 1);
    assert.equal(f.l.row(alice.controller).reserved, "0");
    assert.equal(f.l.row(alice.controller).available, String(50_000_000n - BigInt(q.price)));
  } finally {
    f.close();
  }
});
test("the 120 second review deadline survives a restart and an unavailable card list", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    const original = f.issuer.cards.bind(f.issuer);
    const status = () => f.cards.list(f.req("card-orders")).orders[0].status;
    f.issuer.cards = async () => {
      throw Error("list unavailable");
    };
    await assert.rejects(f.cards.tick(ready), /list unavailable/);
    assert.equal(status(), "issuing");
    f.advance(120);
    f.restart();
    await assert.rejects(f.cards.tick(ready), /list unavailable/);
    assert.equal(status(), "review");
    assert.equal(f.l.row(alice.controller).reserved, q.price);
    f.issuer.cards = original;
    await f.cards.tick(ready);
    assert.equal(status(), "active");
    assert.equal(f.calls, 1);
  } finally {
    f.close();
  }
});
test("multiple matches on a single issuer tag go straight to review", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    const original = f.issuer.cards.bind(f.issuer);
    f.issuer.cards = async () => {
      const [card] = await original();
      return [card, { ...card, id: "other" }];
    };
    await f.cards.tick(ready);
    f.restart();
    await f.cards.tick(ready);
    assert.equal(f.cards.list(f.req("card-orders")).orders[0].status, "review");
    assert.equal(f.l.row(alice.controller).reserved, q.price);
    assert.equal(f.calls, 1);
  } finally {
    f.close();
  }
});
test("lost issuer reply is reconciled after restart without issuing twice or refunding", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    f.lose();
    await assert.rejects(f.cards.tick(ready), /lost response/);
    assert.equal(f.l.row(alice.controller).reserved, "20250000");
    f.restart();
    await f.cards.tick(ready);
    assert.equal(f.calls, 1);
    assert.equal(f.l.row(alice.controller).reserved, "0");
  } finally {
    f.close();
  }
});
test("unknown issuance with no matching card stays reserved across retries", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    f.lose();
    await assert.rejects(f.cards.tick(ready));
    f.hide();
    f.restart();
    await f.cards.tick(ready);
    await f.cards.tick(ready);
    assert.equal(f.calls, 1);
    assert.equal(f.l.row(alice.controller).reserved, "20250000");
    await assert.rejects(f.cards.quote(f.req("card-quote", { openingCents: 1000 })), /earlier/);
  } finally {
    f.close();
  }
});
test("price changes refund a queued reservation exactly once before provider issuance", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const buy = f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" });
    f.cards.buy(buy, ready);
    f.setPrice(2026);
    await f.cards.tick(ready);
    await f.cards.tick(ready);
    f.cards.buy(buy, ready);
    assert.equal(f.calls, 0);
    assert.equal(f.l.row(alice.controller).available, "50000000");
    assert.equal(f.l.row(alice.controller).reserved, "0");
  } finally {
    f.close();
  }
});
test("foreign or expired quotes and insufficient funds cannot reserve any additional money", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    assert.throws(
      () => f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Bob", lastName: "Smith" }, bob), ready),
      /not found/,
    );
    f.advance();
    assert.throws(
      () => f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready),
      /expired/,
    );
    f.l.atomic(() => f.l.change(alice.controller, -50000000n, 0n));
    const fresh = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    assert.throws(
      () => f.cards.buy(f.req("card-buy", { quoteId: fresh.id, firstName: "Alex", lastName: "Smith" }), ready),
      /Insufficient/,
    );
    assert.equal(f.l.row(alice.controller).reserved, "0");
    assert.equal(f.calls, 0);
  } finally {
    f.close();
  }
});
test("an explicit provider rejection returns the reservation once; an HTTP failure does not", async () => {
  for (const category of ["provider_rejected", "http_rejected"] as const) {
    const f = fixture();
    try {
      f.issuer.issue = async () => ({
        httpStatus: category === "http_rejected" ? 500 : 200,
        category,
        code: "FAILED",
        responseHash: "fixture",
        hint: null,
      });
      const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
      f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
      await f.cards.tick(ready);
      f.restart();
      await f.cards.tick(ready);
      assert.equal(
        f.l.row(alice.controller).available,
        category === "provider_rejected" ? "50000000" : "29750000",
      );
      assert.equal(f.l.row(alice.controller).reserved, category === "provider_rejected" ? "0" : "20250000");
    } finally {
      f.close();
    }
  }
});
test("a rejected GBP order keeps only bounded diagnostics across restart and refunds once", async () => {
  const f = fixture("GBP", 8);
  try {
    const fixture = {
      success: false,
      code: 400,
      message: "Invalid parameter",
      errors: { mobile: "Unsupported country code for +447700900123" },
      extra: { token: "DO_NOT_PERSIST" },
    };
    let calls = 0;
    f.issuer.issue = async () => {
      calls++;
      return diagnosticOf(200, JSON.stringify(fixture));
    };
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const o = f.cards.buy(
      f.req("card-buy", {
        quoteId: q.id,
        firstName: "Alex",
        lastName: "Smith",
        mobilePrefix: "+44",
        mobile: "7700900123",
      }),
      ready,
    );
    await f.cards.tick(ready);
    f.restart();
    await f.cards.tick(ready);
    const row = f.l.db.prepare("SELECT detail FROM custody_card_attempt_details WHERE order_id=?").get(o.id)!;
    assert.deepEqual(JSON.parse(String(row.detail)), {
      http: 200,
      code: "400",
      hint: null,
      signals: ["mobile", "calling_code", "region", "unsupported", "invalid", "invalid_parameter"],
    });
    assert.equal(calls, 1);
    assert.equal(f.l.row(alice.controller).available, "50000000");
    assert.equal(f.l.row(alice.controller).reserved, "0");
    assert.doesNotMatch(
      JSON.stringify(f.cards.list(f.req("card-orders"))),
      /DO_NOT_PERSIST|447700|unsupported|signals/,
    );
  } finally {
    f.close();
  }
});
test("approved 0.08% card fee becomes reserved revenue only after successful issuance", async () => {
  const f = fixture();
  try {
    f.cards.config.serviceFeeBps = 8;
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    assert.equal(q.providerCost, "20250000");
    assert.equal(q.serviceFee, "16200");
    assert.equal(q.price, "20266200");
    const buy = f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" });
    f.cards.buy(buy, ready);
    assert.equal(f.l.revenueReserved(), 0n);
    assert.deepEqual(f.inspect().problems, {});
    await f.cards.tick(ready);
    f.restart();
    f.cards.buy(buy, ready);
    await f.cards.tick(ready);
    assert.equal(f.l.row(alice.controller).available, "29733800");
    assert.equal(f.l.revenueReserved(), 16200n);
    assert.equal(f.l.liabilities(), 29750000n);
    assert.deepEqual(f.inspect().problems, {});
    assert.equal(
      f.l.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='veOMNI'").get()!.balance,
      "5670",
    );
    assert.equal(
      f.l.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='depth'").get()!.balance,
      "3240",
    );
    f.l.db.prepare("UPDATE custody_revenue_tracks SET balance='0' WHERE name='veOMNI'").run();
    assert.ok(f.inspect().problems.ledger_reconciliation);
  } finally {
    f.close();
  }
});
test("cancelling a card returns its service fee too and creates no revenue", async () => {
  const f = fixture();
  try {
    f.cards.config.serviceFeeBps = 8;
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const o = f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    f.cards.cancel(f.req("card-cancel", { id: o.id }));
    assert.equal(f.l.row(alice.controller).available, "50000000");
    assert.equal(f.l.revenueReserved(), 0n);
    assert.deepEqual(f.inspect().problems, {});
  } finally {
    f.close();
  }
});

test("GBP orders reserve USD value, require the owner's phone and reconcile once across restart", async () => {
  const f = fixture("GBP");
  try {
    f.cards.config.serviceFeeBps = 8;
    const offer = await f.cards.offer();
    assert.equal(offer.currency, "GBP");
    assert.equal(offer.phoneRequired, true);
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    assert.equal(q.currency, "GBP");
    assert.equal(q.nativeCostCents, 1825);
    assert.equal(q.providerCost, "24040000");
    assert.equal(q.price, "24059232");
    for (const phone of [
      {},
      { mobilePrefix: "44", mobile: "7700900123" },
      { mobilePrefix: "+44", mobile: "bad" },
      { mobilePrefix: "+44", mobile: "+447700900123" },
    ]) {
      assert.throws(
        () =>
          f.cards.buy(
            f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith", ...phone }),
            ready,
          ),
        /mobile|calling code/,
      );
      assert.equal(f.l.row(alice.controller).reserved, "0");
    }
    const buy = f.req("card-buy", {
      quoteId: q.id,
      firstName: "Alex",
      lastName: "Smith",
      mobilePrefix: "+44",
      mobile: "7700 900-123",
    });
    const o = f.cards.buy(buy, ready);
    assert.doesNotMatch(JSON.stringify(o), /7700|mobile|prefix/);
    assert.equal(f.l.row(alice.controller).reserved, "24059232");
    f.restart();
    const persisted = f.l.db
      .prepare(
        "SELECT mobile_prefix,mobile,currency,native_cost,cost,provider FROM custody_card_orders WHERE id=?",
      )
      .get(o.id)!;
    assert.deepEqual(
      { ...persisted },
      {
        mobile_prefix: "+44",
        mobile: "7700900123",
        currency: "GBP",
        native_cost: 1825,
        cost: 2404,
        provider: "fixture",
      },
    );
    const issue = f.issuer.issue.bind(f.issuer);
    f.issuer.issue = async (...args) => {
      assert.deepEqual(args[5], { mobilePrefix: "+44", mobile: "7700900123" });
      return issue(...args);
    };
    f.lose();
    await assert.rejects(f.cards.tick(ready), /lost response/);
    f.restart();
    await f.cards.tick(ready);
    await f.cards.tick(ready);
    assert.equal(f.calls, 1);
    assert.equal(f.l.row(alice.controller).reserved, "0");
    assert.equal(f.l.row(alice.controller).available, "25940768");
    assert.equal(f.l.revenueReserved(), 19232n);
    assert.deepEqual(f.inspect().problems, {});
    assert.equal((await f.cards.history(f.req("card-history", { id: o.id }))).currency, "GBP");
    const contact = f.l.db
      .prepare("SELECT mobile_prefix,mobile FROM custody_card_orders WHERE id=?")
      .get(o.id)!;
    assert.deepEqual({ ...contact }, { mobile_prefix: null, mobile: null });
    assert.deepEqual(
      f.cards.buy(buy, ready),
      o,
      "Replay returns the original saved result without another reservation",
    );
  } finally {
    f.close();
  }
});
test("GBP funding checks native pence and cannot fall back to the USD cost", async () => {
  const f = fixture("GBP");
  try {
    const original = f.issuer.capacity.bind(f.issuer);
    f.issuer.capacity = async (...args) => ({ ...(await original(...args)), balanceCents: 1825 });
    assert.equal(
      (await f.cards.offer()).available,
      true,
      "1825 pence suffices even though the USD price is 2404 cents",
    );
    f.issuer.capacity = async (...args) => ({ ...(await original(...args)), balanceCents: 1824 });
    assert.equal((await f.cards.offer()).available, false);
    f.issuer.capacity = async (...args) => ({ ...(await original(...args)), nativeCostCents: undefined });
    assert.equal((await f.cards.offer()).available, false);
  } finally {
    f.close();
  }
});
test("GBP confirmation requires a matching program and currency, not just a tag and amount", async () => {
  for (const wrong of [
    { currency: "USD" as const, provider: "fixture" },
    { currency: "GBP" as const, provider: "other" },
    { currency: undefined, provider: undefined },
  ]) {
    const f = fixture("GBP");
    try {
      const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
      f.cards.buy(
        f.req("card-buy", {
          quoteId: q.id,
          firstName: "Alex",
          lastName: "Smith",
          mobilePrefix: "+44",
          mobile: "7700900123",
        }),
        ready,
      );
      const original = f.issuer.cards.bind(f.issuer);
      f.issuer.cards = async () => (await original()).map((c) => ({ ...c, ...wrong }));
      await f.cards.tick(ready);
      f.restart();
      await f.cards.tick(ready);
      assert.equal(f.calls, 1);
      assert.equal(f.l.row(alice.controller).reserved, "24040000");
      assert.equal(f.cards.list(f.req("card-orders")).orders[0].status, "review");
      f.issuer.cards = original;
      await f.cards.tick(ready);
      assert.equal(f.l.row(alice.controller).reserved, "0");
    } finally {
      f.close();
    }
  }
});
test("changed native price or phone requirements refunds GBP before any issuance", async () => {
  for (const change of [{ nativeCostCents: 1826 }, { phoneRequired: false }]) {
    const f = fixture("GBP");
    try {
      const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
      const o = f.cards.buy(
        f.req("card-buy", {
          quoteId: q.id,
          firstName: "Alex",
          lastName: "Smith",
          mobilePrefix: "+44",
          mobile: "7700900123",
        }),
        ready,
      );
      const original = f.issuer.capacity.bind(f.issuer);
      f.issuer.capacity = async (...args) => ({ ...(await original(...args)), ...change });
      // Unsupported requirement changes fail closed; a changed valid price refunds the queued order.
      if ("phoneRequired" in change) await assert.rejects(f.cards.tick(ready), /terms need review/);
      else await f.cards.tick(ready);
      assert.equal(f.calls, 0);
      if ("nativeCostCents" in change) {
        assert.equal(f.l.row(alice.controller).available, "50000000");
        assert.equal(
          f.l.db.prepare("SELECT mobile FROM custody_card_orders WHERE id=?").get(o.id)!.mobile,
          null,
        );
      }
    } finally {
      f.close();
    }
  }
});
test("changing the configured program cannot redirect an old quote or queued order", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    f.cards.config.provider = "other";
    assert.throws(
      () => f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready),
      /program changed/,
    );
    f.cards.config.provider = "fixture";
    f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    f.cards.config.provider = "other";
    await f.cards.tick(ready);
    assert.equal(f.calls, 0);
    assert.equal(f.l.row(alice.controller).available, "50000000");
  } finally {
    f.close();
  }
});
test("legacy migration pins old orders to USD and the old program when configured for GBP", async () => {
  const f = fixture();
  try {
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const o = f.cards.buy(f.req("card-buy", { quoteId: q.id, firstName: "Alex", lastName: "Smith" }), ready);
    for (const table of ["custody_card_orders", "custody_card_quotes"]) {
      for (const column of [
        "provider",
        "currency",
        "native_cost",
        "phone_required",
        ...(table.endsWith("orders") ? ["mobile_prefix", "mobile"] : []),
      ])
        f.l.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    const migrated = new CustodyCards(f.l, f.issuer, {
      provider: "v_33afb0",
      currency: "GBP",
      openingMin: 1000,
      openingMax: 50000,
      maxCardFee: 1000,
    });
    const row = f.l.db
      .prepare("SELECT currency,provider,native_cost,cost FROM custody_card_orders WHERE id=?")
      .get(o.id)!;
    assert.deepEqual({ ...row }, { currency: "USD", provider: "v_7a3483", native_cost: 2025, cost: 2025 });
    await migrated.tick(ready);
    assert.equal(f.calls, 0);
    assert.equal(f.l.row(alice.controller).available, "50000000");
  } finally {
    f.close();
  }
});

test("customer quote expiration follows FX expiry and long names cannot reserve funds", async () => {
  const f = fixture("GBP");
  try {
    const original = f.issuer.capacity.bind(f.issuer);
    f.issuer.capacity = async (...args) => ({ ...(await original(...args)), quoteExpires: 1015 });
    const q = await f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    assert.equal(q.expires, 1015);
    assert.throws(
      () =>
        f.cards.buy(
          f.req("card-buy", {
            quoteId: q.id,
            firstName: "A".repeat(20),
            lastName: "B".repeat(20),
            mobilePrefix: "+44",
            mobile: "7700900123",
          }),
          ready,
        ),
      /32 combined/,
    );
    assert.equal(f.l.row(alice.controller).reserved, "0");
    f.issuer.capacity = async (...args) => ({ ...(await original(...args)), quoteExpires: 1004 });
    await assert.rejects(f.cards.quote(f.req("card-quote", { openingCents: 1000 })), /expired/);
  } finally {
    f.close();
  }
});

test("Live 8 bps fee is waived only for a verified holder, with provider price preserved", async () => {
  const f = fixture("GBP", 8);
  try {
    let eligible = false;
    f.cards.holder = async (key) => key === alice.controller && eligible;
    const quote = () => f.cards.quote(f.req("card-quote", { openingCents: 1000 }));
    const before = await quote();
    assert.equal(before.serviceFee, "19232");
    eligible = true;
    const discounted = await quote();
    assert.equal(discounted.serviceFee, "0");
    assert.equal(discounted.providerCost, before.providerCost);
    assert.equal(discounted.price, before.providerCost);
    eligible = false;
    assert.equal((await quote()).price, before.price);
  } finally {
    f.close();
  }
});
