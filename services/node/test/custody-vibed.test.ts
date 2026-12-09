import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveKeys } from "../../../packages/sdk/src/keys.ts";
import { custodyRequest, type CustodyAction } from "../../../packages/sdk/src/custodial.ts";
import { protectedActions } from "../../../packages/sdk/src/quantum.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { CustodyCards } from "../src/custody/cards.ts";
import { Buvei } from "../src/buvei.ts";
import { VIBED, VibedOnline } from "../src/custody/vibed.ts";
import { fakeVibed } from "./vibed-fixture.ts";

const ready = () => {};
const owner = deriveKeys(new Uint8Array(32).fill(11));
const other = deriveKeys(new Uint8Array(32).fill(12));
function fixture() {
  let now = 1000;
  const ledger = new CustodyLedger(":memory:", () => now);
  const { state, connect } = fakeVibed(ledger);
  const buvei = new Buvei();
  function create() {
    const vibed = connect();
    return new CustodyCards(ledger, buvei, {
      vibed,
      provider: vibed.program,
      currency: "USD",
      openingMin: 1000,
      openingMax: 50000,
      maxCardFee: 1015,
      serviceFeeBps: 8,
    });
  }
  let cards = create();
  const req = (action: CustodyAction, fields = {}, who = owner) => custodyRequest(who, action, fields, now);
  const dep = ledger.deposit(req("deposit", { amount: "21000000" }), ready);
  ledger.credit(req("confirm-deposit"), dep.id, "test");
  return {
    ledger,
    state,
    req,
    get cards() {
      return cards;
    },
    restart() {
      cards = create();
    },
    advance() {
      now += 610;
    },
    row: () => ledger.row(owner.controller),
    order: () => cards.list(req("card-orders")).orders[0],
    close: () => ledger.db.close(),
    async buy() {
      const q = await cards.quote(req("card-quote", { openingCents: 1000 }));
      assert.equal(q.online, true);
      assert.equal(q.price, "20546424");
      assert.throws(() => cards.buy(req("card-buy", { quoteId: q.id }), ready), /Online/);
      const fields = { quoteId: q.id, product: "online" };
      const o = cards.buy(req("card-buy", fields), ready);
      assert.equal(cards.buy(req("card-buy", fields), ready).id, o.id);
      assert.equal(ledger.row(owner.controller).reserved, q.price);
      return o;
    },
    async tick(n = 1) {
      for (let i = 0; i < n; i++) await cards.tick(ready);
    },
  };
}

test("Online pilot requires the exact issuer cost and checks it again before spending", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.cards.config.firstBuyer = owner.controller;
  for (const balance of [0, 20.52]) {
    f.state.balance = balance;
    const offer = await f.cards.offer();
    assert.equal(offer.available, false);
    assert.equal(offer.pilotOnly, false);
    await assert.rejects(f.cards.quote(f.req("card-quote", { openingCents: 1000 })), /cannot accept/);
    assert.equal(f.row().available, "21000000");
    assert.equal(f.row().reserved, "0");
  }
  f.state.balance = 20.53;
  assert.equal((await f.cards.offer()).pilotOnly, true);
  await f.buy();
  f.state.balance = 20.52;
  await f.tick();
  assert.equal(f.state.issued, 0);
  assert.equal(f.state.loads, 0);
  assert.equal(f.order().status, "refunded");
  assert.equal(f.row().available, "21000000");
  assert.equal(f.row().reserved, "0");
});

test("a single prefunded Online issue consumes the opening budget, keeping new sales closed", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.cards.config.firstBuyer = owner.controller;
  f.state.balance = 20.53;
  await f.buy();
  await f.tick();
  f.state.balance = 10.48;
  await f.tick();
  f.state.balance = 0;
  await f.tick();
  assert.equal(f.state.issued, 1);
  assert.equal(f.state.loads, 1);
  assert.equal(f.order().status, "active");
  assert.equal(f.row().available, "453576");
  assert.equal((await f.cards.offer()).available, false);
  f.state.balance = 20.53;
  assert.equal((await f.cards.offer()).available, true);
});

