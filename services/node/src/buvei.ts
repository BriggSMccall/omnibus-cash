// Buvei adapter for existing card accounts. An ambiguous result requires reconciliation.
import { createHash } from "node:crypto";
import { HttpError } from "./http.ts";
import { issuerSignals } from "./issuer-diagnostic.ts";
import { cardPhone, type CardPhone } from "../../../packages/sdk/src/card-contact.ts";

const BASE = "https://api.buvei.com/v1/b";

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;

/** The order's tag at the issuer: 19 letters and digits. */
export function cardTag(orderId: string): string {
  const bits = createHash("sha256").update(orderId).digest("hex").slice(0, 20);
  return (
    "OMN" +
    BigInt("0x" + bits)
      .toString(36)
      .toUpperCase()
      .padStart(16, "0")
  );
}

export function issuerId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(value))
    throw new IssuerError("Invalid card or transaction identifier.");
  return value;
}

export class IssuerError extends HttpError {
  constructor(message = "The card issuer is temporarily unavailable. Please try again.") {
    super(502, message);
  }
}

/** What a request that moves money got back: bounded metadata only, never the raw reply. */
export interface Diagnostic {
  httpStatus: number | null;
  code: string | null;
  category: "accepted" | "transport" | "http_rejected" | "provider_rejected" | "unexpected_reply";
  responseHash: string | null;
  hint: "tag" | "name" | "authorization" | "balance" | null;
  signals?: string[];
}

export function diagnosticOf(status: number, text: string): Diagnostic {
  let b: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(text);
    if (object(v)) b = v;
  } catch {
    // Not JSON: neither a yes nor a no.
  }
  const code =
    typeof b?.code === "number" && Number.isSafeInteger(b.code)
      ? String(b.code)
      : typeof b?.code === "string" && /^[A-Z_0-9-]{1,40}$/.test(b.code)
        ? b.code
        : null;
  const message =
    typeof b?.message === "string"
      ? b.message.toLowerCase()
      : typeof b?.msg === "string"
        ? b.msg.toLowerCase()
        : "";
  const extra = object(b?.extra) ? b.extra : null;
  const hint = /tag/.test(message)
    ? "tag"
    : /name/.test(message)
      ? "name"
      : /pay.?code|authoriz|forbidden|session expired/.test(message) || extra?.status === "INIT"
        ? "authorization"
        : /balance|insufficient/.test(message)
          ? "balance"
          : null;
  const rejected = !!b && (b.success === false || b.result === false || (code !== null && code !== "200"));
  const accepted = !!b && !rejected && (b.success === true || b.result === true || code === "200");
  return {
    httpStatus: status,
    code,
    hint,
    ...(rejected || status < 200 || status >= 300 ? { signals: issuerSignals(b) } : {}),
    responseHash: createHash("sha256").update(text).digest("hex"),
    category:
      status < 200 || status >= 300
        ? "http_rejected"
        : rejected
          ? "provider_rejected"
          : accepted
            ? "accepted"
            : "unexpected_reply",
  };
}

/** A definite no: nothing was issued or charged. Anything else that is not a yes is unknown. */
export const refused = (d: Diagnostic) => d.category === "http_rejected" || d.category === "provider_rejected";

export interface IssuerCard {
  id: string;
  status: string;
  last4: string | null;
  balanceCents: number;
  tags: string[];
  currency?: "USD" | "GBP";
  provider?: string;
  bankArea?: string;
  support?: string;
  brand?: string;
}

export interface IssuerPurchase {
  id: string;
  cardId: string;
  merchant: string;
  status: string;
  amountCents: number;
  currency: string;
  feeCents: number;
  at: number;
}

export interface Capacity {
  /** Cost is USD cents; wallet balance and native cost use cardCurrency. USD is the legacy default. */
  cardCurrency?: "USD" | "GBP";
  nativeCostCents?: number;
  phoneRequired?: boolean;
  /** Unix seconds: FX-derived prices never outlive the provider quote. */
  quoteExpires?: number;
  /** The issuer account's balance and how many more cards it may open. */
  balanceCents: number;
  slots: number;
  /** What a card with this opening balance costs in all, as the issuer quotes it. */
  costCents: number;
  /** The issuer's payment authorization: without it, nothing can be bought. */
  authorized: boolean;
  /** The program's smallest opening balance, and its top-up fee as a fraction. */
  minCents: number;
  topupFeeRate: number;
}

