import { cardPhone } from "../../../../packages/sdk/src/card-contact.ts";
import { randomUUID } from "node:crypto";
import type { CustodyRequest } from "../../../../packages/sdk/src/custodial.ts";
import { cardTag } from "../buvei.ts";
import { safeIssuerDetail } from "../issuer-diagnostic.ts";
import type { Issuer, IssuerCard } from "../buvei.ts";
import { HttpError } from "../http.ts";
import { isVibed, type VibedOnline } from "./vibed.ts";
import { CustodyLedger } from "./ledger.ts";

export interface CustodyCardConfig {
  provider: string;
  currency?: "USD" | "GBP";
  openingMin: number;
  openingMax: number;
  maxCardFee: number;
  serviceFeeBps?: number;
  vibed?: VibedOnline;
  firstBuyer?: string;
}
interface CardTerms {
  provider: string;
  currency: "USD" | "GBP";
  native_cost: number;
  phone_required: number;
}
interface Quote extends CardTerms {
  id: string;
  owner: string;
  opening: number;
  cost: number;
  fee: string;
  expires: number;
}
interface Order extends CardTerms {
  mobile_prefix: string | null;
  mobile: string | null;
  id: string;
  owner: string;
  quote: string;
  opening: number;
  cost: number;
  fee: string;
  first_name: string;
  last_name: string;
  tag: string;
  status: "queued" | "issuing" | "review" | "active" | "refunded";
  card_id: string | null;
  last4: string | null;
  at: number;
}
const total = (o: { cost: number; fee: string }) => BigInt(o.cost) * 10000n + BigInt(o.fee);
const units = (cents: number) => BigInt(cents) * 10_000n;
const ISSUANCE_WAIT_SECONDS = 120;
function holder(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z '-]{0,49}$/.test(value.trim()))
    throw new HttpError(400, "Enter the cardholder's name using Latin letters.");
  return value.trim();
}

/** A prefunded issuer pays for issuance. Customer USDC stays reserved until a card is confirmed.
 * No public routes are enabled by constructing this class. Provider writes happen only in tick(). */