test("Online reconciles issue and load once after lost replies and worker recreation", async (t) => {
  const f = fixture();
  t.after(f.close);
  const { id } = await f.buy();
  f.state.lostIssue = true;
  await assert.rejects(f.tick(), /confirmation/);
  f.restart();
  await f.tick();
  f.state.lostLoad = true;
  await assert.rejects(f.tick(), /confirmation/);
  f.restart();
  f.state.pending = true;
  await f.tick();
  assert.equal(f.row().reserved, "20546424");
  f.state.pending = false;
  await f.tick(2);
  assert.equal(f.order().status, "active");
  assert.equal(f.row().reserved, "0");
  assert.equal(f.row().available, "453576");
  assert.equal(f.ledger.revenueReserved(), 16424n);
  assert.equal(f.state.issued, 1);
  assert.equal(f.state.loads, 1);
  const record = f.ledger.db.prepare("SELECT * FROM custody_card_orders WHERE id=?").get(id)!;
  assert.equal(record.first_name, "");
  assert.equal(record.last_name, "");
  assert.equal(record.mobile, null);
  assert.ok(protectedActions.has("card-codes"));
  await assert.rejects(f.cards.codes(f.req("card-codes", { id }, other)), /not found/);
  await assert.rejects(f.cards.details(f.req("card-details", { id }, other)), /not found/);
  assert.equal((await f.cards.codes(f.req("card-codes", { id }))).codes.length, 1);
  assert.equal((await f.cards.details(f.req("card-details", { id }))).year, "2030");
  f.state.wrongRef = true;
  await assert.rejects(f.cards.details(f.req("card-details", { id })), /confirmation/);
});

test("the signed quote is checked again before issuance and explicit refusal releases the fee", async (t) => {
  for (const key of ["wrongPrice", "refused"] as const) {
    const f = fixture();
    t.after(f.close);
    await f.buy();
    f.state[key] = true;
    await f.tick(3);
    f.restart();
    await f.tick();
    assert.equal(f.state.issued, key === "refused" ? 1 : 0);
    assert.equal(f.state.loads, 0);
    assert.equal(f.order().status, "refunded");
    assert.equal(f.row().available, "21000000");
    assert.equal(f.row().reserved, "0");
    assert.equal(f.ledger.revenueReserved(), 0n);
  }
});

test("duplicate matches or incorrect load amount never activate a card or send a second POST", async (t) => {
  const f = fixture();
  t.after(f.close);
  await f.buy();
  f.state.lostIssue = true;
  f.state.duplicate = true;
  await assert.rejects(f.tick(), /confirmation/);
  await f.tick(2);
  assert.equal(f.order().status, "review");
  assert.equal(f.state.loads, 0);
  const g = fixture();
  t.after(g.close);
  await g.buy();
  g.state.wrongAmount = true;
  await g.tick(5);
  assert.equal(g.order().status, "review");
  assert.equal(g.state.loads, 1);
  assert.equal(g.row().reserved, "20546424");
});

test("a failed initial load remains reserved until a full documented return", async (t) => {
  const f = fixture();
  t.after(f.close);
  await f.buy();
  f.state.failLoad = true;
  await f.tick();
  await assert.rejects(f.tick(), /confirmation/);
  f.restart();
  f.advance();
  await f.tick(3);
  assert.equal(f.state.loads, 1);
  assert.equal(f.order().status, "review");
  assert.equal(f.row().reserved, "20546424");
  f.state.failed = true;
  await f.tick();
  assert.equal(f.order().status, "review");
  f.state.refunded = true;
  await f.tick(2);
  assert.equal(f.order().status, "refunded");
  assert.equal(f.row().available, "21000000");
  assert.equal(f.ledger.revenueReserved(), 0n);
});