/** A dashboard quote in the card's actual currency. This is not a USDC purchase price.
 * GBP and USD have separate issuer wallets; never compare a GBP price with USD liquidity. */
export interface NativeCardQuote {
  provider: string;
  currency: "USD" | "GBP";
  bankArea: string;
  phone3ds: boolean;
  balanceCents: number;
  slots: number;
  authorized: boolean;
  minCents: number;
  openingCents: number;
  issuanceCents: number;
  fundingCents: number;
  discountCents: number;
  costCents: number;
  topupFeeRate: number;
}

/** What the node needs of an issuer: Buvei here, a fake in the tests. */
export interface Issuer {
  readonly configured: boolean;
  capacity(provider: string, openingCents: number): Promise<Capacity>;
  issue(
    provider: string,
    tag: string,
    firstName: string,
    lastName: string,
    openingCents: number,
    phone?: CardPhone,
  ): Promise<Diagnostic>;
  cards(): Promise<IssuerCard[]>;
  details(cardId: string, last4: string): Promise<{ number: string; cvv: string; month: string; year: string }>;
  purchases(cardId: string): Promise<IssuerPurchase[]>;
  lock(cardId: string, locked: boolean): Promise<void>;
  recharge(cardId: string, amountCents: number): Promise<Diagnostic>;
  /** Keeps the session alive: it expires when nobody uses it. */
  ping(): Promise<void>;
}

export class Buvei implements Issuer {
  private readonly token: string;
  readonly configured: boolean;
  private readonly transport: typeof fetch;

  private readonly base: string;

  /** `base` is the issuer's own unless a rehearsal points it at a stand-in (BUVEI_BASE). */
  constructor(token = "", transport: typeof fetch = fetch, base = BASE) {
    this.token = token.trim().replace(/^bearer\s+/i, "");
    this.configured = this.token.length > 0 && !/\s/.test(this.token);
    this.transport = transport;
    this.base = base.replace(/\/$/, "");
  }

  private headers(): Record<string, string> {
    // The dashboard's own request headers.
    return {
      accept: "application/json",
      "content-type": "application/json; charset=utf-8",
      authorization: `bearer ${this.token}`,
      origin: "https://app.buvei.com",
      referer: "https://app.buvei.com/",
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
    };
  }

  /** A read (or the price quote, a POST that buys nothing): its result, or the issuer is unavailable. */
  private async read(path: string, post?: unknown): Promise<unknown> {
    if (!this.configured) throw new HttpError(503, "The card issuer is not connected yet.");
    try {
      const res = await this.transport(`${this.base}${path}`, {
        method: post === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: this.headers(),
        ...(post === undefined ? {} : { body: JSON.stringify(post) }),
      });
      if (res.status === 401)
        throw new HttpError(
          503,
          "The card service connection has expired. New purchases are paused while it is renewed.",
        );
      if (!res.ok) throw new Error();
      const body: unknown = await res.json();
      if (object(body) && String(body.code) === "401")
        throw new HttpError(
          503,
          "The card service connection has expired. New purchases are paused while it is renewed.",
        );
      if (!object(body) || body.success !== true || body.code !== 200 || !("result" in body)) throw new Error();
      return body.result;
    } catch (err) {
      if (err instanceof HttpError && err.status === 503) throw err;
      throw new IssuerError();
    }
  }

