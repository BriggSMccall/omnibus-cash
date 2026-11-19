import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { address } from "@solana/kit";
import { canonicalJson } from "../../../../packages/sdk/src/canonical.ts";
import { custodySignatureValid } from "../../../../packages/sdk/src/custodial.ts";
import type {
  CustodyAccount,
  CustodyAction,
  CustodyRequest,
  CustodyHistory,
  CustodyHistoryEntry,
} from "../../../../packages/sdk/src/custodial.ts";
import { HttpError } from "../http.ts";
import { splitRevenue, REVENUE_TRACKS } from "./economics.ts";

export const MAX_AMOUNT = 1_000_000_000_000n;
export function amount(value: unknown): bigint {
  if (typeof value !== "string" || !/^[1-9]\d{0,12}$/.test(value))
    throw new HttpError(400, "Enter a positive USDC amount with at most six decimals.");
  const n = BigInt(value);
  if (n > MAX_AMOUNT) throw new HttpError(400, "Amount exceeds the per-operation limit.");
  return n;
}
export const handleName = (value: unknown): string => {
  if (typeof value !== "string") throw new HttpError(400, "Enter a handle.");
  const name = value
    .trim()
    .toLowerCase()
    .replace(/\.strt$/, "");
  if (!/^[a-z0-9][a-z0-9-]{2,23}$/.test(name)) throw new HttpError(400, "Use 3–24 letters, digits or hyphens.");
  return name;
};
type AccountRow = { key: string; handle: string | null; available: string; reserved: string };
export type DepositRow = {
  id: string;
  owner: string;
  amount: string;
  status: string;
  signature: string | null;
  at: number;
};
export type WithdrawalRow = {
  id: string;
  owner: string;
  amount: string;
  recipient: string;
  status: string;
  signature: string | null;
  wire: string | null;
  expiry: string | null;
  seen: number;
  at: number;
};