test("separate test and live credentials and programs, including a provider switch", async (t) => {
  const f = fixture();
  t.after(f.close);
  assert.throws(() => new VibedOnline(f.ledger, "vbd_test_" + "x".repeat(32), "live"), /environment/);
  assert.throws(() => new VibedOnline(f.ledger, "vbd_live_" + "x".repeat(32), "test"), /environment/);
  f.state.wrongMode = true;
  assert.equal((await f.cards.offer()).available, false);
  f.state.wrongMode = false;
  await f.buy();
  const switched = new CustodyCards(f.ledger, new Buvei(), {
    provider: VIBED,
    currency: "USD",
    openingMin: 1000,
    openingMax: 50000,
    maxCardFee: 1015,
  });
  await switched.tick(ready);
  assert.equal(f.order().status, "refunded");
  assert.equal(f.state.issued, 0);
});

test("orders and controls keep using their original provider for the life of a card", async (t) => {
  const f = fixture();
  t.after(f.close);
  const { id } = await f.buy();
  await f.tick(3);
  const legacy = new Buvei();
  let oldLocks = 0;
  legacy.lock = async () => {
    oldLocks++;
  };
  const cards = new CustodyCards(f.ledger, legacy, { ...f.cards.config, provider: "previous" });
  cards.lock(f.req("card-lock", { id, locked: true }));
  await cards.tick(ready);
  assert.equal(f.state.controls, 1);
  assert.equal(oldLocks, 0);
  f.ledger.db.prepare("UPDATE custody_card_orders SET provider='previous' WHERE id=?").run(id);
  cards.lock(f.req("card-lock", { id, locked: false }));
  await cards.tick(ready);
  assert.equal(f.state.controls, 1);
  assert.equal(oldLocks, 1);
});

test("first order is restricted to the pilot account until funding is confirmed", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.cards.config.firstBuyer = owner.controller;
  const price = () => f.cards.quote(f.req("card-quote", { openingCents: 1000 }, other));
  assert.equal((await f.cards.offer()).available, false);
  assert.equal((await f.cards.offer()).pilotOnly, true);
  assert.equal(f.cards.list(f.req("card-orders")).pilotBuyer, true);
  assert.equal(f.cards.list(f.req("card-orders", {}, other)).pilotBuyer, false);
  await assert.rejects(price(), /issuer verification/);
  await assert.rejects(f.cards.quote(f.req("card-quote", { openingCents: 2000 })), /issuer verification/);
  await f.buy();
  await f.tick(2);
  await assert.rejects(price(), /issuer verification/);
  await f.tick();
  assert.equal((await f.cards.offer()).available, true);
  assert.equal((await price()).price, "20546424");
});

test("live one-cent opening credit: resume an issued card under review without a second order", async (t) => {
  const f = fixture();
  t.after(f.close);
  const { id } = await f.buy();
  await f.tick();
  f.ledger.db.prepare("UPDATE custody_card_orders SET status='review' WHERE id=?").run(id);
  f.state.balance = 10.65;
  f.state.initial = 0.01;
  f.state.extraCent = true;
  f.state.asOf = new Date(990000).toISOString();
  f.restart();
  await f.tick();
  assert.equal(f.state.issued, 1);
  assert.equal(f.state.loads, 1);
  f.restart();
  await f.tick(2);
  assert.equal(f.row().reserved, "20546424");
  f.state.asOf = new Date(1000000).toISOString();
  f.state.pendingLoad = true;
  await f.tick();
  assert.equal(f.row().reserved, "20546424");
  f.state.pendingLoad = false;
  await f.tick(2);
  assert.equal(f.order().status, "active");
  assert.equal(f.row().reserved, "0");
  assert.equal(f.state.issued, 1);
  assert.equal(f.state.loads, 1);
  assert.equal(f.row().available, "453576");
  assert.equal((await f.cards.history(f.req("card-history", { id }))).balanceCents, 1001);
});

