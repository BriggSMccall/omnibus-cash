import { randomUUID } from "node:crypto";
import type {
  CustodyRequest,
  CustodyBillSeries,
  CustodyBillPosition,
} from "../../../../packages/sdk/src/custodial.ts";
import { HttpError } from "../http.ts";
import { CustodyLedger, amount } from "./ledger.ts";
import { billPrice, BILL_TERMS_WEEKS } from "./economics.ts";

const WEEK = 7 * 86400;
export type BillTerms = {
  id: string;
  termWeeks: number;
  discountPPM: number;
  capFace: string;
  opensAt: number;
  closesAt: number;
};
export type BillSeriesRow = BillTerms & {
  maturesAt: number;
  soldFace: string;
  budget: string;
  balance: string;
  released: number;
  at: number;
};
type PositionRow = {
  id: string;
  owner: string;
  series: string;
  face: string;
  price: string;
  status: "held" | "redeemed";
  at: number;
  redeemedAt: number | null;
};

export function validateBillTerms(t: BillTerms) {
  if (
    !t ||
    Object.keys(t).sort().join(",") !== "capFace,closesAt,discountPPM,id,opensAt,termWeeks" ||
    typeof t.id !== "string" ||
    !/^[a-z0-9][a-z0-9-]{2,63}$/.test(t.id) ||
    !BILL_TERMS_WEEKS.includes(t.termWeeks as 1 | 4 | 13 | 26) ||
    !Number.isSafeInteger(t.discountPPM) ||
    t.discountPPM <= 0 ||
    t.discountPPM >= 1000000
  )
    throw new HttpError(400, "Invalid Bill terms.");
  const cap = amount(t.capFace);
  if (cap % 1000000n !== 0n) throw new HttpError(400, "Bill face must be whole USDC.");
  if (
    !Number.isSafeInteger(t.opensAt) ||
    !Number.isSafeInteger(t.closesAt) ||
    t.opensAt < 0 ||
    t.closesAt <= t.opensAt ||
    t.closesAt - t.opensAt > WEEK ||
    !Number.isSafeInteger(t.closesAt + t.termWeeks * WEEK)
  )
    throw new HttpError(400, "Use a sale window of at most seven days.");
  return { cap, budget: cap - billPrice(cap, BigInt(t.discountPPM)) };
}

