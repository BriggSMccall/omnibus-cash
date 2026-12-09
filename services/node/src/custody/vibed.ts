// Online cards have two separate debits. Persist each intent before sending it.
// Reconciliation is read-only after an ambiguous POST for that step.
import { HttpError } from "../http.ts";
import type { CustodyLedger } from "./ledger.ts";
import type { IssuerCard } from "../buvei.ts";

export const VIBED = "vibed-online";
export const VIBED_TEST = "vibed-online-test";
export const isVibed = (program: string) => program === VIBED || program === VIBED_TEST;
type Json = Record<string, unknown>;
type Order = { id: string; tag: string; opening: number; cost: number; provider: string };
type Owned = { card_id: string | null; tag: string; last4: string | null; provider: string };
type Progress = "pending" | "refunded" | "review" | (IssuerCard & { issuerCreditCents: number });
type Phase = "issuing" | "issued" | "loading" | "loaded" | "refunded" | "review";
type State = {
  phase: Phase;
  remote: string | null;
  updated: number;
  starting_cents: number;
  load_at: number | null;
};
function verify(value: unknown): asserts value {
  if (!value) throw new HttpError(503, "Card issuer confirmation is unavailable. Please try again later.");
}
function row(value: unknown): Json {
  verify(value && typeof value === "object" && !Array.isArray(value));
  return value as Json;
}
function cents(value: unknown) {
  verify(typeof value === "number" && Math.abs(value) < 1e9 && Math.round(value * 100) / 100 === value);
  return Math.round(value * 100);
}
const issueFee = 1005;
const loadPrice = (n: number) => n + 10 + Math.round((n * 380) / 10000);

// Only these documented refusals apply before a card exists. A failed load does
// not imply that the prior card issue fee was returned.
const refusals = new Set([
  "402 INSUFFICIENT_BALANCE",
  "403 ACCOUNT_PAUSED",
  "401 UNAUTHORIZED",
  "502 ISSUE_FAILED",
  "503 RETRY_SHORTLY",
  "503 UNAVAILABLE",
  "503 PROVIDER_BUSY",
]);
class IssueRefused extends Error {}

export class VibedOnline {
  readonly program: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #ledger: CustodyLedger;

