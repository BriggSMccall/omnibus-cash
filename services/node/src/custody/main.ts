import { Quantum } from "./quantum.ts";
import { identity } from "../../../../packages/sdk/src/quantum.ts";
import { publicTier } from "./holder.ts";
import { configuredBitcoin, type BitcoinService } from "./bitcoin.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { createKeyPairSignerFromPrivateKeyBytes, createKeyPairSignerFromBytes } from "@solana/kit";
import { associatedTokenAddress, TOKEN_PROGRAM, USDC_MAINNET } from "../../../../packages/sdk/src/program.ts";
import { CUSTODY_VERSION } from "../../../../packages/sdk/src/custodial.ts";
import type { CustodyStatus, CustodyAction } from "../../../../packages/sdk/src/custodial.ts";
import { createRouter, HttpError, Reply } from "../http.ts";
import type { Handler } from "../http.ts";
import { EmailAccess } from "../email.ts";
import { RateLimit } from "../limit.ts";
import { RpcProxy } from "../rpcproxy.ts";
import { CustodyLedger } from "./ledger.ts";
import { CustodyRpc, CustodySettlement, verifyDeposit } from "./chain.ts";
import { importRecovery } from "./recovery.ts";
import { Buvei } from "../buvei.ts";
import { CustodyBills } from "./bills.ts";
import { VibedOnline, VIBED } from "./vibed.ts";
import { CustodyCards } from "./cards.ts";