test("unexplained prior funds, pending loads and activity never trigger a card top-up", async (t) => {
  for (const changes of [
    { initial: 0.02 },
    { initial: 0.01, oldTransaction: true },
    { initial: 0.01, pendingLoad: true },
    { balance: 10.47 },
  ]) {
    const f = fixture();
    t.after(f.close);
    await f.buy();
    await f.tick();
    Object.assign(f.state, changes);
    await f.tick(2);
    assert.equal(f.state.loads, 0);
    assert.equal(f.state.issued, 1);
    assert.equal(f.order().status, "review");
    assert.equal(f.row().reserved, "20546424");
  }
});

test("wrong debit or unexplained extra cent cannot finalize the order", async (t) => {
  for (const changes of [{ wrongDebit: true }, { extraCent: true }]) {
    const f = fixture();
    t.after(f.close);
    Object.assign(f.state, changes);
    await f.buy();
    await f.tick(4);
    assert.equal(f.order().status, "review");
    assert.equal(f.state.loads, 1);
    assert.equal(f.row().reserved, "20546424");
  }
});

test("migrates the production Online issue table without recreating existing intents", async (t) => {
  const ledger = new CustodyLedger(":memory:");
  t.after(() => ledger.db.close());
  ledger.db.exec(
    "CREATE TABLE custody_vibed_issues(order_id TEXT PRIMARY KEY,remote TEXT UNIQUE,phase TEXT NOT NULL,updated INTEGER NOT NULL); INSERT INTO custody_vibed_issues VALUES ('saved', 'remote', 'issued', 1000)",
  );
  fakeVibed(ledger).connect();
  fakeVibed(ledger).connect();
  const r = ledger.db.prepare("SELECT * FROM custody_vibed_issues WHERE order_id='saved'").get()!;
  assert.equal(r.remote, "remote");
  assert.equal(r.phase, "issued");
  assert.equal(r.starting_cents, 0);
  assert.equal(r.load_at, null);
});

test("confirmed USD 10.01 credit plus USD 0.01 initial balance settles the same USD 10 order once", async (t) => {
  const f = fixture();
  t.after(f.close);
  const { id } = await f.buy();
  f.state.initial = 0.01;
  f.state.finalBalance = 10.02;
  f.state.balance = 20.7;
  await f.tick(2);
  f.state.balance = 0.17;
  f.state.asOf = new Date(1000000).toISOString();
  f.ledger.db.prepare("UPDATE custody_card_orders SET status='review' WHERE id=?").run(id);
  f.state.topups = [
    { type: "topup", id: "load1", amount_usd: 10.01, description: "Card funding", status: "success" },
  ];
  f.state.staleActivity = true;
  await f.tick();
  assert.equal(f.row().reserved, "20546424");
  f.state.staleActivity = false;
  f.restart();
  await f.tick(4);
  assert.equal(f.order().status, "active");
  assert.equal(f.row().reserved, "0");
  assert.equal(f.row().available, "453576");
  const history = await f.cards.history(f.req("card-history", { id }));
  assert.equal(history.balanceCents, 1002);
  assert.equal(history.transactions[0].amountCents, 1001);
  assert.equal(f.ledger.revenueReserved(), 16424n);
  assert.equal(f.state.issued, 1);
  assert.equal(f.state.loads, 1);
  assert.equal((await f.cards.offer()).available, false);
});

test("a two-cent surplus needs exact credit evidence and exact partner debits", async (t) => {
  const good = { id: "load1", type: "topup", status: "success", amount_usd: 10.01 };
  for (const topups of [
    [],
    [good, good],
    [{ ...good, type: "refund" }],
    [{ ...good, status: "failed" }],
    [{ ...good, amount_usd: 10 }],
    [{ ...good, amount_usd: 10.02 }],
  ]) {
    const f = fixture();
    t.after(f.close);
    await f.buy();
    Object.assign(f.state, { initial: 0.01, finalBalance: 10.02, topups });
    await f.tick(4);
    assert.equal(f.order().status, "review");
    assert.equal(f.state.loads, 1);
    assert.equal(f.row().reserved, "20546424");
    assert.equal(f.ledger.revenueReserved(), 0n);
  }
});