export class CustodyCards {
  holder?: (owner: string) => Promise<boolean>;
  private running = false;
  readonly ledger: CustodyLedger;
  readonly issuer: Issuer;
  readonly config: CustodyCardConfig;
  constructor(ledger: CustodyLedger, issuer: Issuer, config: CustodyCardConfig) {
    this.ledger = ledger;
    this.issuer = issuer;
    this.config = config;
    if (
      !Number.isSafeInteger(config.serviceFeeBps ?? 8) ||
      (config.serviceFeeBps ?? 8) < 0 ||
      (config.serviceFeeBps ?? 8) > 10000
    )
      throw Error("Invalid card service fee");
    ledger.db.exec(
      "CREATE TABLE IF NOT EXISTS custody_card_quotes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, opening INTEGER NOT NULL, cost INTEGER NOT NULL, expires INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS custody_card_orders (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES custody_accounts(key), quote TEXT UNIQUE NOT NULL REFERENCES custody_card_quotes(id), opening INTEGER NOT NULL, cost INTEGER NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL, tag TEXT UNIQUE NOT NULL, status TEXT NOT NULL, card_id TEXT UNIQUE, last4 TEXT, at INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS custody_card_controls (id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES custody_card_orders(id), locked INTEGER NOT NULL CHECK(locked IN (0,1)), status TEXT NOT NULL, at INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS custody_card_attempts (order_id TEXT PRIMARY KEY REFERENCES custody_card_orders(id), category TEXT NOT NULL, response_hash TEXT, at INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS custody_card_attempt_details (order_id TEXT PRIMARY KEY REFERENCES custody_card_attempts(order_id), detail TEXT NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS custody_card_owner ON custody_card_orders(owner,at);",
    );
    for (const table of ["custody_card_quotes", "custody_card_orders"]) {
      if (
        !ledger.db
          .prepare("PRAGMA table_info(" + table + ")")
          .all()
          .some((c) => c.name === "fee")
      )
        ledger.db.exec("ALTER TABLE " + table + " ADD COLUMN fee TEXT NOT NULL DEFAULT '0'");
    }
    // Legacy orders keep the old USD program regardless of the active release's configuration.
    ledger.atomic(() => {
      for (const table of ["custody_card_quotes", "custody_card_orders"]) {
        const names = new Set(
          ledger.db
            .prepare("PRAGMA table_info(" + table + ")")
            .all()
            .map((c) => c.name),
        );
        const columns: Record<string, string> = {
          provider: "TEXT NOT NULL DEFAULT 'v_7a3483'",
          currency: "TEXT NOT NULL DEFAULT 'USD'",
          native_cost: "INTEGER",
          phone_required: "INTEGER NOT NULL DEFAULT 0",
        };
        if (table === "custody_card_orders") {
          columns.mobile_prefix = "TEXT";
          columns.mobile = "TEXT";
        }
        for (const [name, type] of Object.entries(columns))
          if (!names.has(name)) ledger.db.exec("ALTER TABLE " + table + " ADD COLUMN " + name + " " + type);
        ledger.db.exec("UPDATE " + table + " SET native_cost=cost WHERE native_cost IS NULL");
      }
    });
  }
  private pending() {
    return this.ledger.db
      .prepare(
        "SELECT * FROM custody_card_orders WHERE status IN ('queued','issuing','review') ORDER BY at,rowid",
      )
      .all() as unknown as Order[];
  }
  private pilot() {
    const { provider, firstBuyer } = this.config;
    if (!firstBuyer || !isVibed(provider)) return false;
    return !this.ledger.db
      .prepare("SELECT 1 FROM custody_card_orders WHERE owner=? AND provider=? AND status='active' LIMIT 1")
      .get(firstBuyer, provider);
  }
  private checkBuyer(account: string, opening: number) {
    if (this.pilot() && (account !== this.config.firstBuyer || opening !== 1000))
      throw new HttpError(503, "New card orders are awaiting issuer verification.");
  }
  private online(program: string) {
    const v = this.config.vibed;
    if (!v || v.program !== program) throw new HttpError(503, "This card service is unavailable.");
    return v;
  }
  private async capacity(opening: number, exclude = "") {
    const online = isVibed(this.config.provider);
    if (!online && !this.issuer.configured) throw new HttpError(503, "The card issuer is not connected.");
    const c: Awaited<ReturnType<Issuer["capacity"]>> = online
      ? await this.online(this.config.provider).capacity(opening)
      : await this.issuer.capacity(this.config.provider, opening);
    const pending = this.pending().filter((o) => o.id !== exclude);
    if (pending.some((o) => o.status !== "queued"))
      throw new HttpError(503, "An earlier card order is being checked with the issuer.");
    const currency = c.cardCurrency ?? "USD",
      nativeCost = c.nativeCostCents ?? c.costCents;
    if (
      currency !== (this.config.currency ?? "USD") ||
      (currency === "GBP" && (c.nativeCostCents === undefined || c.phoneRequired !== true))
    )
      throw new HttpError(503, "The card terms need review.");
    const reserved = pending.filter((o) => o.currency === currency).reduce((sum, o) => sum + o.native_cost, 0);
    if (
      !c.authorized ||
      opening < c.minCents ||
      c.slots <= pending.length ||
      c.balanceCents - reserved < nativeCost
    )
      throw new HttpError(503, "The issuer cannot accept a new card order now.");
    if (
      !Number.isSafeInteger(c.costCents) ||
      c.costCents <= 0 ||
      !Number.isSafeInteger(nativeCost) ||
      nativeCost < opening ||
      nativeCost - opening > this.config.maxCardFee + Math.ceil(opening * (online ? 0.038 : 0.03))
    )
      throw new HttpError(503, "The issuer's price needs review.");
    return {
      ...c,
      cardCurrency: currency,
      nativeCostCents: nativeCost,
      phoneRequired: c.phoneRequired ?? false,
    };
  }
  async quote(request: CustodyRequest) {
    const r = this.ledger.authenticate(request, "card-quote");
    this.ledger.account(r); // signature age and account existence before any provider request
    this.ledger.db
      .prepare(
        "DELETE FROM custody_card_quotes WHERE expires<? AND id NOT IN (SELECT quote FROM custody_card_orders)",
      )
      .run(this.ledger.now());
    if (
      Number(
        this.ledger.db
          .prepare("SELECT COUNT(*) AS n FROM custody_card_quotes WHERE owner=? AND expires>=?")
          .get(r.key, this.ledger.now())!.n,
      ) >= 10
    )
      throw new HttpError(429, "Wait before requesting more card prices.");
    const opening = r.fields.openingCents;
    if (
      typeof opening !== "number" ||
      !Number.isSafeInteger(opening) ||
      opening < this.config.openingMin ||
      opening > this.config.openingMax
    )
      throw new HttpError(400, "Choose a card balance within the allowed range.");
    this.checkBuyer(r.key, opening);
    const c = await this.capacity(opening);
    const q: Quote = {
      provider: this.config.provider,
      currency: c.cardCurrency,
      native_cost: c.nativeCostCents,
      phone_required: c.phoneRequired ? 1 : 0,
      id: randomUUID(),
      owner: r.key,
      opening,
      cost: c.costCents,
      fee: String(
        (units(c.costCents) * BigInt((await this.holder?.(r.key)) ? 0 : (this.config.serviceFeeBps ?? 8))) /
          10000n,
      ),
      expires: Math.min(this.ledger.now() + 120, c.quoteExpires ?? Infinity),
    };
    if (q.expires <= this.ledger.now() + 5)
      throw new HttpError(503, "The card price expired. Request a new price.");
    this.ledger.db
      .prepare(
        "INSERT INTO custody_card_quotes (id,owner,opening,cost,expires,fee,provider,currency,native_cost,phone_required) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        q.id,
        q.owner,
        q.opening,
        q.cost,
        q.expires,
        q.fee,
        q.provider,
        q.currency,
        q.native_cost,
        q.phone_required,
      );
    return {
      online: isVibed(q.provider),
      id: q.id,
      currency: q.currency,
      phoneRequired: q.phone_required === 1,
      nativeCostCents: q.native_cost,
      openingCents: q.opening,
      price: String(total(q)),
      providerCost: String(units(q.cost)),
      serviceFee: q.fee,
      expires: q.expires,
    };
  }
  buy(request: CustodyRequest, ready: () => void) {
    const r = this.ledger.authenticate(request, "card-buy");
    return this.ledger.request(r, () => {
      const q = this.ledger.db
        .prepare("SELECT * FROM custody_card_quotes WHERE id=? AND owner=?")
        .get(String(r.fields.quoteId), r.key) as unknown as Quote | undefined;
      if (!q) throw new HttpError(404, "Card quote not found.");
      const existing = this.ledger.db
        .prepare("SELECT * FROM custody_card_orders WHERE quote=?")
        .get(q.id) as unknown as Order | undefined;
      if (existing) return this.view(existing);
      if (q.expires < this.ledger.now()) throw new HttpError(409, "Card quote expired. Request a new price.");
      this.checkBuyer(r.key, q.opening);
      const online = isVibed(q.provider);
      if (online && r.fields.product !== "online")
        throw new HttpError(409, "Reload to review the Online card terms.");
      const first = online ? "" : holder(r.fields.firstName),
        last = online ? "" : holder(r.fields.lastName);
      if (first.length > 20 || last.length > 20 || first.length + last.length > 32)
        throw new HttpError(400, "Cardholder names must be at most 20 characters each and 32 combined.");
      if (q.provider !== this.config.provider || q.currency !== (this.config.currency ?? "USD"))
        throw new HttpError(409, "Card program changed. Request a new price.");
      let phone = null;
      if (q.phone_required) {
        try {
          phone = cardPhone(r.fields.mobilePrefix, r.fields.mobile);
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      // Serialize provider purchases until each order reconciles. Quotes do not reserve issuer funds.
      if (this.pending().length)
        throw new HttpError(409, "Another card order is processing. Please retry shortly.");
      ready();
      const id = randomUUID();
      this.ledger.change(r.key, -total(q), total(q));
      this.ledger.db
        .prepare(
          "INSERT INTO custody_card_orders (id,owner,quote,opening,cost,first_name,last_name,tag,status,at,fee,provider,currency,native_cost,phone_required,mobile_prefix,mobile) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          r.key,
          q.id,
          q.opening,
          q.cost,
          first,
          last,
          cardTag(id),
          "queued",
          this.ledger.now(),
          q.fee,
          q.provider,
          q.currency,
          q.native_cost,
          q.phone_required,
          phone?.mobilePrefix ?? null,
          phone?.mobile ?? null,
        );
      this.ledger.entry(id, r.key, "card_reserved", -total(q), "Card purchase");
      return this.view(this.order(id));
    });
  }
  private order(id: string) {
    return this.ledger.db.prepare("SELECT * FROM custody_card_orders WHERE id=?").get(id) as unknown as Order;
  }
  private view(o: Order) {
    return {
      online: isVibed(o.provider),
      id: o.id,
      currency: o.currency,
      status: o.status,
      openingCents: o.opening,
      price: String(total(o)),
      providerCost: String(units(o.cost)),
      serviceFee: o.fee,
      last4: o.last4,
      at: o.at,
    };
  }
  async offer() {
    let reason: string | null = null;
    let phoneRequired = (this.config.currency ?? "USD") === "GBP";
    try {
      if (this.pending().length) throw new HttpError(503, "A card order is processing. Please retry shortly.");
      phoneRequired = (await this.capacity(this.config.openingMin)).phoneRequired;
    } catch (e) {
      reason =
        e instanceof HttpError && e.status === 503 ? e.message : "The card issuer is temporarily unavailable.";
    }
    const pilotOnly = reason === null && this.pilot();
    if (pilotOnly) reason = "New card orders are awaiting issuer verification.";
    return {
      pilotOnly,
      online: isVibed(this.config.provider),
      available: reason === null,
      reason,
      currency: this.config.currency ?? "USD",
      phoneRequired,
      openingMin: this.config.openingMin,
      openingMax: this.config.openingMax,
      serviceFeeBps: this.config.serviceFeeBps ?? 8,
      topups: false,
    };
  }
  list(request: CustodyRequest) {
    const r = this.ledger.authenticate(request, "card-orders");
    this.ledger.account(r);
    return {
      pilotBuyer: this.config.firstBuyer === r.key,
      orders: (
        this.ledger.db
          .prepare("SELECT * FROM custody_card_orders WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 100")
          .all(r.key) as unknown as Order[]
      ).map((o) => this.view(o)),
    };
  }
  private owned(request: CustodyRequest, action: "card-details" | "card-codes" | "card-history" | "card-lock") {
    const r = this.ledger.authenticate(request, action);
    this.ledger.account(r);
    const o = this.ledger.db
      .prepare("SELECT * FROM custody_card_orders WHERE id=? AND owner=? AND status='active'")
      .get(String(r.fields.id), r.key) as unknown as Order | undefined;
    if (!o?.card_id || !o.last4) throw new HttpError(404, "Card not found.");
    return o;
  }
  async details(request: CustodyRequest) {
    const o = this.owned(request, "card-details");
    if (isVibed(o.provider)) return this.online(o.provider).details(o);
    return this.issuer.details(o.card_id!, o.last4!);
  }
  async codes(request: CustodyRequest) {
    const o = this.owned(request, "card-codes");
    return this.online(o.provider).codes(o);
  }
  async history(request: CustodyRequest) {
    const o = this.owned(request, "card-history");
    const control =
      this.ledger.db
        .prepare(
          "SELECT locked,status FROM custody_card_controls WHERE order_id=? ORDER BY at DESC,rowid DESC LIMIT 1",
        )
        .get(o.id) ?? null;
    if (isVibed(o.provider)) return { ...(await this.online(o.provider).history(o)), control };
    const [cards, transactions] = await Promise.all([this.issuer.cards(), this.issuer.purchases(o.card_id!)]);
    const card = cards.find((c) => c.id === o.card_id && (!c.currency || c.currency === o.currency));
    return {
      currency: o.currency,
      status: card?.status ?? "Unknown",
      balanceCents: card?.balanceCents ?? null,
      transactions,
      control,
    };
  }
  lock(request: CustodyRequest) {
    const r = this.ledger.authenticate(request, "card-lock");
    if (typeof r.fields.locked !== "boolean") throw new HttpError(400, "Choose a card lock state.");
    return this.ledger.request(r, () => {
      const o = this.owned(r, "card-lock");
      if (
        this.ledger.db
          .prepare("SELECT id FROM custody_card_controls WHERE order_id=? AND status='queued'")
          .get(o.id)
      )
        throw new HttpError(409, "Wait for the previous lock request.");
      const id = randomUUID();
      this.ledger.db
        .prepare("INSERT INTO custody_card_controls VALUES (?,?,?,?,?)")
        .run(id, o.id, r.fields.locked ? 1 : 0, "queued", this.ledger.now());
      return { id, status: "queued" };
    });
  }
  cancel(request: CustodyRequest) {
    const r = this.ledger.authenticate(request, "card-cancel");
    return this.ledger.request(r, () => {
      const o = this.ledger.db
        .prepare("SELECT * FROM custody_card_orders WHERE id=? AND owner=?")
        .get(String(r.fields.id), r.key) as unknown as Order | undefined;
      if (!o) throw new HttpError(404, "Order not found.");
      if (o.status === "refunded") return this.view(o);
      if (o.status !== "queued")
        throw new HttpError(409, "Issuance has started. The order must be reconciled with the issuer.");
      this.refundQueued(o);
      return this.view(this.order(o.id));
    });
  }
  private refundQueued(o: Order) {
    this.ledger.change(o.owner, total(o), -total(o));
    this.ledger.db
      .prepare("UPDATE custody_card_orders SET status='refunded',mobile_prefix=NULL,mobile=NULL WHERE id=?")
      .run(o.id);
    this.ledger.entry(o.id, o.owner, "card_refunded", total(o), "Card purchase");
  }
  private refundBeforeIssue(id: string) {
    this.ledger.atomic(() => {
      const o = this.order(id);
      if (o.status !== "queued") return;
      this.refundQueued(o);
    });
  }
  private review(id: string) {
    this.ledger.db
      .prepare("UPDATE custody_card_orders SET status='review' WHERE id=? AND status='issuing'")
      .run(id);
  }
  private confirm(o: Order, cards: IssuerCard[], issuerCreditCents = 0) {
    const matches = cards.filter((c) => c.tags.includes(o.tag));
    if (matches.length === 0) return;
    if (matches.length !== 1) return this.review(o.id);
    const card = matches[0];
    if ((card.currency && card.currency !== o.currency) || (card.provider && card.provider !== o.provider))
      return this.review(o.id);
    // The issuer can show a tag before the amount, profile and last four digits are ready.
    if (card.status === "CREATING") return;
    // Dashboard /card/page has no providerId. Match the immutable issuance tag and observed
    // GBP VUK1 profile; if a provider ID is ever supplied it must also match (above).
    if (
      o.currency === "GBP" &&
      (card.currency !== o.currency ||
        (!card.provider && (card.bankArea !== "GB" || card.support !== "PHONE_3DS" || card.brand !== "VISA")))
    )
      return this.review(o.id);
    if (issuerCreditCents !== 0 && (!isVibed(o.provider) || ![1, 2].includes(issuerCreditCents)))
      return this.review(o.id);
    if (
      card.status !== "ENABLE" ||
      !card.last4 ||
      !/^\d{4}$/.test(card.last4) ||
      card.balanceCents !== o.opening + issuerCreditCents
    )
      return this.review(o.id);
    this.ledger.atomic(() => {
      const current = this.order(o.id);
      if (!["issuing", "review"].includes(current.status)) return;
      this.ledger.db
        .prepare(
          "UPDATE custody_card_orders SET status='active',card_id=?,last4=?,mobile_prefix=NULL,mobile=NULL WHERE id=?",
        )
        .run(card.id, card.last4, o.id);
      this.ledger.change(o.owner, 0n, -total(o));
      this.ledger.recognizeRevenue(o.id, BigInt(o.fee), "card");
      this.ledger.entry(o.id, o.owner, "card_completed", 0n, "Card ending " + card.last4);
    });
  }
  private async processOnline(o: Order, ready: () => void, start = false) {
    try {
      const client = this.online(o.provider);
      const result = start ? await client.start(o) : await client.advance(o, ready);
      if (result === "refunded") {
        this.ledger.atomic(() => {
          const current = this.order(o.id);
          if (current.status === "issuing" || current.status === "review") this.refundQueued(current);
        });
      } else if (result === "review") this.review(o.id);
      else if (result !== "pending") this.confirm(o, [result], result.issuerCreditCents);
    } finally {
      if (this.ledger.now() - o.at >= 600) this.review(o.id);
    }
  }
  async tick(ready: () => void) {
    if (this.running) return;
    this.running = true;
    try {
      const control = this.ledger.db
        .prepare(
          "SELECT c.id,c.locked,o.id AS order_id,o.card_id FROM custody_card_controls c JOIN custody_card_orders o ON o.id=c.order_id WHERE c.status='queued' ORDER BY c.at,c.rowid LIMIT 1",
        )
        .get();
      if (control) {
        // Setting a fixed lock state is idempotent; an ambiguous result retries the same desired state.
        const card = this.order(String(control.order_id));
        if (isVibed(card.provider))
          await this.online(card.provider).lock(card, control.locked === 1, String(control.id));
        else await this.issuer.lock(String(control.card_id), control.locked === 1);
        this.ledger.db
          .prepare("UPDATE custody_card_controls SET status='completed' WHERE id=?")
          .run(String(control.id));
      }
      // Unknown outcomes survive restart and are reconciled, never issued or refunded again.
      const uncertain = this.pending().filter((o) => o.status !== "queued");
      if (uncertain.length) {
        for (const o of uncertain) {
          if (isVibed(o.provider)) await this.processOnline(o, ready);
          else {
            this.reconcileAttempt(o.id);
            this.confirm(o, await this.issuer.cards());
          }
        }
        return;
      }
      const o = this.pending()[0];
      if (!o) return;
      ready();
      if (o.provider !== this.config.provider || o.currency !== (this.config.currency ?? "USD")) {
        this.refundBeforeIssue(o.id);
        return;
      }
      const c = await this.capacity(o.opening, o.id).catch((e) => {
        // No provider write has occurred. Resolve a queued reservation if the prefunded balance disappeared.
        if (!isVibed(o.provider)) throw e;
        this.refundBeforeIssue(o.id);
        return null;
      });
      if (!c) return;
      if (
        c.costCents !== o.cost ||
        c.nativeCostCents !== o.native_cost ||
        c.cardCurrency !== o.currency ||
        Number(c.phoneRequired) !== o.phone_required
      ) {
        this.refundBeforeIssue(o.id);
        return;
      }
      ready();
      const claimed = this.ledger.db
        .prepare("UPDATE custody_card_orders SET status='issuing' WHERE id=? AND status='queued'")
        .run(o.id).changes;
      if (!claimed) return;
      if (isVibed(o.provider)) {
        await this.processOnline(o, ready, true);
        return;
      }
      // The write-ahead state commits before the provider call. No automatic retry of issuance.
      try {
        const result = await this.issuer.issue(
          o.provider,
          o.tag,
          o.first_name,
          o.last_name,
          o.opening,
          o.phone_required ? cardPhone(o.mobile_prefix, o.mobile) : undefined,
        );
        this.ledger.db
          .prepare("INSERT INTO custody_card_attempts VALUES (?,?,?,?)")
          .run(o.id, result.category, result.responseHash, this.ledger.now());
        if (result.category === "provider_rejected" || result.category === "http_rejected") {
          try {
            const detail = JSON.stringify(safeIssuerDetail(result));
            this.ledger.db
              .prepare("INSERT INTO custody_card_attempt_details (order_id,detail) VALUES (?,?)")
              .run(o.id, detail);
          } catch {
            console.warn("Could not record card issuer diagnostics");
          }
        }
      } finally {
        this.reconcileAttempt(o.id);
      }
      this.confirm(this.order(o.id), await this.issuer.cards());
    } finally {
      this.running = false;
    }
  }
  private reconcileAttempt(id: string) {
    this.ledger.atomic(() => {
      const o = this.order(id);
      if (o.status !== "issuing" && o.status !== "review") return;
      const attempt = this.ledger.db
        .prepare("SELECT category,at FROM custody_card_attempts WHERE order_id=?")
        .get(id);
      // Only an explicit business rejection is a definite no. HTTP/transport ambiguity is not.
      if (attempt?.category === "provider_rejected") return this.refundQueued(o);
      // Only a durable acknowledgement allows a normal wait. Never restart the clock or the POST.
      if (
        o.status === "issuing" &&
        (attempt?.category !== "accepted" || this.ledger.now() - Number(attempt.at) >= ISSUANCE_WAIT_SECONDS)
      )
        this.review(id);
    });
  }
}