  constructor(ledger: CustodyLedger, key: string, mode: "live" | "test", transport = fetch) {
    if (!(mode === "live" ? /^vbd_live_[A-Za-z0-9_-]{20,128}$/ : /^vbd_test_[A-Za-z0-9_-]{20,128}$/).test(key))
      throw Error("Vibed key does not match the selected environment");
    this.program = mode === "live" ? VIBED : VIBED_TEST;
    this.#key = key;
    this.#fetch = transport;
    this.#ledger = ledger;
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS custody_vibed_issues (
      order_id TEXT PRIMARY KEY REFERENCES custody_card_orders(id), remote TEXT UNIQUE,
      phase TEXT NOT NULL, updated INTEGER NOT NULL, starting_cents INTEGER NOT NULL DEFAULT 0, load_at INTEGER)`);
    const columns = ledger.db
      .prepare("PRAGMA table_info(custody_vibed_issues)")
      .all()
      .map((c) => c.name);
    if (!columns.includes("starting_cents"))
      ledger.db.exec("ALTER TABLE custody_vibed_issues ADD COLUMN starting_cents INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("load_at"))
      ledger.db.exec("ALTER TABLE custody_vibed_issues ADD COLUMN load_at INTEGER");
  }

  async #request(path: string, post?: { key: string; data: Json }): Promise<Json> {
    const headers = new Headers({ Accept: "application/json" });
    if (path !== "/pricing") headers.set("Authorization", "Bearer " + this.#key);
    if (post) {
      headers.set("Idempotency-Key", post.key);
      headers.set("Content-Type", "application/json");
    }
    const res = await this.#fetch("https://vibed.cards/api/v1" + path, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      method: post ? "POST" : "GET",
      body: post ? JSON.stringify(post.data) : undefined,
    }).catch(() => null);
    verify(res);
    const body = row(await res.json().catch(() => null));
    if (path !== "/pricing") {
      verify(
        this.program === VIBED_TEST
          ? body.livemode === false
          : body.livemode === undefined || body.livemode === true,
      );
    }
    if (post && path === "/cards" && !res.ok && !body.card && !body.processing && !body.charged_usd) {
      const code =
        body.code ??
        (typeof body.error === "string"
          ? body.error
          : body.error && typeof body.error === "object"
            ? row(body.error).code
            : null);
      if (typeof code === "string" && refusals.has(res.status + " " + code)) throw new IssueRefused();
    }
    verify(res.ok);
    return body;
  }

  async capacity(opening: number) {
    const [p, b] = await Promise.all([this.#request("/pricing"), this.#request("/balance")]);
    const online = row(p.online_card);
    // Reapprove fee changes instead of silently changing an existing order.
    verify(
      p.currency === "USD" &&
        cents(online.card_issue_usd) === issueFee &&
        cents(online.topup_fixed_fee_usd) === 10 &&
        online.topup_fee_percent === 3.8,
    );
    const minCents = cents(online.topup_min_usd);
    verify(
      minCents > 0 &&
        Number.isSafeInteger(opening) &&
        opening >= minCents &&
        (online.topup_max_usd == null || opening <= cents(online.topup_max_usd)),
    );
    return {
      cardCurrency: "USD" as const,
      minCents,
      balanceCents: cents(b.balance_usd),
      costCents: issueFee + loadPrice(opening),
      authorized: true,
      slots: 1,
      topupFeeRate: 0.038,
    };
  }

  #path(id: unknown) {
    verify(typeof id === "string" && /^(pp|card)_[A-Za-z0-9_-]{1,110}$/.test(id));
    verify(/^(pp|card)_test_/.test(id) === (this.program === VIBED_TEST));
    return "/cards/" + id;
  }

  #match(c: Json, tag: string) {
    verify(c.type === "online" && c.client_ref === tag && typeof c.id === "string");
    this.#path(c.id);
    return c.id;
  }

  async #read(id: string, tag: string, reveal = false) {
    const c = await this.#request(this.#path(id) + (reveal ? "?reveal=true" : ""));
    verify(this.#match(c, tag) === id);
    return c;
  }

  async #movements(id: string, tag: string) {
    const items = (await this.#request("/ledger?limit=500")).data;
    verify(Array.isArray(items));
    const related = items.map(row).filter((t) => t.card_id === id || t.client_ref === tag);
    verify(related.every((t) => t.card_id === id && t.client_ref === tag));
    return related;
  }

  async #debits(id: string, tag: string) {
    return (await this.#movements(id, tag)).filter((t) => t.status === "done");
  }

  #save(o: Order, phase: Phase, remote: string | null) {
    this.#ledger.db
      .prepare("UPDATE custody_vibed_issues SET phase=?, remote=?, updated=? WHERE order_id=?")
      .run(phase, remote, this.#ledger.now(), o.id);
  }

  async start(o: Order): Promise<Progress> {
    verify(o.provider === this.program && o.cost === issueFee + loadPrice(o.opening));
    this.#ledger.db
      .prepare("INSERT INTO custody_vibed_issues(order_id,phase,updated) VALUES (?,'issuing',?)")
      .run(o.id, this.#ledger.now());
    try {
      const r = await this.#request("/cards", {
        key: o.tag + "-issue",
        data: { type: "online", client_ref: o.tag },
      });
      if (!r.card && r.processing === true) return "pending";
      const id = this.#match(row(r.card), o.tag);
      if (r.charged_usd == null) return "pending";
      if (cents(r.charged_usd) !== issueFee) {
        this.#save(o, "review", id);
        return "review";
      }
      this.#save(o, "issued", id);
      return "pending";
    } catch (e) {
      if (!(e instanceof IssueRefused)) throw e;
      this.#save(o, "refunded", null);
      return "refunded";
    }
  }

  async advance(o: Order, ready: () => void): Promise<Progress> {
    verify(o.provider === this.program && o.cost === issueFee + loadPrice(o.opening));
    const state = this.#ledger.db.prepare("SELECT * FROM custody_vibed_issues WHERE order_id=?").get(o.id) as
      State | undefined;
    if (!state || state.phase === "review") return "review";
    if (state.phase === "refunded") return "refunded";
    let id = state.remote;
    if (state.phase === "issuing") {
      const list = (await this.#request("/cards?client_ref=" + encodeURIComponent(o.tag))).data;
      verify(Array.isArray(list));
      if (list.length !== 1) return list.length ? "review" : "pending";
      id = this.#match(row(list[0]), o.tag);
      const debits = await this.#debits(id, o.tag);
      if (debits.length !== 1 || debits[0].type !== "card_issue" || cents(debits[0].amount_usd) !== -issueFee)
        return "review";
      this.#save(o, "issued", id);
      return "pending";
    }
    verify(id);
    const c = await this.#read(id, o.tag);
    if (c.status === "failed") {
      const entries = await this.#debits(id, o.tag);
      const spent = entries.filter((t) => cents(t.amount_usd) < 0).reduce((s, t) => s - cents(t.amount_usd), 0);
      if (
        entries.some((t) => t.type === "card_issue" && cents(t.amount_usd) === -issueFee) &&
        (spent === issueFee || spent === o.cost) &&
        entries.reduce((s, t) => s + cents(t.amount_usd), 0) === 0
      ) {
        this.#save(o, "refunded", id);
        return "refunded";
      }
      return "review";
    }
    if (c.status === "processing" || c.activation_pending === true) return "pending";
    if (c.status !== "active" || c.frozen) return "review";
    if (state.phase === "issued") {
      if (c.balance_usd == null) return "pending";
      const initial = cents(c.balance_usd);
      // The first live Online card had a one-cent balance at issue. Never infer
      // that a load is safe from a small (or cached) balance alone.
      if (initial !== 0 && initial !== 1) return "review";
      const [entries, activity, capacity] = await Promise.all([
        this.#movements(id, o.tag),
        this.#request(this.#path(id) + "/transactions"),
        this.capacity(o.opening),
      ]);
      if (activity.stale || !Array.isArray(activity.data) || !entries.length) return "pending";
      if (
        entries.length !== 1 ||
        entries[0].type !== "card_issue" ||
        entries[0].status !== "done" ||
        cents(entries[0].amount_usd) !== -issueFee ||
        activity.data.length !== 0 ||
        capacity.balanceCents < loadPrice(o.opening) ||
        capacity.costCents !== o.cost
      )
        return "review";
      ready();
      const now = this.#ledger.now();
      const sent = this.#ledger.db
        .prepare(
          "UPDATE custody_vibed_issues SET phase='loading',updated=?,starting_cents=?,load_at=? WHERE order_id=? AND remote=? AND phase='issued'",
        )
        .run(now, initial, now, o.id, id);
      if (!sent.changes) return "pending";
      const r = await this.#request(this.#path(id) + "/topup", {
        key: o.tag + "-load",
        data: { amount: o.opening / 100 },
      });
      if (
        r.card_id !== id ||
        cents(r.amount_usd) !== o.opening ||
        cents(r.charged_usd) !== loadPrice(o.opening) ||
        (r.status !== "completed" && r.status !== "processing")
      ) {
        this.#save(o, "review", id);
        return "review";
      }
      this.#save(o, "loaded", id);
      return "pending";
    }
    if (state.phase !== "loading" && state.phase !== "loaded") return "review";
    if (c.balance_usd == null || !c.last4) return "pending";
    const balance = cents(c.balance_usd);
    if (balance === 0 || balance === state.starting_cents) return "pending";
    const issuerCreditCents = balance - o.opening;
    if (issuerCreditCents < 0 || issuerCreditCents > state.starting_cents + 1) return "review";
    if (typeof c.last4 !== "string" || !/^\d{4}$/.test(c.last4)) return "review";
    if (c.balance_as_of) {
      const snapshot = Date.parse(String(c.balance_as_of)) / 1000;
      if (
        !Number.isFinite(snapshot) ||
        !state.load_at ||
        snapshot < state.load_at ||
        snapshot > this.#ledger.now() + 60
      )
        return "pending";
    }
    const moves = await this.#movements(id, o.tag);
    const loads = moves.filter((t) => t.type === "card_topup"),
      issues = moves.filter((t) => t.type === "card_issue");
    if (!loads.length || moves.some((t) => t.status === "processing" || t.status === "pending"))
      return "pending";
    if (
      moves.length !== 2 ||
      loads.length !== 1 ||
      issues.length !== 1 ||
      moves.some((t) => t.status !== "done") ||
      cents(issues[0].amount_usd) !== -issueFee ||
      cents(loads[0].amount_usd) !== -loadPrice(o.opening)
    )
      return "review";
    // Some Online loads post an additional cent to the card. Match the actual
    // credit to a single successful top-up separately from both partner debits.
    if (issuerCreditCents > state.starting_cents) {
      const activity = await this.#request(this.#path(id) + "/transactions");
      if (activity.stale || !Array.isArray(activity.data)) return "pending";
      if (activity.data.length !== 1 || state.phase !== "loaded") return "review";
      const tx = row(activity.data[0]);
      if (
        tx.type !== "topup" ||
        tx.status !== "success" ||
        typeof tx.id !== "string" ||
        !tx.id ||
        cents(tx.amount_usd) !== o.opening + 1 ||
        balance !== state.starting_cents + cents(tx.amount_usd)
      )
        return "review";
    }
    return {
      id,
      tags: [o.tag],
      provider: this.program,
      currency: "USD",
      balanceCents: balance,
      issuerCreditCents,
      status: "ENABLE",
      last4: c.last4,
    };
  }

  async #owned(o: Owned, reveal = false) {
    verify(o.provider === this.program && o.card_id && o.last4);
    const c = await this.#read(o.card_id, o.tag, reveal);
    verify(c.last4 === o.last4 && !c.activation_pending);
    return c;
  }

  async details(o: Owned) {
    const c = await this.#owned(o, true);
    const number = c.number ?? c.card_number;
    verify(typeof number === "string" && /^\d{13,19}$/.test(number) && number.endsWith(o.last4!));
    verify(typeof c.cvv === "string" && /^\d{3,4}$/.test(c.cvv));
    const expiry = typeof c.expiry === "string" && /^(0[1-9]|1[0-2])\/(\d{2}|\d{4})$/.exec(c.expiry);
    verify(expiry);
    return {
      number,
      cvv: c.cvv,
      month: expiry[1],
      year: expiry[2].length === 2 ? "20" + expiry[2] : expiry[2],
    };
  }

  async codes(o: Owned) {
    await this.#owned(o);
    const data = (await this.#request(this.#path(o.card_id) + "/codes")).codes;
    verify(Array.isArray(data));
    const now = this.#ledger.now();
    return {
      codes: data
        .map(row)
        .flatMap((t) => {
          const at = Math.floor(Date.parse(String(t.received_at)) / 1000);
          return t.kind === "payment_3ds" &&
            typeof t.code === "string" &&
            /^\d{4,10}$/.test(t.code) &&
            at <= now &&
            at >= now - 1800
            ? [{ code: t.code, at }]
            : [];
        })
        .sort((a, b) => b.at - a.at),
    };
  }

  async history(o: Owned) {
    const c = await this.#owned(o);
    const r = await this.#request(this.#path(o.card_id) + "/transactions");
    verify(Array.isArray(r.data));
    return {
      currency: "USD",
      status: c.frozen ? "FROZEN" : c.status === "active" ? "ENABLE" : "Unavailable",
      balanceCents: c.balance_usd == null ? null : cents(c.balance_usd),
      stale: !!(c.balance_as_of || r.stale),
      transactions: r.data.map(row).map((t) => {
        verify(typeof t.id === "string" && typeof t.description === "string" && typeof t.status === "string");
        return {
          id: t.id,
          merchant: t.description,
          status: t.status,
          amountCents: cents(t.amount_usd),
          currency: "USD",
        };
      }),
    };
  }

  async lock(o: Owned, locked: boolean, control: string) {
    const c = await this.#owned(o);
    if (c.frozen === locked && c.status === (locked ? "frozen" : "active")) return;
    const path = this.#path(o.card_id) + (locked ? "/freeze" : "/unfreeze");
    const r = await this.#request(path, { key: control, data: {} });
    verify(r.id === o.card_id && r.status === (locked ? "frozen" : "active"));
  }
}