export class CustodyLedger {
  authorize?: (r: CustodyRequest) => void;
  readonly db: DatabaseSync;
  readonly now: () => number;
  constructor(path: string, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.now = now;
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS custody_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS custody_revenue_events (id TEXT PRIMARY KEY, amount TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS custody_revenue_tracks (name TEXT PRIMARY KEY, balance TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS custody_accounts (key TEXT PRIMARY KEY, handle TEXT UNIQUE, available TEXT NOT NULL DEFAULT '0', reserved TEXT NOT NULL DEFAULT '0');
      CREATE TABLE IF NOT EXISTS custody_requests (owner TEXT NOT NULL, nonce TEXT NOT NULL, hash TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(owner,nonce));
      CREATE TABLE IF NOT EXISTS custody_entries (id TEXT NOT NULL, owner TEXT NOT NULL REFERENCES custody_accounts(key), kind TEXT NOT NULL, amount TEXT NOT NULL, counterparty TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(id,owner,kind));
      CREATE TABLE IF NOT EXISTS custody_deposits (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES custody_accounts(key), amount TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', signature TEXT UNIQUE, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS custody_withdrawals (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES custody_accounts(key), amount TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', signature TEXT UNIQUE, wire TEXT, expiry TEXT, seen INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS custody_entry_owner ON custody_entries(owner,at);
      CREATE INDEX IF NOT EXISTS custody_deposit_owner ON custody_deposits(owner,at);
      CREATE INDEX IF NOT EXISTS custody_withdrawal_owner ON custody_withdrawals(owner,at);`);
  }
  /** Called inside the same SQL transaction that finalizes an earned service fee. */
  recognizeRevenue(id: string, amount: bigint, source: string) {
    if (amount < 0n) throw Error("Negative revenue");
    const old = this.db.prepare("SELECT amount,source FROM custody_revenue_events WHERE id=?").get(id);
    if (old) {
      if (old.amount !== String(amount) || old.source !== source) throw Error("Revenue receipt conflict");
      return;
    }
    const allocation = splitRevenue(amount);
    this.db
      .prepare("INSERT INTO custody_revenue_events VALUES (?,?,?,?)")
      .run(id, String(amount), source, this.now());
    const parts = [
      ...REVENUE_TRACKS.map((name) => [name, allocation.tracks[name]] as const),
      ["rounding", allocation.remainder] as const,
    ];
    for (const [name, value] of parts) {
      const previous = this.db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name=?").get(name);
      this.db
        .prepare(
          "INSERT INTO custody_revenue_tracks VALUES (?,?) ON CONFLICT(name) DO UPDATE SET balance=excluded.balance",
        )
        .run(name, String(BigInt(String(previous?.balance ?? "0")) + value));
    }
  }
  revenueReserved(): bigint {
    return this.db
      .prepare("SELECT balance FROM custody_revenue_tracks")
      .all()
      .reduce((sum, r) => sum + BigInt(String(r.balance)), 0n);
  }
  atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  bindTreasury(treasury: string) {
    this.atomic(() => {
      const existing = this.db.prepare("SELECT value FROM custody_meta WHERE key='treasury'").get();
      if (existing && existing.value !== treasury)
        throw Error("Custody database belongs to a different treasury");
      this.db.prepare("INSERT OR IGNORE INTO custody_meta VALUES ('treasury',?)").run(treasury);
    });
  }
  authenticate(body: unknown, action: CustodyAction): CustodyRequest {
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new HttpError(401, "Sign in to your account.");
    const r = body as CustodyRequest;
    if (
      Object.keys(r).sort().join(",") !== "action,at,fields,key,nonce,sig" ||
      r.action !== action ||
      typeof r.key !== "string" ||
      typeof r.sig !== "string" ||
      !Number.isSafeInteger(r.at) ||
      typeof r.nonce !== "string" ||
      !/^[a-f0-9]{32}$/.test(r.nonce) ||
      !r.fields ||
      typeof r.fields !== "object" ||
      Array.isArray(r.fields) ||
      !custodySignatureValid(r)
    )
      throw new HttpError(401, "Invalid account signature.");
    return r;
  }
  private fresh(r: CustodyRequest) {
    if (Math.abs(this.now() - r.at) > 120)
      throw new HttpError(401, "Request expired. Unlock your account and retry.");
  }
  request<T>(r: CustodyRequest, fn: () => T): T {
    return this.atomic(() => {
      const hash = createHash("sha256").update(canonicalJson(r)).digest("hex");
      const old = this.db
        .prepare("SELECT hash,response FROM custody_requests WHERE owner=? AND nonce=?")
        .get(r.key, r.nonce);
      if (old) {
        if (old.hash !== hash) throw new HttpError(409, "Request ID already used.");
        return JSON.parse(String(old.response)) as T;
      }
      this.fresh(r);
      this.ensure(r.key);
      this.authorize?.(r);
      const result = fn();
      this.db
        .prepare("INSERT INTO custody_requests VALUES (?,?,?,?)")
        .run(r.key, r.nonce, hash, JSON.stringify(result));
      return result;
    });
  }
  ensure(key: string) {
    this.db.prepare("INSERT OR IGNORE INTO custody_accounts(key) VALUES (?)").run(key);
  }
  row(key: string): AccountRow {
    const r = this.db.prepare("SELECT * FROM custody_accounts WHERE key=?").get(key);
    if (!r) throw new HttpError(404, "Account not found.");
    return r as AccountRow;
  }
  account(r: CustodyRequest): CustodyAccount {
    this.fresh(r);
    this.ensure(r.key);
    return {
      ...this.row(r.key),
      entries: this.db
        .prepare(
          "SELECT id,kind,amount,counterparty,at FROM custody_entries WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 100",
        )
        .all(r.key),
      deposits: this.db
        .prepare(
          "SELECT id,amount,signature,status,at FROM custody_deposits WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 20",
        )
        .all(r.key),
      withdrawals: this.db
        .prepare(
          "SELECT id,amount,recipient,status,signature,at FROM custody_withdrawals WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 20",
        )
        .all(r.key),
    } as CustodyAccount;
  }
  /** Signed, bounded, read-only history. Row cursors stay stable while new entries arrive. */
  history(r: CustodyRequest): CustodyHistory {
    this.fresh(r);
    const { cursor, query = "", kind = "all", from, until } = r.fields;
    if (
      Object.keys(r.fields).some((k) => !["cursor", "query", "kind", "from", "until"].includes(k)) ||
      typeof query !== "string" ||
      query.length > 128 ||
      typeof kind !== "string" ||
      !["all", "deposit", "transfer", "withdrawal", "card", "bill"].includes(kind) ||
      (cursor !== undefined &&
        (typeof cursor !== "string" ||
          !/^[1-9]\d{0,15}$/.test(cursor) ||
          !Number.isSafeInteger(Number(cursor)))) ||
      [from, until].some(
        (t) => t !== undefined && (typeof t !== "number" || !Number.isSafeInteger(t) || t < 0),
      ) ||
      (from !== undefined && until !== undefined && Number(from) >= Number(until))
    )
      throw new HttpError(400, "Invalid history filters.");
    const clauses = ["e.owner=?"],
      values: (string | number)[] = [r.key];
    if (cursor !== undefined) {
      clauses.push("e.rowid<?");
      values.push(Number(cursor));
    }
    if (from !== undefined) {
      clauses.push("e.at>=?");
      values.push(Number(from));
    }
    if (until !== undefined) {
      clauses.push("e.at<?");
      values.push(Number(until));
    }
    const kinds: Record<string, string> = {
      bill: "e.kind IN ('bill_purchase','bill_redemption')",
      deposit: "e.kind='deposit'",
      transfer: "e.kind IN ('sent','received')",
      withdrawal: "e.kind IN ('withdrawal_requested','withdrawal_completed','withdrawal_returned')",
      card: "e.kind IN ('card_reserved','card_completed','card_refunded')",
    };
    if (kind !== "all") clauses.push(kinds[kind]);
    if (query.trim()) {
      clauses.push(
        "(instr(lower(e.counterparty),?)>0 OR instr(lower(COALESCE(w.recipient,'')),?)>0 OR instr(lower(e.id),?)>0)",
      );
      values.push(...Array<string>(3).fill(query.trim().toLowerCase()));
    }
    const rows = this.db
      .prepare(
        `SELECT e.rowid AS cursor,e.id,e.kind,e.amount,e.counterparty,e.at,
      COALESCE(w.amount,e.amount) AS operationAmount,
      CASE WHEN e.kind='deposit' THEN 'Your Omnibus account' ELSE COALESCE(w.recipient,e.counterparty) END AS recipient,
      COALESCE(w.status,d.status,CASE WHEN e.kind IN ('sent','received') THEN 'completed' ELSE 'recorded' END) AS status,
      COALESCE(w.signature,d.signature) AS signature
      FROM custody_entries e LEFT JOIN custody_withdrawals w ON w.id=e.id AND w.owner=e.owner
      LEFT JOIN custody_deposits d ON d.id=e.id AND d.owner=e.owner
      WHERE ${clauses.join(" AND ")} ORDER BY e.rowid DESC LIMIT 51`,
      )
      .all(...values) as unknown as (CustodyHistoryEntry & { cursor: number })[];
    const more = rows.length > 50;
    const entries = rows.slice(0, 50).map(({ cursor: _, ...row }) => ({ ...row, observedAt: this.now() }));
    return { entries, nextCursor: more ? String(rows[49].cursor) : null, observedAt: this.now() };
  }
  register(r: CustodyRequest) {
    const name = handleName(r.fields.handle);
    return this.request(r, () => {
      const occupied = this.db.prepare("SELECT key FROM custody_accounts WHERE handle=?").get(name);
      if (occupied && occupied.key !== r.key) throw new HttpError(409, "This handle is already taken.");
      const current = this.row(r.key).handle;
      if (current && current !== name) throw new HttpError(409, "Your handle is already registered.");
      this.db.prepare("UPDATE custody_accounts SET handle=? WHERE key=?").run(name, r.key);
      return { handle: `${name}.strt` };
    });
  }
  deposit(r: CustodyRequest, ready: () => void) {
    const n = amount(r.fields.amount);
    if (n < 1_000_000n) throw new HttpError(400, "Minimum deposit is 1 USDC.");
    return this.request(r, () => {
      ready();
      const open = Number(
        this.db
          .prepare("SELECT COUNT(*) AS n FROM custody_deposits WHERE owner=? AND status='open'")
          .get(r.key)!.n,
      );
      if (open >= 20) throw new HttpError(409, "Confirm your existing deposit before creating another.");
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO custody_deposits(id,owner,amount,at) VALUES (?,?,?,?)")
        .run(id, r.key, String(n), this.now());
      return { id, amount: String(n) };
    });
  }
  depositOf(id: string, owner: string): DepositRow {
    const d = this.db.prepare("SELECT * FROM custody_deposits WHERE id=? AND owner=?").get(id, owner);
    if (!d) throw new HttpError(404, "Deposit not found.");
    return d as DepositRow;
  }
  credit(r: CustodyRequest, id: string, signature: string) {
    return this.request(r, () => {
      const d = this.depositOf(id, r.key);
      if (d.status === "credited") {
        if (d.signature !== signature)
          throw new HttpError(409, "Deposit already credited with another transaction.");
        return { id, status: "credited", signature };
      }
      if (this.db.prepare("SELECT id FROM custody_deposits WHERE signature=?").get(signature))
        throw new HttpError(409, "Transaction already credited.");
      this.change(r.key, BigInt(d.amount), 0n);
      this.db
        .prepare("UPDATE custody_deposits SET status='credited',signature=? WHERE id=?")
        .run(signature, id);
      this.entry(id, r.key, "deposit", BigInt(d.amount), signature);
      return { id, status: "credited", signature };
    });
  }
  transfer(r: CustodyRequest) {
    const n = amount(r.fields.amount),
      name = handleName(r.fields.to);
    return this.request(r, () => {
      const recipient = this.db.prepare("SELECT key FROM custody_accounts WHERE handle=?").get(name);
      if (!recipient) throw new HttpError(404, "Recipient has not registered in this server account service.");
      if (recipient.key === r.key) throw new HttpError(400, "Choose another account.");
      const id = randomUUID();
      this.change(r.key, -n, 0n);
      this.change(String(recipient.key), n, 0n);
      this.entry(id, r.key, "sent", -n, `${name}.strt`);
      this.entry(
        id,
        String(recipient.key),
        "received",
        n,
        this.row(r.key).handle ? `${this.row(r.key).handle}.strt` : r.key,
      );
      return { id, status: "completed" };
    });
  }
  withdraw(r: CustodyRequest, ready: () => void, forbidden: string[]) {
    const n = amount(r.fields.amount);
    if (n < 1_000_000n) throw new HttpError(400, "Minimum withdrawal is 1 USDC.");
    let recipient: string;
    try {
      recipient = address(String(r.fields.recipient));
    } catch {
      throw new HttpError(400, "Enter a Solana wallet address.");
    }
    if (forbidden.includes(recipient)) throw new HttpError(400, "Choose your external Solana wallet.");
    return this.request(r, () => {
      if (
        Number(
          this.db
            .prepare("SELECT COUNT(*) AS n FROM custody_withdrawals WHERE owner=? AND status='queued'")
            .get(r.key)!.n,
        ) >= 3
      )
        throw new HttpError(409, "Wait for your pending withdrawals to complete.");
      ready();
      const id = randomUUID();
      this.change(r.key, -n, n);
      this.db
        .prepare("INSERT INTO custody_withdrawals(id,owner,amount,recipient,at) VALUES (?,?,?,?,?)")
        .run(id, r.key, String(n), recipient, this.now());
      this.entry(id, r.key, "withdrawal_requested", -n, recipient);
      return { id, status: "queued" };
    });
  }
  change(key: string, available: bigint, reserved: bigint) {
    const old = this.row(key),
      a = BigInt(old.available) + available,
      b = BigInt(old.reserved) + reserved;
    if (a < 0n || b < 0n) throw new HttpError(409, "Insufficient available balance.");
    this.db
      .prepare("UPDATE custody_accounts SET available=?,reserved=? WHERE key=?")
      .run(String(a), String(b), key);
  }
  entry(id: string, key: string, kind: string, n: bigint, counterparty: string) {
    this.db
      .prepare("INSERT INTO custody_entries VALUES (?,?,?,?,?,?)")
      .run(id, key, kind, String(n), counterparty, this.now());
  }
  billsReserved(): bigint {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='custody_bill_series'").get())
      return 0n;
    return this.db
      .prepare("SELECT balance FROM custody_bill_series")
      .all()
      .reduce((sum, r) => sum + BigInt(String(r.balance)), 0n);
  }
  liabilities(): bigint {
    return (
      this.db
        .prepare("SELECT available,reserved FROM custody_accounts")
        .all()
        .reduce((s, r) => s + BigInt(String(r.available)) + BigInt(String(r.reserved)), 0n) +
      this.revenueReserved() +
      this.billsReserved()
    );
  }
  pending(): WithdrawalRow[] {
    return this.db
      .prepare(
        "SELECT * FROM custody_withdrawals WHERE status IN ('queued','review') ORDER BY at,rowid LIMIT 100",
      )
      .all() as WithdrawalRow[];
  }
  signed(w: WithdrawalRow, tx: { signature: string; wire: string; expiry: string }): boolean {
    return !!this.db
      .prepare(
        "UPDATE custody_withdrawals SET signature=?,wire=?,expiry=? WHERE id=? AND status='queued' AND wire IS NULL",
      )
      .run(tx.signature, tx.wire, tx.expiry, w.id).changes;
  }
  finish(id: string, success: boolean) {
    this.atomic(() => {
      const w = this.db.prepare("SELECT * FROM custody_withdrawals WHERE id=?").get(id) as WithdrawalRow;
      if (w.status !== "queued" && w.status !== "review") return;
      this.change(w.owner, success ? 0n : BigInt(w.amount), -BigInt(w.amount));
      this.db
        .prepare("UPDATE custody_withdrawals SET status=? WHERE id=?")
        .run(success ? "completed" : "failed", id);
      this.entry(
        id,
        w.owner,
        success ? "withdrawal_completed" : "withdrawal_returned",
        success ? 0n : BigInt(w.amount),
        w.signature ?? w.recipient,
      );
    });
  }
}