export const LEGACY_PROGRAM = "G9AiGmg7q4P59qucz3LkkqC92JXesD97C1KN6YLqdhNW";
export function custodyRoutes(
  ledger: CustodyLedger,
  settlement: CustodySettlement,
  enabled: boolean,
  cards?: CustodyCards,
  bills?: CustodyBills,
  bitcoin?: BitcoinService,
  quantum?: Quantum,
) {
  let health: { at: number; ready: boolean; reason: string | null } = {
    at: 0,
    ready: false,
    reason: "Connecting to Solana.",
  };
  let checking: Promise<void> | null = null;
  const update = async () => {
    if (Date.now() - health.at < 5000) return;
    if (!checking)
      checking = (async () => {
        try {
          const state = await settlement.state();
          const reason = !enabled
            ? "Payments are not enabled by the operator."
            : state.reserve < state.liabilities
              ? "Reserve reconciliation is required. Payments are paused."
              : state.payerLamports < 10_000_000n
                ? "The service needs SOL for withdrawal fees. Payments are paused."
                : null;
          health = { at: Date.now(), ready: reason === null, reason };
        } catch {
          health = {
            at: Date.now(),
            ready: false,
            reason: "Solana connection unavailable. Payments are paused.",
          };
        }
      })().finally(() => {
        checking = null;
      });
    await checking;
  };
  const ready = () => {
    if (!health.ready || Date.now() - health.at > 15000)
      throw new HttpError(503, health.reason ?? "Payments temporarily unavailable.");
  };
  const limit = new RateLimit(60, 60000, "Too many requests. Try again in a minute.");
  const unavailableCards = {
    available: false,
    reason: "Card payments are being adapted for server accounts. Existing card records are preserved.",
    currency: "USD",
    openingMin: 1000,
    openingMax: 50000,
    topups: false,
  };
  let offerCache: {
    at: number;
    value: typeof unavailableCards | Awaited<ReturnType<CustodyCards["offer"]>>;
  } | null = null;
  let offerFlight: Promise<typeof unavailableCards | Awaited<ReturnType<CustodyCards["offer"]>>> | null = null;
  const cardOffer = async () => {
    if (!cards) return unavailableCards;
    if (offerCache && Date.now() - offerCache.at < 30000) return offerCache.value;
    if (!offerFlight)
      offerFlight = cards
        .offer()
        .then((value) => {
          offerCache = { at: Date.now(), value };
          return value;
        })
        .finally(() => {
          offerFlight = null;
        });
    return offerFlight;
  };
  const cardService = () => {
    if (!cards) throw new HttpError(503, "Cards are not enabled on this server.");
    return cards;
  };
  const status = async (): Promise<CustodyStatus> => {
    await update();
    return {
      quantumVersion: quantum ? 2 : undefined,
      bitcoinVersion: bitcoin ? 1 : undefined,
      billsVersion: bills ? 1 : undefined,
      billsEnabled: bills?.enabled ?? false,
      historyVersion: 1,
      mode: "custodial",
      version: CUSTODY_VERSION,
      cluster: "mainnet-beta",
      mint: USDC_MAINNET,
      treasury: settlement.treasury.address,
      treasuryToken: settlement.treasuryToken,
      paymentsAvailable: health.ready,
      reason: health.reason,
      fee: "0",
      legacyProgram: LEGACY_PROGRAM,
      cardsAvailable: health.ready && (await cardOffer()).available,
    };
  };
  const signed =
    (action: CustodyAction, fn: (r: ReturnType<CustodyLedger["authenticate"]>) => unknown): Handler =>
    async ({ body, ip }) => {
      limit.take(ip);
      const r = ledger.authenticate(body, action);
      return fn(r);
    };
  const routes: Record<string, Handler> = {
    "GET /status": status,
    "GET /health": async () => {
      await update();
      return new Reply(health.ready ? 200 : 503, {
        ok: health.ready,
        mode: "custodial",
        paymentsAvailable: health.ready,
        reason: health.reason,
      });
    },
    "POST /account": signed("account", (r) => ({
      ...ledger.account(r),
      quantum: quantum?.status(r.key),
      ...(bitcoin ? { bitcoin: bitcoin.state(r.key) } : {}),
    })),
    "POST /history": signed("history", (r) => ledger.history(r)),
    "POST /register": signed("register", (r) => ledger.register(r)),
    "POST /deposit": signed("deposit", async (r) => {
      await update();
      return ledger.deposit(r, ready);
    }),
    "POST /confirm-deposit": signed("confirm-deposit", async (r) => {
      if (
        typeof r.fields.id !== "string" ||
        typeof r.fields.signature !== "string" ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(r.fields.signature)
      )
        throw new HttpError(400, "Enter the deposit's transaction signature.");
      const d = ledger.depositOf(r.fields.id, r.key);
      if (d.status !== "credited")
        verifyDeposit(
          await settlement.rpc.transaction(r.fields.signature),
          d,
          r.fields.signature,
          settlement.treasury.address,
          settlement.treasuryToken,
        );
      const result = ledger.credit(r, d.id, r.fields.signature);
      health.at = 0;
      return result;
    }),
    "POST /transfer": signed("transfer", (r) => ledger.transfer(r)),
    "POST /withdraw": signed("withdraw", async (r) => {
      await update();
      return ledger.withdraw(r, ready, [
        settlement.treasury.address,
        settlement.treasuryToken,
        settlement.payer.address,
        LEGACY_PROGRAM,
        USDC_MAINNET,
      ]);
    }),
    "GET /cards/offer": async () => {
      await update();
      const offer = await cardOffer();
      return health.ready ? offer : { ...offer, pilotOnly: false, available: false, reason: health.reason };
    },
    "POST /card-quote": signed("card-quote", (r) => cardService().quote(r)),
    "POST /card-buy": signed("card-buy", async (r) => {
      await update();
      const result = cardService().buy(r, ready);
      offerCache = null;
      return result;
    }),
    "POST /card-orders": signed("card-orders", (r) => {
      if (cards) return cards.list(r);
      ledger.account(r);
      return { orders: [] };
    }),
    "POST /card-cancel": signed("card-cancel", (r) => {
      const result = cardService().cancel(r);
      offerCache = null;
      return result;
    }),
    "POST /card-details": signed("card-details", (r) => {
      quantum?.authorize(r);
      return cardService().details(r);
    }),
    "POST /card-codes": signed("card-codes", (r) => {
      quantum?.authorize(r);
      return cardService().codes(r);
    }),
    "POST /card-history": signed("card-history", (r) => cardService().history(r)),
    "POST /card-lock": signed("card-lock", (r) => cardService().lock(r)),
    "GET /series": () =>
      bills ? bills.series() : { enabled: false, series: [], reason: "Bills are not enabled on this service." },
    "POST /bill-positions": signed("bill-positions", (r) => {
      if (!bills) throw new HttpError(503, "Bills are not enabled on this service.");
      return bills.positions(r);
    }),
    "POST /bill-buy": signed("bill-buy", async (r) => {
      if (!bills) throw new HttpError(503, "Bills are not enabled on this service.");
      await update();
      return bills.buy(r, ready);
    }),
    "POST /bill-redeem": signed("bill-redeem", (r) => {
      if (!bills) throw new HttpError(503, "Bills are not enabled on this service.");
      return bills.redeem(r);
    }),
  };
  if (quantum) {
    routes["GET /quantum-issuer"] = () => ({ version: 2, pin: identity(quantum.issuer), keys: quantum.issuer });
    for (const action of ["quantum-bind", "quantum-replace", "quantum-freeze"] as const) {
      routes["POST /" + action] = signed(action, (r) => quantum.manage(r));
    }
    routes["POST /quantum-receipt"] = signed("quantum-receipt", (r) => quantum.receipt(r));
  }
  if (bitcoin) {
    if (cards) cards.holder = (key) => bitcoin.holder(key);
    routes["GET /holder-config"] = () => ({ version: 1, tier: publicTier(bitcoin.cfg.token) });
    routes["GET /bitcoin-market"] = () => bitcoin.cfg.market();
    routes["GET /reserves"] = () => ({ latest: bitcoin.reports?.latest() ?? null });
    routes["POST /reserve-proof"] = signed("reserve-proof", (r) => {
      if (!bitcoin.reports) throw new HttpError(503, "No reserve report published.");
      return bitcoin.reports.proof(r);
    });
    routes["POST /holder-challenge"] = signed("holder-challenge", (r) => bitcoin.challenge(r));
    routes["POST /holder-link"] = signed("holder-link", async (r) => ({
      ...bitcoin.link(r),
      holder: await bitcoin.holder(r.key),
    }));
    routes["POST /bitcoin-receive"] = signed("bitcoin-receive", async (r) => {
      await update();
      ready();
      return bitcoin.receive(r);
    });
    routes["POST /bitcoin-quote"] = signed("bitcoin-quote", async (r) => {
      await update();
      ready();
      return bitcoin.quote(r);
    });
    routes["POST /bitcoin-commit"] = signed("bitcoin-commit", async (r) => {
      await update();
      return bitcoin.commit(r, ready);
    });
  }
  return {
    routes,
    status,
    tickCards: async () => {
      if (cards) {
        await update();
        await cards.tick(ready);
        offerCache = null;
      }
    },
  };
}