/** Prefunded bills: every promised reward is moved from earned treasury revenue before sale. */
export class CustodyBills {
  readonly ledger: CustodyLedger;
  readonly enabled: boolean;
  constructor(ledger: CustodyLedger, enabled = false) {
    this.ledger = ledger;
    this.enabled = enabled;
    ledger.db.exec(`
      CREATE TABLE IF NOT EXISTS custody_bill_series (
        id TEXT PRIMARY KEY,termWeeks INTEGER NOT NULL,discountPPM INTEGER NOT NULL,capFace TEXT NOT NULL,
        opensAt INTEGER NOT NULL,closesAt INTEGER NOT NULL,maturesAt INTEGER NOT NULL,soldFace TEXT NOT NULL DEFAULT '0',
        budget TEXT NOT NULL,balance TEXT NOT NULL,released INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS custody_bill_positions (
        id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES custody_accounts(key),series TEXT NOT NULL REFERENCES custody_bill_series(id),
        face TEXT NOT NULL,price TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'held',at INTEGER NOT NULL,redeemedAt INTEGER);
      CREATE TABLE IF NOT EXISTS custody_bill_funding (
        series TEXT NOT NULL REFERENCES custody_bill_series(id),kind TEXT NOT NULL CHECK(kind IN ('fund','release')),
        track TEXT NOT NULL CHECK(track='treasury'),amount TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(series,kind));
      CREATE INDEX IF NOT EXISTS custody_bill_owner ON custody_bill_positions(owner,at);
    `);
  }
  private row(id: unknown): BillSeriesRow {
    if (typeof id !== "string") throw new HttpError(400, "Choose a Bill series.");
    const s = this.ledger.db.prepare("SELECT * FROM custody_bill_series WHERE id=?").get(id) as unknown as
      BillSeriesRow | undefined;
    if (!s) throw new HttpError(404, "Bill series not found.");
    return s;
  }
  /** Operator-only in-process method, deliberately NOT an HTTP route. Default CLI is dry-run. */
  preview(t: BillTerms) {
    const { budget } = validateBillTerms(t);
    const available = BigInt(
      String(
        this.ledger.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()
          ?.balance ?? "0",
      ),
    );
    return {
      terms: t,
      maturesAt: t.closesAt + t.termWeeks * WEEK,
      fundingTrack: "treasury",
      rewardBudget: String(budget),
      treasuryRevenueAvailable: String(available),
      canFund: available >= budget,
    };
  }
  fund(t: BillTerms, ready: () => void) {
    const { budget } = validateBillTerms(t);
    return this.ledger.atomic(() => {
      const old = this.ledger.db
        .prepare("SELECT * FROM custody_bill_series WHERE id=?")
        .get(t.id) as unknown as BillSeriesRow | undefined;
      if (old) {
        if (Object.entries(t).some(([k, v]) => old[k as keyof BillTerms] !== v))
          throw new HttpError(409, "This series ID already has different immutable terms.");
        return this.view(old);
      }
      if (t.closesAt <= this.ledger.now()) throw new HttpError(400, "The sale window has already closed.");
      ready();
      const available = BigInt(
        String(
          this.ledger.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()
            ?.balance ?? "0",
        ),
      );
      if (available < budget)
        throw new HttpError(409, "Insufficient earned treasury revenue to cover the full Bill reward budget.");
      this.ledger.db
        .prepare("UPDATE custody_revenue_tracks SET balance=? WHERE name='treasury'")
        .run(String(available - budget));
      this.ledger.db
        .prepare(
          "INSERT INTO custody_bill_series(id,termWeeks,discountPPM,capFace,opensAt,closesAt,maturesAt,budget,balance,at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          t.id,
          t.termWeeks,
          t.discountPPM,
          t.capFace,
          t.opensAt,
          t.closesAt,
          t.closesAt + t.termWeeks * WEEK,
          String(budget),
          String(budget),
          this.ledger.now(),
        );
      this.ledger.db
        .prepare("INSERT INTO custody_bill_funding VALUES (?,'fund','treasury',?,?)")
        .run(t.id, String(budget), this.ledger.now());
      return this.view(this.row(t.id));
    });
  }
  private view(s: BillSeriesRow): CustodyBillSeries {
    const now = this.ledger.now(),
      remaining = BigInt(s.capFace) - BigInt(s.soldFace);
    return {
      id: s.id,
      termWeeks: s.termWeeks,
      discountPPM: s.discountPPM,
      capFace: s.capFace,
      remainingFace: String(remaining),
      opensAt: s.opensAt,
      closesAt: s.closesAt,
      maturesAt: s.maturesAt,
      unitPrice: String(billPrice(1000000n, BigInt(s.discountPPM))),
      fundingTrack: "treasury",
      available: this.enabled && now >= s.opensAt && now < s.closesAt && !s.released && remaining > 0n,
      status:
        now >= s.maturesAt
          ? "matured"
          : now >= s.closesAt
            ? "closed"
            : now < s.opensAt
              ? "scheduled"
              : remaining === 0n
                ? "sold-out"
                : "selling",
    };
  }
  series() {
    return {
      enabled: this.enabled,
      model: "prefunded-treasury-revenue",
      series: (
        this.ledger.db
          .prepare("SELECT * FROM custody_bill_series ORDER BY at DESC,rowid DESC LIMIT 100")
          .all() as unknown as BillSeriesRow[]
      ).map((s) => this.view(s)),
    };
  }
  private position(p: PositionRow): CustodyBillPosition {
    const s = this.row(p.series);
    return {
      ...p,
      maturesAt: s.maturesAt,
      termWeeks: s.termWeeks,
      reward: String(BigInt(p.face) - BigInt(p.price)),
      redeemable: p.status === "held" && this.ledger.now() >= s.maturesAt,
    };
  }
  positions(request: CustodyRequest) {
    const r = this.ledger.authenticate(request, "bill-positions");
    this.ledger.account(r);
    const cursor = r.fields.cursor;
    if (
      Object.keys(r.fields).some((k) => k !== "cursor") ||
      (cursor !== undefined &&
        (typeof cursor !== "string" ||
          !/^[1-9]\d{0,15}$/.test(cursor) ||
          !Number.isSafeInteger(Number(cursor))))
    )
      throw new HttpError(400, "Invalid Bills cursor.");
    const rows = this.ledger.db
      .prepare(
        `SELECT rowid AS cursor,* FROM custody_bill_positions WHERE owner=? ${cursor === undefined ? "" : "AND rowid<?"} ORDER BY rowid DESC LIMIT 51`,
      )
      .all(...(cursor === undefined ? [r.key] : [r.key, Number(cursor)])) as unknown as (PositionRow & {
      cursor: number;
    })[];
    return {
      positions: rows.slice(0, 50).map(({ cursor: _, ...p }) => this.position(p)),
      nextCursor: rows.length > 50 ? String(rows[49].cursor) : null,
      at: this.ledger.now(),
    };
  }
  buy(request: CustodyRequest, ready: () => void) {
    const r = this.ledger.authenticate(request, "bill-buy");
    const face = amount(r.fields.face);
    if (face % 1000000n !== 0n) throw new HttpError(400, "Choose a face value in whole USDC.");
    return this.ledger.request(r, () => {
      if (!this.enabled)
        throw new HttpError(
          503,
          "New Bill purchases are paused. Existing Bills can still be redeemed at maturity.",
        );
      const s = this.row(r.fields.seriesId),
        now = this.ledger.now();
      if (now < s.opensAt || now >= s.closesAt || s.released)
        throw new HttpError(409, "This Bill sale is not open.");
      if (BigInt(s.soldFace) + face > BigInt(s.capFace))
        throw new HttpError(409, "Not enough Bill capacity remains.");
      const price = billPrice(face, BigInt(s.discountPPM));
      if (r.fields.expectedPrice !== String(price))
        throw new HttpError(409, "Review the exact Bill price before buying.");
      ready();
      const id = randomUUID();
      this.ledger.change(r.key, -price, 0n);
      this.ledger.db
        .prepare("UPDATE custody_bill_series SET soldFace=?,balance=? WHERE id=?")
        .run(String(BigInt(s.soldFace) + face), String(BigInt(s.balance) + price), s.id);
      this.ledger.db
        .prepare("INSERT INTO custody_bill_positions(id,owner,series,face,price,at) VALUES (?,?,?,?,?,?)")
        .run(id, r.key, s.id, String(face), String(price), now);
      this.ledger.entry(id, r.key, "bill_purchase", -price, s.id);
      return this.position(
        this.ledger.db
          .prepare("SELECT * FROM custody_bill_positions WHERE id=?")
          .get(id) as unknown as PositionRow,
      );
    });
  }
  redeem(request: CustodyRequest) {
    const r = this.ledger.authenticate(request, "bill-redeem");
    return this.ledger.request(r, () => {
      if (typeof r.fields.id !== "string") throw new HttpError(400, "Choose your Bill position.");
      const p = this.ledger.db
        .prepare("SELECT * FROM custody_bill_positions WHERE id=? AND owner=?")
        .get(r.fields.id, r.key) as unknown as PositionRow | undefined;
      if (!p) throw new HttpError(404, "Bill position not found.");
      if (p.status === "redeemed") return this.position(p);
      const s = this.row(p.series);
      if (this.ledger.now() < s.maturesAt) throw new HttpError(409, "This Bill has not matured yet.");
      if (BigInt(s.balance) < BigInt(p.face))
        throw new HttpError(503, "Bill reserve reconciliation is required.");
      this.ledger.db
        .prepare("UPDATE custody_bill_series SET balance=? WHERE id=?")
        .run(String(BigInt(s.balance) - BigInt(p.face)), s.id);
      this.ledger.change(r.key, BigInt(p.face), 0n);
      this.ledger.db
        .prepare("UPDATE custody_bill_positions SET status='redeemed',redeemedAt=? WHERE id=?")
        .run(this.ledger.now(), p.id);
      this.ledger.entry(p.id, r.key, "bill_redemption", BigInt(p.face), s.id);
      return this.position({ ...p, status: "redeemed", redeemedAt: this.ledger.now() });
    });
  }
  /** Release only unsold reward capacity after closure. Sold principal/rewards stay protected. */
  releaseClosed() {
    for (const row of this.ledger.db
      .prepare("SELECT id FROM custody_bill_series WHERE closesAt<=? AND released=0")
      .all(this.ledger.now())) {
      this.ledger.atomic(() => {
        const s = this.row(String(row.id));
        if (s.released || this.ledger.now() < s.closesAt) return;
        const unsold = BigInt(s.capFace) - BigInt(s.soldFace);
        const n = unsold === 0n ? 0n : unsold - billPrice(unsold, BigInt(s.discountPPM));
        if (n < 0n || n > BigInt(s.balance)) throw Error("Bill reserve mismatch");
        const old = BigInt(
          String(
            this.ledger.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()
              ?.balance ?? "0",
          ),
        );
        this.ledger.db
          .prepare("UPDATE custody_revenue_tracks SET balance=? WHERE name='treasury'")
          .run(String(old + n));
        this.ledger.db
          .prepare("UPDATE custody_bill_series SET balance=?,released=1 WHERE id=?")
          .run(String(BigInt(s.balance) - n), s.id);
        this.ledger.db
          .prepare("INSERT INTO custody_bill_funding VALUES (?,'release','treasury',?,?)")
          .run(s.id, String(n), this.ledger.now());
      });
    }
  }
}