  /** A request that moves money: sent once, its reply kept as a diagnostic, a lost reply as "transport". */
  private async act(path: string, body: unknown): Promise<Diagnostic> {
    if (!this.configured) throw new HttpError(503, "The card issuer is not connected yet.");
    try {
      const res = await this.transport(`${this.base}${path}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: this.headers(),
        body: JSON.stringify(body),
      });
      return diagnosticOf(res.status, await res.text());
    } catch {
      return { httpStatus: null, code: null, category: "transport", responseHash: null, hint: null };
    }
  }

  async ping(): Promise<void> {
    await this.read("/user/getAuth");
  }

  /** Read-only, including Buvei's POST /price. No exchange or issuance happens here. */
  async nativeQuote(provider: string, openingCents: number): Promise<NativeCardQuote> {
    if (!integer(openingCents) || openingCents < 1) throw new HttpError(400, "Invalid card opening balance.");
    const [auth, programs, quote] = await Promise.all([
      this.read("/user/getAuth"),
      this.read("/card/provider/list"),
      this.read("/card/issuing/price", { number: 1, providerId: issuerId(provider), amount: openingCents }),
    ]);
    if (!object(auth) || !object(auth.overview) || !Array.isArray(programs)) throw new IssuerError();
    const o = auth.overview;
    const p = programs.find((v) => object(v) && v.providerId === provider);
    if (
      !object(p) ||
      (p.currency !== "USD" && p.currency !== "GBP") ||
      !object(p.minAmount) ||
      p.minAmount.currency !== p.currency ||
      !integer(p.minAmount.amount) ||
      p.minAmount.amount < 1 ||
      p.viewControl !== "VIEWABLE" ||
      !object(p.feeConfig)
    ) {
      throw new HttpError(503, "The card program is unavailable right now.");
    }
    const usd = p.currency === "USD" && p.bankArea === "SG" && p.support === "NO";
    const gbp = p.currency === "GBP" && p.bankArea === "GB" && p.support === "PHONE_3DS";
    if (
      (!usd && !gbp) ||
      p.supportPin !== false ||
      p.addressRequired === true ||
      p.requireKycCardholder === true ||
      p.fixHolderName === true
    ) {
      throw new HttpError(503, "The card program now asks for more details. New cards are paused.");
    }
    const currency = p.currency;
    const fee = p.feeConfig.newCardFee;
    const rate = p.feeConfig.topupFeeRate;
    if (
      !object(fee) ||
      fee.currency !== currency ||
      !integer(fee.amount) ||
      typeof rate !== "number" ||
      !Number.isFinite(rate) ||
      rate < 0 ||
      rate > 0.2
    )
      throw new IssuerError();
    // The dashboard's GBP wallet is distinct. Missing or conflicting data is never treated as USD.
    const balance = currency === "GBP" ? o.gbpAvailableBalance : o.availableBalance;
    if (
      !Number.isSafeInteger(balance) ||
      !object(o.cardConfig) ||
      !integer(o.cardConfig.remainCardCount) ||
      !object(quote)
    )
      throw new IssuerError();
    if (o.wallets !== undefined) {
      if (!Array.isArray(o.wallets)) throw new IssuerError();
      const wallets = o.wallets.filter((v) => object(v) && v.currency === currency);
      if (wallets.length !== 1 || !object(wallets[0]) || wallets[0].availableBalance !== balance)
        throw new IssuerError();
    }
    const quoted = (key: string) => {
      const value = quote[key];
      if (!object(value) || value.currency !== currency || !integer(value.amount)) throw new IssuerError();
      return value.amount;
    };
    const opening = quoted("totalRecharge");
    const issuance = quoted("totalIssuingCardFee");
    const funding = quoted("totalRechargeFee");
    const discount = quoted("totalDiscountAmount");
    const cost = quoted("totalCostMoney");
    const gross = opening + issuance + funding;
    if (
      !Number.isSafeInteger(gross) ||
      opening !== openingCents ||
      issuance !== fee.amount ||
      discount > gross ||
      cost !== gross - discount ||
      cost < openingCents
    ) {
      throw new HttpError(503, "The issuer's quote does not add up. New cards are paused.");
    }
    return {
      provider,
      currency,
      bankArea: String(p.bankArea),
      phone3ds: gbp,
      balanceCents: balance as number,
      slots: o.cardConfig.remainCardCount,
      authorized: object(o.payCodeStatus) && o.payCodeStatus.status === "PASS",
      minCents: p.minAmount.amount,
      openingCents: opening,
      issuanceCents: issuance,
      fundingCents: funding,
      discountCents: discount,
      costCents: cost,
      topupFeeRate: rate,
    };
  }

  /** Dashboard module 14965: exact-receive quote; never calls /exchange/execute. */
  async usdPriceForGbp(pence: number): Promise<{ costCents: number; expires: number }> {
    const q = await this.read("/exchange/quote", { sellCurrency: "USD", buyCurrency: "GBP", buyAmount: pence });
    if (
      !object(q) ||
      q.sellCurrency !== "USD" ||
      q.buyCurrency !== "GBP" ||
      q.buyAmount !== pence ||
      !integer(q.sellAmount) ||
      q.sellAmount < 1 ||
      !integer(q.expireAt) ||
      q.expireAt <= Date.now() + 5000 ||
      q.expireAt > Date.now() + 300000
    )
      throw new IssuerError("The card conversion quote is unavailable. Request a new price.");
    const rate = String(q.rate);
    if (!/^\d{1,4}(?:\.\d{1,12})?$/.test(rate)) throw new IssuerError();
    const [whole, fraction = ""] = rate.split("."),
      scale = 10n ** BigInt(fraction.length),
      numerator = BigInt(whole + fraction);
    if (numerator <= 0n || (BigInt(pence) * scale + numerator - 1n) / numerator !== BigInt(q.sellAmount))
      throw new IssuerError("The card conversion quote does not add up.");
    return { costCents: q.sellAmount, expires: Math.floor(q.expireAt / 1000) };
  }

  async capacity(provider: string, openingCents: number): Promise<Capacity> {
    const q = await this.nativeQuote(provider, openingCents);
    if (q.currency === "GBP") {
      if (provider !== "v_33afb0" || !q.phone3ds)
        throw new HttpError(503, "The card program is unavailable right now.");
      const fx = await this.usdPriceForGbp(q.costCents);
      return {
        balanceCents: q.balanceCents,
        slots: q.slots,
        costCents: fx.costCents,
        authorized: q.authorized,
        minCents: q.minCents,
        topupFeeRate: q.topupFeeRate,
        cardCurrency: "GBP",
        nativeCostCents: q.costCents,
        phoneRequired: true,
        quoteExpires: fx.expires,
      };
    }
    return {
      balanceCents: q.balanceCents,
      slots: q.slots,
      costCents: q.costCents,
      authorized: q.authorized,
      minCents: q.minCents,
      topupFeeRate: q.topupFeeRate,
    };
  }

  issue(
    provider: string,
    tag: string,
    firstName: string,
    lastName: string,
    openingCents: number,
    phone?: CardPhone,
  ): Promise<Diagnostic> {
    // Dashboard 7000.0_6_36.706538fb, module 77000: prefix + national number in one `mobile` field.
    // No registerMethod/mobilePrefix properties are sent by the dashboard issuance form.
    if (phone && provider !== "v_33afb0")
      throw new HttpError(400, "This card program does not accept a phone.");
    const contact = provider === "v_33afb0" ? cardPhone(phone?.mobilePrefix, phone?.mobile) : null;
    return this.act("/card/issuing", {
      number: 1,
      firstName,
      lastName,
      amount: openingCents,
      providerId: issuerId(provider),
      tags: [tag],
      ...(contact ? { mobile: contact.mobilePrefix + contact.mobile } : {}),
    });
  }

  async cards(): Promise<IssuerCard[]> {
    const out: IssuerCard[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this.read(`/card/page?current=${page}&size=100`);
      if (
        !object(data) ||
        !Array.isArray(data.data) ||
        !integer(data.total) ||
        !integer(data.size) ||
        data.size < 1 ||
        data.current !== page ||
        data.data.length > 100
      )
        throw new IssuerError();
      for (const row of data.data) {
        if (!object(row) || !integer(row.balance) || typeof row.status !== "string") throw new IssuerError();
        // The page carries the card number, CVV and contact fields too: only these are kept.
        out.push({
          id: issuerId(row.cardId),
          status: row.status,
          ...(row.currency === "USD" || row.currency === "GBP" ? { currency: row.currency } : {}),
          ...(typeof row.bankArea === "string" && /^[A-Z]{2}$/.test(row.bankArea)
            ? { bankArea: row.bankArea }
            : {}),
          ...(typeof row.support === "string" && /^[A-Z0-9_]{1,40}$/.test(row.support)
            ? { support: row.support }
            : {}),
          ...(typeof row.brand === "string" && /^[A-Z]{1,20}$/.test(row.brand) ? { brand: row.brand } : {}),
          ...(typeof row.providerId === "string" ? { provider: issuerId(row.providerId) } : {}),
          balanceCents: row.balance,
          last4: typeof row.last4 === "string" && /^\d{4}$/.test(row.last4) ? row.last4 : null,
          tags: Array.isArray(row.tags)
            ? row.tags.filter((v): v is string => typeof v === "string").slice(0, 10)
            : [],
        });
      }
      if (page * data.size >= data.total) return out;
    }
    throw new IssuerError("The issuer's card list is longer than this node reads.");
  }

  async details(cardId: string, last4: string) {
    const d = await this.read(`/card/sensitiveInfo?cardId=${issuerId(cardId)}`);
    if (!object(d)) throw new IssuerError("Card details are temporarily unavailable.");
    const number = String(d.number ?? "").replace(/\s/g, "");
    const cvv = String(d.cvv ?? "");
    const month = String(d.expMonth ?? "").padStart(2, "0");
    const year = String(d.expYear ?? "");
    if (
      !/^\d{15,19}$/.test(number) ||
      !number.endsWith(last4) ||
      !/^\d{3,4}$/.test(cvv) ||
      !/^(0[1-9]|1[0-2])$/.test(month) ||
      !/^(20)?\d{2}$/.test(year)
    ) {
      throw new IssuerError("Card details are temporarily unavailable.");
    }
    return { number, cvv, month, year };
  }

  async purchases(cardId: string): Promise<IssuerPurchase[]> {
    issuerId(cardId);
    const out: IssuerPurchase[] = [];
    for (let page = 1; page <= 20; page++) {
      // The issuer may ignore the card filter: the rows are filtered here as well.
      const data = await this.read(`/card/transaction/list?current=${page}&size=100&cardId=${cardId}`);
      if (
        !object(data) ||
        !Array.isArray(data.data) ||
        !integer(data.total) ||
        !integer(data.size) ||
        data.size < 1 ||
        data.current !== page ||
        data.data.length > 100
      )
        throw new IssuerError();
      for (const row of data.data) {
        if (!object(row) || typeof row.cardId !== "string") throw new IssuerError();
        if (row.cardId !== cardId) continue;
        const amount = row.settleAmount ?? row.authAmount ?? 0;
        const at = row.authTime ?? row.settleTime ?? 0;
        if (!integer(amount) || !integer(at) || typeof row.status !== "string" || !integer(row.fee ?? 0))
          throw new IssuerError();
        const merchant = [row.merchantName, row.desc].find(
          (v): v is string => typeof v === "string" && !!v.trim(),
        );
        out.push({
          id: issuerId(row.transactionId),
          cardId,
          status: row.status,
          ...(row.currency === "USD" || row.currency === "GBP" ? { currency: row.currency } : {}),
          ...(typeof row.bankArea === "string" && /^[A-Z]{2}$/.test(row.bankArea)
            ? { bankArea: row.bankArea }
            : {}),
          ...(typeof row.support === "string" && /^[A-Z0-9_]{1,40}$/.test(row.support)
            ? { support: row.support }
            : {}),
          ...(typeof row.brand === "string" && /^[A-Z]{1,20}$/.test(row.brand) ? { brand: row.brand } : {}),
          ...(typeof row.providerId === "string" ? { provider: issuerId(row.providerId) } : {}),
          merchant: merchant?.trim().slice(0, 160) ?? "Card purchase",
          amountCents: amount,
          currency:
            typeof (row.settleCurrency ?? row.authCurrency) === "string"
              ? String(row.settleCurrency ?? row.authCurrency)
              : "USD",
          feeCents: Number(row.fee ?? 0),
          at,
        });
      }
      if (page * data.size >= data.total) return out;
    }
    throw new IssuerError("The card's history is longer than this node reads.");
  }

  async lock(cardId: string, locked: boolean): Promise<void> {
    // The dashboard's own calls: POST /card/lock and /card/unlock with { cardId }.
    const d = await this.act(locked ? "/card/lock" : "/card/unlock", { cardId: issuerId(cardId) });
    if (d.category !== "accepted")
      throw new IssuerError(
        locked ? "The card could not be frozen. Try again." : "The card could not be unfrozen. Try again.",
      );
  }

  /**
   * POST /card/recharge, the dashboard's top-up. Its fields are not in the dashboard code that was saved:
   * { cardId, amount } in cents, like issuance, is the reading of it. Top-ups stay off (CARD_TOPUPS) until
   * one is seen to work; a wrong guess is refused by the issuer, which moves no money.
   */
  recharge(cardId: string, amountCents: number): Promise<Diagnostic> {
    return this.act("/card/recharge", { cardId: issuerId(cardId), amount: amountCents });
  }
}
