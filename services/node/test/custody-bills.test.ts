import { alice, bob, billsFixture } from "./custody-bills-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectBillLedger } from "../../../tools/bills-audit.mjs";
import { inspectLedger, EXPECTED } from "./ledger-audit-fixture.ts";
import { manageBills } from "../../../tools/custody-bills-manage.ts";
import { custodyRoutes } from "../src/custody/main.ts";
import type { CustodySettlement } from "../src/custody/chain.ts";
import { localFetch } from "../src/http.ts";
test("Bills move only earned treasury allocation, reserve full reward and conserve liabilities through maturity", async () => {
  const f = await billsFixture();
  try {
    const tracks = () =>
      Object.fromEntries(
        f.ledger.db
          .prepare("SELECT name,balance FROM custody_revenue_tracks")
          .all()
          .map((r) => [r.name, r.balance]),
      );
    const before = tracks(),
      total = f.ledger.liabilities();
    assert.equal(before.treasury, "800000");
    f.bills.fund(f.terms, () => {});
    assert.equal(tracks().treasury, "300000");
    for (const key of Object.keys(before).filter((k) => k !== "treasury"))
      assert.equal(tracks()[key], before[key]);
    assert.equal(f.ledger.liabilities(), total);
    assert.deepEqual(inspectLedger(f.path, f.now).problems, {});
    const buy = f.req("bill-buy", { seriesId: f.terms.id, face: "10000000", expectedPrice: "9900000" });
    const p = f.bills.buy(buy, () => {});
    assert.equal(p.reward, "100000");
    assert.equal(f.ledger.billsReserved(), 10400000n);
    assert.equal(f.ledger.liabilities(), total);
    assert.throws(() => f.bills.redeem(f.req("bill-redeem", { id: p.id })), /not matured/);
    f.advance(60);
    f.bills.releaseClosed();
    f.bills.releaseClosed();
    assert.equal(tracks().treasury, "700000");
    assert.equal(f.ledger.billsReserved(), 10000000n);
    assert.deepEqual(inspectLedger(f.path, f.now).problems, {});
    f.advance(604800);
    const available = f.ledger.row(alice.controller).available;
    f.bills.redeem(f.req("bill-redeem", { id: p.id }));
    assert.equal(f.ledger.row(alice.controller).available, String(BigInt(available) + 10000000n));
    assert.equal(f.ledger.billsReserved(), 0n);
    assert.equal(f.ledger.liabilities(), total);
    assert.deepEqual(inspectLedger(f.path, f.now).problems, {});
  } finally {
    f.close();
  }
});
test("lost responses and restart never fund, buy or redeem twice; pause does not strand matured positions", async () => {
  const f = await billsFixture();
  try {
    const funded = f.bills.fund(f.terms, () => {});
    assert.deepEqual(
      f.bills.fund(f.terms, () => {
        throw Error("Must replay before readiness");
      }),
      funded,
    );
    const r = f.req("bill-buy", { seriesId: f.terms.id, face: "10000000", expectedPrice: "9900000" }),
      p = f.bills.buy(r, () => {}),
      after = f.ledger.row(alice.controller).available;
    f.advance(121);
    f.restart(false);
    assert.deepEqual(
      f.bills.buy(r, () => {
        throw Error("Must not re-buy");
      }),
      p,
    );
    assert.equal(f.ledger.row(alice.controller).available, after);
    assert.throws(
      () =>
        f.bills.buy(
          f.req("bill-buy", { seriesId: f.terms.id, face: "10000000", expectedPrice: "9900000" }),
          () => {},
        ),
      /paused/,
    );
    f.advance(604800);
    const redeem = f.req("bill-redeem", { id: p.id }),
      paid = f.bills.redeem(redeem);
    const balance = f.ledger.row(alice.controller).available;
    f.advance(121);
    f.restart(false);
    assert.deepEqual(f.bills.redeem(redeem), paid);
    f.bills.redeem(f.req("bill-redeem", { id: p.id }));
    assert.equal(f.ledger.row(alice.controller).available, balance);
    f.bills.releaseClosed();
    assert.equal(inspectBillLedger(f.ledger.db).ok, true);
  } finally {
    f.close();
  }
});
test("unfunded capacity, changed terms, stale prices, fractions and overselling cannot create obligations", async () => {
  const f = await billsFixture();
  try {
    assert.throws(() => f.bills.fund({ ...f.terms, capFace: "100000000" }, () => {}), /Insufficient earned/);
    assert.equal(f.ledger.billsReserved(), 0n);
    f.bills.fund(f.terms, () => {});
    assert.throws(() => f.bills.fund({ ...f.terms, discountPPM: 20000 }, () => {}), /immutable/);
    for (const fields of [
      { face: "1", expectedPrice: "1" },
      { face: "10000000", expectedPrice: "9800000" },
      { face: "51000000", expectedPrice: "50490000" },
    ])
      assert.throws(() => f.bills.buy(f.req("bill-buy", { seriesId: f.terms.id, ...fields }), () => {}));
    assert.throws(
      () =>
        f.bills.buy(
          f.req("bill-buy", { seriesId: f.terms.id, face: "10000000", expectedPrice: "9900000" }, bob),
          () => {},
        ),
      /Insufficient available/,
    );
    const good = { seriesId: f.terms.id, face: "50000000", expectedPrice: "49500000" };
    f.bills.buy(f.req("bill-buy", good), () => {});
    assert.throws(
      () => f.bills.buy(f.req("bill-buy", { ...good, face: "1000000", expectedPrice: "990000" }), () => {}),
      /capacity/,
    );
    assert.equal(inspectBillLedger(f.ledger.db).ok, true);
    assert.deepEqual(inspectLedger(f.path, f.now).problems, {});
  } finally {
    f.close();
  }
});
test("redemption is owner-scoped; forged authorization and early/closed sales are rejected", async () => {
  const f = await billsFixture();
  try {
    f.bills.fund({ ...f.terms, opensAt: f.now + 10 }, () => {});
    const fields = { seriesId: f.terms.id, face: "10000000", expectedPrice: "9900000" };
    assert.throws(() => f.bills.buy(f.req("bill-buy", fields), () => {}), /not open/);
    f.advance(10);
    const p = f.bills.buy(f.req("bill-buy", fields), () => {});
    assert.throws(() => f.bills.redeem(f.req("bill-redeem", { id: p.id }, bob)), /not found/);
    assert.throws(() => f.bills.positions({ ...f.req("bill-positions"), key: bob.controller }), /signature/);
    assert.equal(f.bills.positions(f.req("bill-positions", {}, bob)).positions.length, 0);
    f.advance(50);
    assert.throws(() => f.bills.buy(f.req("bill-buy", fields), () => {}), /not open/);
    const api = localFetch(
      custodyRoutes(
        f.ledger,
        {
          state: async () => ({
            reserve: 10000000000n,
            liabilities: f.ledger.liabilities(),
            payerLamports: 20000000n,
          }),
          treasury: { address: EXPECTED.treasury },
          treasuryToken: EXPECTED.token,
          payer: { address: EXPECTED.payer },
        } as unknown as CustodySettlement,
        true,
        undefined,
        f.bills,
      ).routes,
    );
    assert.equal(
      (await api("http://fixture/bill-buy", { method: "POST", body: JSON.stringify(fields) })).status,
      401,
    );
    const r = await api("http://fixture/bill-positions", {
      method: "POST",
      body: JSON.stringify(f.req("bill-positions")),
    });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as { positions: { id: string }[] }).positions[0].id, p.id);
  } finally {
    f.close();
  }
});
test("all terms, partial sales and full sales keep sold commitments isolated from unused budgets", async () => {
  for (const weeks of [1, 4, 13, 26]) {
    const f = await billsFixture();
    try {
      f.bills.fund({ ...f.terms, termWeeks: weeks }, () => {});
      const p = f.bills.buy(
        f.req("bill-buy", { seriesId: f.terms.id, face: "50000000", expectedPrice: "49500000" }),
        () => {},
      );
      f.advance(60 + weeks * 604800 - 1);
      assert.throws(() => f.bills.redeem(f.req("bill-redeem", { id: p.id })), /not matured/);
      f.advance(1);
      f.bills.redeem(f.req("bill-redeem", { id: p.id }));
      f.bills.releaseClosed();
      assert.equal(f.ledger.billsReserved(), 0n);
      assert.equal(inspectBillLedger(f.ledger.db).ok, true);
    } finally {
      f.close();
    }
  }
  const f = await billsFixture();
  try {
    f.bills.fund(f.terms, () => {});
    f.advance(60);
    f.bills.releaseClosed();
    assert.equal(f.ledger.billsReserved(), 0n);
    assert.equal(
      f.ledger.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()!.balance,
      "800000",
    );
  } finally {
    f.close();
  }
});
test("monitor detects damaged reserves and orphan records; operator preview is read-only", async () => {
  const f = await billsFixture();
  try {
    const file = join(f.dir, "terms.json");
    writeFileSync(file, JSON.stringify(f.terms));
    const before = f.ledger.db.prepare("SELECT total_changes() n").get()!.n;
    const report = await manageBills(file, false, { CUSTODY_DB_PATH: f.path });
    assert.equal(report.rewardBudget, "500000");
    assert.equal(f.ledger.db.prepare("SELECT total_changes() n").get()!.n, before);
    assert.equal(f.ledger.billsReserved(), 0n);
    f.bills.fund(f.terms, () => {});
    f.ledger.db.exec("UPDATE custody_bill_series SET balance='499999'");
    assert.equal(inspectBillLedger(f.ledger.db).ok, false);
    assert.ok(inspectLedger(f.path, f.now).problems.ledger_reconciliation);
  } finally {
    f.close();
  }
});
test("positions paginate beyond 50 and isolate owners while new purchases arrive", async () => {
  const f = await billsFixture();
  try {
    f.bills.fund({ ...f.terms, capFace: "100000000", discountPPM: 5000 }, () => {});
    for (let i = 0; i < 70; i++)
      f.bills.buy(
        f.req("bill-buy", { seriesId: f.terms.id, face: "1000000", expectedPrice: "995000" }),
        () => {},
      );
    const first = f.bills.positions(f.req("bill-positions"));
    assert.equal(first.positions.length, 50);
    assert.ok(first.nextCursor);
    const added = f.bills.buy(
      f.req("bill-buy", { seriesId: f.terms.id, face: "1000000", expectedPrice: "995000" }),
      () => {},
    );
    const next = f.bills.positions(f.req("bill-positions", { cursor: first.nextCursor }));
    assert.equal(next.positions.length, 20);
    assert.equal(next.nextCursor, null);
    const ids = [...first.positions, ...next.positions].map((p) => p.id);
    assert.equal(new Set(ids).size, 70);
    assert.ok(!ids.includes(added.id));
    assert.equal(f.bills.positions(f.req("bill-positions", {}, bob)).positions.length, 0);
    assert.throws(() => f.bills.positions(f.req("bill-positions", { cursor: "0" })), /cursor/);
    assert.equal(inspectBillLedger(f.ledger.db).ok, true);
  } finally {
    f.close();
  }
});
test("funding and sales guards roll back atomically, including failed readiness and expired authorizations", async () => {
  const f = await billsFixture();
  try {
    const total = f.ledger.liabilities(),
      treasury = f.ledger.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()!
        .balance;
    assert.throws(
      () =>
        f.bills.fund(f.terms, () => {
          throw Error("paused");
        }),
      /paused/,
    );
    assert.equal(f.ledger.billsReserved(), 0n);
    assert.equal(
      f.ledger.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()!.balance,
      treasury,
    );
    f.bills.fund(f.terms, () => {});
    const fields = { seriesId: f.terms.id, face: "10000000", expectedPrice: "9900000" };
    assert.throws(
      () =>
        f.bills.buy(f.req("bill-buy", fields), () => {
          throw Error("paused");
        }),
      /paused/,
    );
    assert.equal(f.ledger.db.prepare("SELECT COUNT(*) n FROM custody_bill_positions").get()!.n, 0);
    const stale = f.req("bill-buy", fields);
    f.advance(121);
    assert.throws(() => f.bills.buy(stale, () => {}), /expired/);
    assert.equal(f.ledger.liabilities(), total);
    f.bills.releaseClosed();
    assert.equal(inspectBillLedger(f.ledger.db).ok, true);
  } finally {
    f.close();
  }
});
