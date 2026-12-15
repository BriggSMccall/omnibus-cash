import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveKeys } from "../../../packages/sdk/src/keys.ts";
import { custodyRequest } from "../../../packages/sdk/src/custodial.ts";
import type { CustodyAction } from "../../../packages/sdk/src/custodial.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { CustodyBills } from "../src/custody/bills.ts";
import { CustodyCards } from "../src/custody/cards.ts";
import type { Issuer } from "../src/buvei.ts";
import { EXPECTED } from "./ledger-audit-fixture.ts";
export const alice = deriveKeys(new Uint8Array(32).fill(66)),
  bob = deriveKeys(new Uint8Array(32).fill(67));
export async function billsFixture(owner = alice) {
  const dir = mkdtempSync(join(tmpdir(), "custody-bills-")),
    path = join(dir, "ledger.sqlite");
  let now = Math.floor(Date.now() / 1000),
    ledger = new CustodyLedger(path, () => now),
    bills = new CustodyBills(ledger, true);
  ledger.bindTreasury(EXPECTED.treasury);
  const req = (action: CustodyAction, fields: Record<string, unknown> = {}, who = owner) =>
    custodyRequest(who, action, fields, now);
  const d = ledger.deposit(req("deposit", { amount: "20000000000" }), () => {});
  ledger.credit(req("confirm-deposit"), d.id, "fixture-credit");
  let issued: Awaited<ReturnType<Issuer["cards"]>> = [];
  const issuer: Issuer = {
    configured: true,
    async capacity() {
      return {
        authorized: true,
        balanceCents: 2000000,
        slots: 10,
        costCents: 1000000,
        minCents: 1000000,
        topupFeeRate: 0,
      };
    },
    async issue(_p, tag) {
      issued = [{ id: "fixture-issued", last4: "4242", status: "ENABLE", balanceCents: 1000000, tags: [tag] }];
      return { httpStatus: 200, category: "accepted", code: "200", responseHash: null, hint: null };
    },
    async cards() {
      return issued;
    },
    async details() {
      throw Error("unused");
    },
    async purchases() {
      return [];
    },
    async lock() {},
    async recharge() {
      throw Error("unused");
    },
    async ping() {},
  };
  const cards = new CustodyCards(ledger, issuer, {
    provider: "fixture",
    openingMin: 1000000,
    openingMax: 1000000,
    maxCardFee: 0,
    serviceFeeBps: 8,
  });
  const quote = await cards.quote(req("card-quote", { openingCents: 1000000 }));
  cards.buy(req("card-buy", { quoteId: quote.id, firstName: "Alex", lastName: "Smith" }), () => {});
  await cards.tick(() => {});
  const terms = {
    id: "test-w1",
    termWeeks: 1,
    discountPPM: 10000,
    capFace: "50000000",
    opensAt: now,
    closesAt: now + 60,
  };
  return {
    dir,
    path,
    get ledger() {
      return ledger;
    },
    get bills() {
      return bills;
    },
    get now() {
      return now;
    },
    req,
    terms,
    advance(seconds: number) {
      now += seconds;
    },
    restart(enabled = true) {
      ledger.db.close();
      ledger = new CustodyLedger(path, () => now);
      bills = new CustodyBills(ledger, enabled);
    },
    close() {
      ledger.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