export async function startCustody(env: NodeJS.ProcessEnv = process.env) {
  if (!env.RPC_URL || !env.NODE_KEY) throw Error("RPC_URL and NODE_KEY are required");
  const path = env.CUSTODY_DB_PATH;
  const keyPath = env.CUSTODY_TREASURY_FILE;
  if (!path || !keyPath) throw Error("CUSTODY_DB_PATH and CUSTODY_TREASURY_FILE are required");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(keyPath)) {
    if (existsSync(path))
      throw Error("Custody database exists without its treasury key; restore the key backup");
    writeFileSync(keyPath, JSON.stringify([...randomBytes(32)]), { mode: 0o600, flag: "wx" });
  }
  const treasury = await createKeyPairSignerFromPrivateKeyBytes(
    Uint8Array.from(JSON.parse(readFileSync(keyPath, "utf8"))),
  );
  const raw = env.NODE_KEY.trim().startsWith("[") ? env.NODE_KEY : readFileSync(env.NODE_KEY, "utf8");
  const payer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(raw)));
  const rpc = new CustodyRpc(env.RPC_URL);
  if ((await rpc.call<string>("getGenesisHash")) !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")
    throw Error("Custody service requires Solana mainnet");
  const ledger = new CustodyLedger(path);
  chmodSync(path, 0o600);
  ledger.bindTreasury(treasury.address);
  const settlement = new CustodySettlement(
    ledger,
    rpc,
    treasury,
    payer,
    await associatedTokenAddress(treasury.address, USDC_MAINNET, TOKEN_PROGRAM),
  );
  const integer = (name: string, fallback: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid card configuration");
    return value;
  };
  const cardCurrency = env.CARD_CURRENCY ?? "USD";
  if (cardCurrency !== "USD" && cardCurrency !== "GBP") throw Error("Invalid card currency");
  const online = env.CARD_PROVIDER === VIBED;
  if (online && cardCurrency !== "USD") throw Error("Online requires USD");
  const vibed = env.VIBED_API_KEY ? new VibedOnline(ledger, env.VIBED_API_KEY, "live") : undefined;
  if (online && !vibed) throw Error("Missing Online issuer credentials");
  if (online && !env.VIBED_FIRST_BUYER) throw Error("Missing Online pilot account");
  const cards =
    env.CUSTODY_CARDS_ENABLED === "1"
      ? new CustodyCards(ledger, new Buvei(env.BUVEI_TOKEN, fetch, env.BUVEI_BASE || undefined), {
          vibed,
          firstBuyer: env.VIBED_FIRST_BUYER,
          provider: env.CARD_PROVIDER || "v_7a3483",
          currency: cardCurrency,
          openingMin: integer("CARD_OPENING_MIN", 1000),
          openingMax: integer("CARD_OPENING_MAX", 50000),
          maxCardFee: integer("CARD_MAX_FEE", 1000),
          serviceFeeBps: integer("CUSTODY_CARD_FEE_BPS", 8),
        })
      : undefined;
  const bills = new CustodyBills(ledger, env.CUSTODY_BILLS_ENABLED === "1");
  const bitcoin = configuredBitcoin(ledger, settlement, env);
  let quantum: Quantum | undefined;
  if (env.QUANTUM_SIGNING_FILE) {
    if (!bitcoin?.reports) throw Error("Missing report signer");
    const seed = Buffer.concat([bitcoin.reports.seed, readFileSync(env.QUANTUM_SIGNING_FILE)]);
    quantum = new Quantum(ledger, seed);
    bitcoin.reports.enableQuantum(seed);
  } else if (
    ledger.db.prepare("SELECT 1 FROM sqlite_master WHERE name='quantum_devices'").get() &&
    ledger.db.prepare("SELECT 1 FROM quantum_devices LIMIT 1").get()
  ) {
    throw Error("Cannot start without registered device verification");
  }
  const { routes, tickCards } = custodyRoutes(
    ledger,
    settlement,
    env.CUSTODY_ENABLED === "1",
    cards,
    bills,
    bitcoin,
    quantum,
  );
  const pollBitcoin = () =>
    void bitcoin?.tick().catch(() => console.error("Bitcoin or reserve reconciliation pending."));
  pollBitcoin();
  const bitcoinInterval = bitcoin ? setInterval(pollBitcoin, 15000) : undefined;
  // Retain the original email HMAC secret. Existing recovery envelopes are imported by setup, never re-keyed.
  const email = new EmailAccess(
    ledger.db,
    env.RESEND_API_KEY && env.EMAIL_FROM && env.EMAIL_AUTH_SECRET
      ? { apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, secret: env.EMAIL_AUTH_SECRET }
      : undefined,
  );
  importRecovery(ledger, env.CUSTODY_LEGACY_DB_PATH);
  const proxy = new RpcProxy(env.RPC_URL),
    reads = new RateLimit(180, 60000, "Too many Solana reads.");
  const all = {
    ...routes,
    ...email.routes(),
    "POST /rpc": (({ body, ip }) => {
      reads.take(ip);
      return proxy.forward(body);
    }) as Handler,
  };
  const prefix = env.PREFIX ?? "/sol";
  const router = createRouter(
    Object.fromEntries(
      Object.entries(all).map(([route, handler]) => {
        const [method, path] = route.split(" ");
        return [`${method} ${prefix}${path}`, handler];
      }),
    ),
    (env.CORS_ORIGINS ?? "https://omnibus.cash").split(","),
    env.TRUST_PROXY === "1",
  );
  router.listen(Number(env.PORT ?? 8789), env.HOST ?? "127.0.0.1");
  const interval = setInterval(() => {
    void settlement
      .tick()
      .catch(() => console.error("Custody settlement is waiting for Solana; requests remain saved."));
  }, 5000);
  const cardInterval = setInterval(() => {
    void tickCards().catch(() =>
      console.error("Card processing is waiting for provider reconciliation; saved orders remain reserved."),
    );
  }, 10000);
  const billInterval = setInterval(() => {
    try {
      bills.releaseClosed();
    } catch {
      console.error("Bill reserves need reconciliation; funds remain protected.");
    }
  }, 10000);
  console.log(
    JSON.stringify({
      service: "omnibus-custody",
      version: CUSTODY_VERSION,
      treasury: treasury.address,
      feePayer: payer.address,
      mint: USDC_MAINNET,
    }),
  );
  const stop = () => {
    clearInterval(bitcoinInterval);
    clearInterval(interval);
    clearInterval(cardInterval);
    clearInterval(billInterval);
    router.close(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
if (import.meta.main)
  void startCustody().catch(() => {
    console.error("Custody startup failed. Check configuration, mainnet RPC and protected treasury backup.");
    process.exitCode = 1;
  });
