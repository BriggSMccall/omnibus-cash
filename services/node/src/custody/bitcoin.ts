import { tierFromFile, type HolderTier } from "./holder.ts";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { base58 } from "@scure/base";
import { ed25519 } from "@noble/curves/ed25519.js";
import { HttpError } from "../http.ts";
import { amount, handleName } from "./ledger.ts";
import type { CustodyLedger } from "./ledger.ts";
import type { CustodySettlement } from "./chain.ts";
import type { CustodyRequest } from "../../../../packages/sdk/src/custodial.ts";
import {
  exchange,
  sats,
  validateBitcoinAddress,
  holderMessage,
  lightningText,
} from "../../../../packages/sdk/src/bitcoin.ts";
import type { BitcoinQuote, BitcoinState, BitcoinEvent } from "../../../../packages/sdk/src/bitcoin.ts";
import { loadLnd, lndChain, lndLightning, marketSource } from "./bitcoin-provider.ts";
import type { ChainProvider, LightningProvider, Market, Outcome } from "./bitcoin-provider.ts";
import { canonicalJson } from "../../../../packages/sdk/src/canonical.ts";
import { Reports } from "./reports.ts";

type Settings = {
  chain?: ChainProvider;
  observation?: () => Promise<{ identity: string; balance: bigint; height: number }>;
  ln?: LightningProvider;
  confirmations: number;
  paymentLimit: bigint;
  chainFee: bigint;
  lightningFee: bigint;
  market: () => Promise<Market>;
  // Unused operator inventory only. Customer deposits never increase these budgets.
  btcBudget: bigint;
  usdcBudget: bigint;
  token?: HolderTier;
};
type Job = {
  owner: string;
  id: string;
  kind: string;
  amount: string;
  fee: string;
  counterparty: string;
  status: BitcoinEvent["status"];
  reference: string | null;
  expires: number | null;
};
type Settlement = Pick<CustodySettlement, "rpc" | "state" | "treasuryToken">;
function check(value: unknown, reason: string, code = 400): asserts value {
  if (!value) throw new HttpError(code, reason);
}
function address(value: unknown) {
  try {
    if (typeof value === "string" && base58.decode(value).length === 32) return value;
  } catch {}
  throw new HttpError(400, "Invalid Solana address.");
}
export class BitcoinService {
  readonly ledger: CustodyLedger;
  readonly cfg: Settings;
  readonly sol: Settlement;
  readonly reports?: Reports;
  private busy = false;
  private healthy = false;
  constructor(ledger: CustodyLedger, sol: Settlement, cfg: Settings, seed?: Uint8Array) {
    this.ledger = ledger;
    this.sol = sol;
    this.cfg = cfg;
    ledger.db.exec(`
      CREATE TABLE IF NOT EXISTS bitcoin_accounts(owner TEXT PRIMARY KEY REFERENCES custody_accounts(key),available TEXT DEFAULT '0',reserved TEXT DEFAULT '0',address TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS bitcoin_quotes(id TEXT PRIMARY KEY,owner TEXT,body TEXT,expires INTEGER,used INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bitcoin_events(id TEXT,owner TEXT,kind TEXT,amount TEXT,fee TEXT,counterparty TEXT,status TEXT,reference TEXT UNIQUE,at INTEGER,expires INTEGER,PRIMARY KEY(owner,id));
      CREATE INDEX IF NOT EXISTS bitcoin_history ON bitcoin_events(owner,at);
      CREATE TABLE IF NOT EXISTS bitcoin_swaps(id TEXT PRIMARY KEY,owner TEXT,btc TEXT,usdc TEXT);
      CREATE TABLE IF NOT EXISTS holder_challenges(owner TEXT PRIMARY KEY,wallet TEXT,nonce TEXT,expires INTEGER);
      CREATE TABLE IF NOT EXISTS holder_links(owner TEXT PRIMARY KEY,wallet TEXT UNIQUE);
    `);
    if (seed) this.reports = new Reports(ledger, seed);
  }
  get db() {
    return this.ledger.db;
  }
  get enabled() {
    return !!this.cfg.chain && this.healthy && this.cfg.paymentLimit > 0n;
  }
  get convert() {
    return this.enabled && this.cfg.btcBudget > 0n && this.cfg.usdcBudget > 0n;
  }
  balance(owner: string) {
    return (
      (this.db.prepare("SELECT * FROM bitcoin_accounts WHERE owner=?").get(owner) as
        { available: string; reserved: string; address: string | null } | undefined) ?? {
        available: "0",
        reserved: "0",
        address: null,
      }
    );
  }
  total() {
    return this.db
      .prepare("SELECT available,reserved FROM bitcoin_accounts")
      .all()
      .reduce((n, r) => n + BigInt(String(r.available)) + BigInt(String(r.reserved)), 0n);
  }
  private change(owner: string, n: bigint, reserve = 0n) {
    const row = this.balance(owner),
      a = BigInt(row.available) + n,
      b = BigInt(row.reserved) + reserve;
    check(a >= 0n && b >= 0n, "Insufficient available BTC.", 409);
    this.db
      .prepare(
        "INSERT INTO bitcoin_accounts(owner,available,reserved) VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET available=excluded.available,reserved=excluded.reserved",
      )
      .run(owner, String(a), String(b));
  }
  private event(
    id: string,
    key: string,
    kind: string,
    n: bigint,
    fee: string,
    to: string,
    status: Job["status"] = "completed",
    ref: string | null = null,
    expires: number | null = null,
  ) {
    this.db
      .prepare("INSERT INTO bitcoin_events VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(id, key, kind, String(n), fee, to, status, ref, this.ledger.now(), expires);
  }
  state(owner: string): BitcoinState {
    const tier = this.cfg.token;
    const { available, reserved, address } = this.balance(owner);
    const entries = this.db
      .prepare(
        "SELECT id,kind,amount,fee,counterparty,status,reference,at,expires,'BTC' asset FROM bitcoin_events WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 100",
      )
      .all(owner) as unknown as BitcoinEvent[];
    return {
      available,
      reserved,
      address: this.enabled ? address : null,
      entries,
      enabled: this.enabled,
      lightning: this.enabled && !!this.cfg.ln,
      convert: this.convert,
      holder: false,
      mint: tier?.mint ?? null,
      minimum: tier?.minimum.toString() ?? null,
      linked: this.linked(owner),
    };
  }
  private linked(owner: string) {
    return (
      (this.db.prepare("SELECT wallet FROM holder_links WHERE owner=?").get(owner)?.wallet as
        string | undefined) ?? null
    );
  }
  challenge(r: CustodyRequest) {
    this.ledger.account(r);
    const token = this.cfg.token;
    check(token, "Token discounts are not configured.", 503);
    const wallet = address(r.fields.wallet),
      nonce = randomUUID(),
      expires = this.ledger.now() + 120;
    this.db
      .prepare("INSERT OR REPLACE INTO holder_challenges VALUES(?,?,?,?)")
      .run(r.key, wallet, nonce, expires);
    return { nonce, expires, mint: token.mint };
  }
  link(r: CustodyRequest) {
    return this.ledger.request(r, () => {
      const token = this.cfg.token;
      check(token, "Token discounts are not configured.", 503);
      const wallet = address(r.fields.wallet),
        row = this.db.prepare("SELECT * FROM holder_challenges WHERE owner=? AND wallet=?").get(r.key, wallet);
      check(
        row && row.nonce === r.fields.nonce && Number(row.expires) > this.ledger.now(),
        "Wallet challenge expired.",
      );
      const message = holderMessage(r.key, wallet, token.mint, String(row.nonce), Number(row.expires));
      let ok = false;
      try {
        ok = ed25519.verify(
          base58.decode(String(r.fields.signature)),
          new TextEncoder().encode(message),
          base58.decode(wallet),
          { zip215: false },
        );
      } catch {}
      check(ok, "The wallet signature did not match.", 403);
      check(
        !this.db.prepare("SELECT 1 FROM holder_links WHERE owner<>? AND wallet=?").get(r.key, wallet),
        "Wallet is already linked.",
        409,
      );
      this.db.prepare("DELETE FROM holder_challenges WHERE owner=?").run(r.key);
      this.db.prepare("INSERT OR REPLACE INTO holder_links VALUES(?,?)").run(r.key, wallet);
      return { wallet };
    });
  }
  async holder(owner: string) {
    const t = this.cfg.token;
    if (!t) return false;
    const wallet = this.linked(owner);
    if (!wallet) return false;
    const result = await this.sol.rpc.call<{
      value: {
        account: {
          data: { parsed: { info: { owner: string; mint: string; tokenAmount: { amount: string } } } };
        };
      }[];
    }>("getTokenAccountsByOwner", [
      wallet,
      { mint: t.mint },
      { encoding: "jsonParsed", commitment: "finalized" },
    ]);
    let n = 0n;
    for (const a of result.value) {
      const info = a.account.data.parsed.info;
      check(info.owner === wallet && info.mint === t.mint, "Could not verify token balance.", 503);
      n += BigInt(info.tokenAmount.amount);
    }
    return n >= t.minimum;
  }
  private limit(n: bigint) {
    check(n > 0n && n <= this.cfg.paymentLimit, "Outside the Bitcoin transaction limit.");
  }
  async receive(r: CustodyRequest) {
    this.ledger.account(r);
    check(this.enabled, "Bitcoin deposits are offline.", 503);
    if (r.fields.rail === "chain") {
      const old = this.balance(r.key).address;
      if (old) return { address: old };
      const a = validateBitcoinAddress(await this.cfg.chain!.address());
      return this.ledger.request(r, () => {
        this.db
          .prepare(
            "INSERT INTO bitcoin_accounts(owner,address) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET address=COALESCE(address,excluded.address)",
          )
          .run(r.key, a);
        return { address: this.balance(r.key).address };
      });
    }
    check(r.fields.rail === "lightning" && this.cfg.ln, "Lightning deposits are offline.", 503);
    const n = sats(String(r.fields.amount));
    this.limit(n);
    check(
      !this.db
        .prepare(
          "SELECT 1 FROM bitcoin_events WHERE kind='invoice' AND owner=? AND status IN ('pending','review')",
        )
        .get(r.key),
      "You already have an open invoice.",
      409,
    );
    const inv = await this.cfg.ln.invoice(String(n));
    return this.ledger.request(r, () => {
      this.event(randomUUID(), r.key, "invoice", n, "0", inv.request, "pending", inv.hash, inv.expires);
      return inv;
    });
  }
  async quote(r: CustodyRequest): Promise<BitcoinQuote> {
    this.ledger.account(r);
    check(this.enabled, "Bitcoin payments are offline.", 503);
    const { kind, asset } = r.fields,
      target = String(r.fields.to ?? "");
    check(
      kind === "convert" || kind === "pay" || kind === "send" || kind === "withdraw",
      "Choose an operation.",
    );
    check(asset === "BTC" || (asset === "USDC" && kind === "convert"), "Invalid asset.");
    const now = this.ledger.now();
    this.db.prepare("DELETE FROM bitcoin_quotes WHERE expires<=? AND used=0").run(now);
    check(
      !this.db.prepare("SELECT 1 FROM bitcoin_quotes WHERE owner=? AND used=0 LIMIT 1 OFFSET 9").get(r.key),
      "Wait for an earlier quote to expire.",
      429,
    );
    let n = 0n,
      fee = 0n,
      to = target,
      expires = now + 60,
      invoiceHash: string | undefined;
    if (kind === "pay") {
      check(this.cfg.ln, "Lightning is offline.", 503);
      to = lightningText(target);
      const d = await this.cfg.ln.decode(to);
      check(
        !this.db.prepare("SELECT 1 FROM bitcoin_events WHERE reference=?").get(d.hash),
        "Own or previously submitted invoice.",
      );
      n = sats(d.amount);
      fee = this.cfg.lightningFee;
      expires = Math.min(expires, d.expires - 5);
      invoiceHash = d.hash;
    } else {
      n = asset === "USDC" ? amount(r.fields.amount) : sats(String(r.fields.amount));
      if (kind === "withdraw") {
        to = validateBitcoinAddress(target);
        fee = this.cfg.chainFee;
        check(n >= 546n, "Minimum withdrawal is 546 sats.");
        check(
          !this.db.prepare("SELECT 1 FROM bitcoin_accounts WHERE address=?").get(to),
          "Use Send for another Omnibus account.",
        );
      }
      if (kind === "send") {
        const name = handleName(target),
          account = this.db.prepare("SELECT key FROM custody_accounts WHERE handle=?").get(name);
        check(account && account.key !== r.key, "Choose a different registered handle.");
        to = name + ".strt";
      }
    }
    const q: BitcoinQuote = {
      id: randomUUID(),
      kind,
      asset,
      to,
      amount: String(n),
      fee: String(fee),
      total: String(n + fee),
      output: String(n),
      expires,
      invoiceHash,
    };
    if (kind === "convert") {
      check(this.convert, "Exchange is offline.", 503);
      const [m, holder] = await Promise.all([this.cfg.market(), this.holder(r.key)]);
      const buy = asset === "USDC";
      q.to = buy ? "BTC" : "USDC";
      q.expires = m.at + 25;
      Object.assign(q, exchange(asset, n, BigInt(buy ? m.ask : m.bid), holder));
      check(
        (buy ? BigInt(q.output) : n) <= BigInt(buy ? m.askSize : m.bidSize),
        "Too large for this market quote.",
      );
    }
    this.limit(asset === "BTC" ? n : BigInt(q.output));
    check(q.expires > this.ledger.now() + 2, "Expired invoice or price.");
    this.db
      .prepare("INSERT INTO bitcoin_quotes(id,owner,body,expires) VALUES(?,?,?,?)")
      .run(q.id, r.key, JSON.stringify(q), q.expires);
    return q;
  }
  private inventory(btc: bigint, usdc: bigint) {
    const remaining = this.db
      .prepare("SELECT btc,usdc FROM bitcoin_swaps")
      .all()
      .reduce<{ btc: bigint; usdc: bigint }>(
        (a, r) => ({ btc: a.btc - BigInt(String(r.btc)), usdc: a.usdc - BigInt(String(r.usdc)) }),
        { btc: this.cfg.btcBudget, usdc: this.cfg.usdcBudget },
      );
    check(remaining.btc >= btc && remaining.usdc >= usdc, "Operator inventory is insufficient.", 409);
  }
  async commit(r: CustodyRequest, ready: () => void) {
    if (
      Math.abs(r.at - this.ledger.now()) > 120 &&
      !this.db.prepare("SELECT 1 FROM custody_requests WHERE owner=? AND nonce=?").get(r.key, r.nonce)
    )
      throw new HttpError(401, "Request expired.");
    const id = String(r.fields.id);
    const row = this.db.prepare("SELECT body,used FROM bitcoin_quotes WHERE id=? AND owner=?").get(id, r.key);
    check(row, "Quote unavailable.", 404);
    const q = JSON.parse(String(row.body)) as BitcoinQuote;
    // A committed nonce can be recovered even during a provider outage.
    const [chain, sol] = row.used
      ? []
      : await Promise.all([this.cfg.chain?.balance(), q.kind === "convert" ? this.sol.state() : undefined]);
    return this.ledger.request(r, () => {
      if (r.fields.proof)
        check(
          canonicalJson(r.fields.quote) === canonicalJson(q),
          "Payment details changed. Request another quote.",
          409,
        );
      check(!row.used, "Quote already confirmed.", 409);
      ready();
      check(this.enabled && chain, "Bitcoin payments are offline.", 503);
      check(
        q.expires > this.ledger.now() &&
          this.db.prepare("UPDATE bitcoin_quotes SET used=1 WHERE id=? AND used=0").run(id).changes === 1,
        "Quote expired or already confirmed.",
        409,
      );
      const n = BigInt(q.total);
      check(chain.balance >= this.total(), "BTC reconciliation required.", 503);
      if (q.kind === "convert") {
        check(this.convert && sol, "Exchange is offline.", 503);
        const btc = q.asset === "BTC" ? -n : BigInt(q.output),
          usd = q.asset === "USDC" ? -n : BigInt(q.output);
        this.inventory(btc, usd);
        check(
          sol.reserve >= this.ledger.liabilities() + (usd > 0n ? usd : 0n) &&
            chain.balance >= this.total() + btc,
          "Insufficient confirmed inventory.",
          409,
        );
        this.change(r.key, btc);
        this.ledger.change(r.key, usd, 0n);
        this.ledger.entry(id, r.key, "convert", usd, "Bitcoin");
        this.event(id, r.key, "convert", btc, q.asset === "BTC" ? q.fee : "0", "USDC");
        this.db.prepare("INSERT INTO bitcoin_swaps VALUES(?,?,?,?)").run(id, r.key, String(btc), String(usd));
      } else if (q.kind === "send") {
        const dest = this.db.prepare("SELECT key FROM custody_accounts WHERE handle=?").get(handleName(q.to));
        check(dest && dest.key !== r.key, "Handle unavailable.", 409);
        const sender = this.ledger.row(r.key).handle;
        this.change(r.key, -n);
        this.change(String(dest.key), n);
        this.event(id, r.key, "sent", -n, "0", q.to);
        this.event(id, String(dest.key), "received", n, "0", sender ? sender + ".strt" : "Omnibus account");
      } else {
        if (q.kind === "pay")
          check(
            this.cfg.ln &&
              !this.db.prepare("SELECT 1 FROM bitcoin_events WHERE reference=?").get(q.invoiceHash!),
            "Invoice already submitted or Lightning offline.",
            409,
          );
        this.change(r.key, -n, n);
        this.event(id, r.key, q.kind, -n, q.fee, q.to, "reserved", q.invoiceHash ?? null, q.expires);
        return { id, status: "reserved" };
      }
      return { id, status: "completed" };
    });
  }
  private settle(job: Job, outcome: Outcome) {
    if (outcome === "pending") return;
    this.ledger.atomic(() => {
      const invoice = job.kind === "invoice";
      const status = invoice && outcome === "failed" ? "expired" : outcome;
      if (
        !this.db
          .prepare(
            "UPDATE bitcoin_events SET status=? WHERE id=? AND owner=? AND status IN ('pending','review')",
          )
          .run(status, job.id, job.owner).changes
      )
        return;
      if (outcome === "review") return;
      const n = BigInt(job.amount);
      if (invoice) {
        if (outcome === "completed") this.change(job.owner, n);
      } else this.change(job.owner, outcome === "failed" ? -n : 0n, n);
    });
  }
  private async reconcile(chain: ChainProvider) {
    const { ln, confirmations } = this.cfg;
    const rows = await chain.payments();
    const confirmed = new Map(
      rows.filter((p) => p.confirmations >= confirmations).map((p) => [p.reference, p]),
    );
    // A missing previously credited outpoint needs human review. Never silently claw it back.
    for (const old of this.db
      .prepare("SELECT reference,amount FROM bitcoin_events WHERE kind='deposit'")
      .all()) {
      if (confirmed.get(String(old.reference))?.amount !== old.amount)
        throw Error("Bitcoin reorganization or incomplete transaction list");
    }
    this.ledger.atomic(() => {
      for (const p of confirmed.values()) {
        const owner = this.db
          .prepare("SELECT owner FROM bitcoin_accounts WHERE address=?")
          .get(p.address)?.owner;
        if (!owner || this.db.prepare("SELECT 1 FROM bitcoin_events WHERE reference=?").get(p.reference))
          continue;
        const n = sats(p.amount);
        this.change(String(owner), n);
        this.event(randomUUID(), String(owner), "deposit", n, "0", p.address, "completed", p.reference);
      }
    });
    const jobs = this.db
      .prepare("SELECT * FROM bitcoin_events WHERE status IN ('pending','review') ORDER BY at")
      .all() as unknown as Job[];
    for (const j of jobs) {
      if (j.kind === "withdraw") {
        if (j.reference && (await chain.confirmed(j.reference))) this.settle(j, "completed");
        continue;
      }
      if (!ln || !j.reference) continue;
      const result =
        j.kind === "invoice" ? await ln.incoming(j.reference, j.amount) : await ln.lookup(j.reference);
      if (
        j.kind === "invoice" &&
        result === "completed" &&
        (await chain.balance()).balance < this.total() + BigInt(j.amount)
      ) {
        this.settle(j, "review");
        continue;
      }
      this.settle(j, result);
    }
    if ((await chain.balance()).balance < this.total()) throw Error("Bitcoin backing insufficient");
    this.healthy = true;
    const j = this.db
      .prepare("SELECT * FROM bitcoin_events WHERE status='reserved' ORDER BY at,rowid LIMIT 1")
      .get() as unknown as Job | undefined;
    if (!j || !this.enabled) return;
    const q = JSON.parse(
      String(this.db.prepare("SELECT body FROM bitcoin_quotes WHERE id=?").get(j.id)!.body),
    ) as BitcoinQuote;
    if (q.kind === "pay" && !ln) return;
    // Persist an ambiguous state BEFORE leaving SQLite. Crashes and timeouts never replay payouts.
    if (
      !this.db.prepare("UPDATE bitcoin_events SET status='review' WHERE id=? AND status='reserved'").run(j.id)
        .changes
    )
      return;
    if (q.kind === "pay") {
      this.settle(j, q.expires <= this.ledger.now() ? "failed" : await ln!.pay(q));
    } else {
      const tx = await chain.payout(q.to, q.amount, q.id);
      this.db.prepare("UPDATE bitcoin_events SET reference=?,status='pending' WHERE id=?").run(tx, q.id);
    }
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (this.cfg.chain) await this.reconcile(this.cfg.chain);
      await this.reports?.daily(
        this.sol,
        this.cfg.chain ?? (this.cfg.observation ? { balance: this.cfg.observation } : undefined),
      );
    } catch (e) {
      this.healthy = false;
      throw e;
    } finally {
      this.busy = false;
    }
  }
}
export function configuredBitcoin(ledger: CustodyLedger, sol: Settlement, env: NodeJS.ProcessEnv) {
  if (env.CUSTODY_BITCOIN_V1 !== "1") return;
  const op = env.CUSTODY_ENABLED === "1" && env.BITCOIN_PAYMENTS === "1";
  const btc = op ? loadLnd(env, "BTC") : undefined,
    ln = op ? loadLnd(env, "LN") : undefined;
  const confirmations = Number(env.BTC_CONFIRMATIONS ?? 6);
  if (
    !Number.isSafeInteger(confirmations) ||
    confirmations < 1 ||
    (ln && (!btc || ln.identity === btc.identity))
  )
    throw Error("Separate LND nodes and positive confirmation depth required");
  const units = (k: string) => {
    const s = env[k] ?? "0";
    if (!/^\d{1,16}$/.test(s)) throw Error("Invalid " + k);
    return BigInt(s);
  };
  const mint = env.HOLDER_TOKEN_MINT,
    minimum = units("HOLDER_MINIMUM_RAW");
  const seed = env.RESERVE_SIGNING_FILE ? readFileSync(env.RESERVE_SIGNING_FILE) : undefined;
  return new BitcoinService(
    ledger,
    sol,
    {
      observation: env.BTC_OBSERVER
        ? async () => {
            const { at, btc: b } = JSON.parse(readFileSync(env.BTC_OBSERVER!, "utf8"));
            if (
              !Number.isSafeInteger(at) ||
              at > ledger.now() ||
              ledger.now() - at > 90 ||
              b?.synced !== true ||
              !Number.isSafeInteger(b.height) ||
              b.height <= 0 ||
              !/^(02|03)[a-f0-9]{64}$/.test(b.identity) ||
              !/^\d+$/.test(b.balance)
            )
              throw Error("LND observation unavailable");
            return { identity: b.identity, balance: BigInt(b.balance), height: b.height };
          }
        : undefined,
      chain: btc ? lndChain(btc, confirmations) : undefined,
      ln: ln ? lndLightning(ln) : undefined,
      confirmations,
      market: marketSource(),
      paymentLimit: units("BTC_MAX_SATS"),
      chainFee: units("BTC_WITHDRAW_FEE_SATS"),
      lightningFee: units("LN_FEE_SATS"),
      btcBudget: units("CONVERT_BTC_SATS"),
      usdcBudget: units("CONVERT_USDC_MICRO"),
      get token() {
        if (env.HOLDER_CONFIG_FILE) return tierFromFile(env.HOLDER_CONFIG_FILE);
        return mint && minimum > 0n ? { mint: address(mint), minimum } : undefined;
      },
    },
    seed,
  );
}
