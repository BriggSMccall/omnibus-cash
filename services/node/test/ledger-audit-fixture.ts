import { inspectBillLedger } from "../../../tools/bills-audit.mjs";
import { DatabaseSync } from "node:sqlite";
import { base58 } from "@scure/base";

export type Problems = Record<string, string>;
// Synthetic addresses used only by the local ledger tests.
const fixtureAddress = (value: number) => base58.encode(new Uint8Array(32).fill(value));
export const EXPECTED = { treasury: fixtureAddress(7), token: fixtureAddress(8), payer: fixtureAddress(9) };
export interface LedgerSnapshot {
  treasury: string;
  liabilities: bigint;
  accounts: number;
  problems: Problems;
}
export function inspectLedger(path: string, nowSeconds: number, pendingSeconds = 300): LedgerSnapshot {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN");
    const problems: Problems = {};
    if (
      db
        .prepare("PRAGMA quick_check")
        .all()
        .some((r) => Object.values(r)[0] !== "ok")
    )
      problems.database_integrity = "Проверка целостности SQLite обнаружила ошибку.";
    const accounts = db.prepare("SELECT key,available,reserved FROM custody_accounts").all() as {
      key: string;
      available: string;
      reserved: string;
    }[];
    const entries = db.prepare("SELECT id,owner,kind,amount FROM custody_entries").all() as {
      id: string;
      owner: string;
      kind: string;
      amount: string;
    }[];
    const swaps = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bitcoin_swaps'").get()
      ? (db.prepare("SELECT * FROM bitcoin_swaps").all() as {
          owner: string;
          id: string;
          usdc: string;
          btc: string;
        }[])
      : [];
    const netConverted = swaps.reduce((n, r) => n + BigInt(r.usdc), 0n);
    const swapsOK =
      swaps.length === entries.filter((e) => e.kind === "convert").length &&
      swaps.every(
        (row) =>
          BigInt(row.btc) * BigInt(row.usdc) < 0n &&
          entries.some(
            (e) => e.kind === "convert" && e.amount === row.usdc && e.owner === row.owner && e.id === row.id,
          ),
      );
    const deposits = db.prepare("SELECT amount,status FROM custody_deposits").all() as {
      amount: string;
      status: string;
    }[];
    const withdrawals = db.prepare("SELECT owner,amount,status,at FROM custody_withdrawals").all() as {
      owner: string;
      amount: string;
      status: string;
      at: number;
    }[];
    const cards = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='custody_card_orders'")
      .get()
      ? (db.prepare("SELECT id,owner,cost,fee,status,card_id,at FROM custody_card_orders").all() as {
          id: string;
          owner: string;
          cost: number;
          fee: string;
          status: string;
          card_id: string | null;
          at: number;
        }[])
      : [];
    const hasRevenue = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='custody_revenue_events'")
      .get();
    const revenue = hasRevenue
      ? (db.prepare("SELECT id,amount,source FROM custody_revenue_events").all() as {
          id: string;
          amount: string;
          source: string;
        }[])
      : [];
    const tracks = hasRevenue
      ? (db.prepare("SELECT name,balance FROM custody_revenue_tracks").all() as {
          name: string;
          balance: string;
        }[])
      : [];
    const bills = inspectBillLedger(db);
    if (!bills.ok)
      problems.ledger_reconciliation = "Bill reserves do not match positions and funding receipts.";
    const treasury = String(
      db.prepare("SELECT value FROM custody_meta WHERE key='treasury'").get()?.value ?? "",
    );
    db.exec("COMMIT"); // Never hold a read transaction while making network calls.
    const journal = new Map<string, bigint>(),
      reserved = new Map<string, bigint>(),
      transfers = new Map<string, { sum: bigint; count: number }>();
    for (const e of entries) {
      journal.set(e.owner, (journal.get(e.owner) ?? 0n) + BigInt(e.amount));
      if (e.kind === "sent" || e.kind === "received") {
        const t = transfers.get(e.id) ?? { sum: 0n, count: 0 };
        t.sum += BigInt(e.amount);
        t.count++;
        transfers.set(e.id, t);
      }
    }
    let outgoing = 0n,
      stuck = 0,
      review = 0;
    for (const w of withdrawals) {
      if (w.status === "completed") outgoing += BigInt(w.amount);
      if (w.status === "queued" || w.status === "review") {
        reserved.set(w.owner, (reserved.get(w.owner) ?? 0n) + BigInt(w.amount));
        if (nowSeconds - w.at > pendingSeconds) stuck++;
        if (w.status === "review") review++;
      }
    }
    let cardSpent = 0n,
      cardStuck = 0,
      cardReview = 0;
    for (const c of cards) {
      if (
        !Number.isSafeInteger(c.cost) ||
        c.cost < 0 ||
        !["queued", "issuing", "review", "active", "refunded"].includes(c.status)
      ) {
        problems.ledger_reconciliation = "Некорректная запись карточного заказа.";
        continue;
      }
      const n = BigInt(c.cost) * 10000n;
      if (c.status === "active") {
        cardSpent += n;
        if (
          !c.card_id ||
          !entries.some((e) => e.id === c.id && e.owner === c.owner && e.kind === "card_completed")
        )
          problems.ledger_reconciliation = "Нет подтверждения выпущенной карты.";
      }
      if (["queued", "issuing", "review"].includes(c.status)) {
        reserved.set(c.owner, (reserved.get(c.owner) ?? 0n) + n + BigInt(c.fee));
        if (nowSeconds - c.at > pendingSeconds) cardStuck++;
        if (c.status === "review") cardReview++;
      }
    }
    if (cardStuck) problems.cards_stuck = "Карточных заказов в ожидании: " + cardStuck + ".";
    if (cardReview) problems.cards_review = "Карточных заказов на сверке с провайдером: " + cardReview + ".";
    let liabilities = 0n;
    const keys = new Set(accounts.map((a) => a.key));
    for (const a of accounts) {
      const available = BigInt(a.available),
        held = BigInt(a.reserved);
      liabilities += available + held;
      if (
        available < 0n ||
        held < 0n ||
        available !== (journal.get(a.key) ?? 0n) ||
        held !== (reserved.get(a.key) ?? 0n)
      )
        problems.ledger_reconciliation = "Баланс или резерв счёта не совпадает с журналом операций.";
    }
    const earned = revenue.reduce((sum, r) => sum + BigInt(r.amount), 0n),
      allocated = tracks.reduce((sum, t) => sum + BigInt(t.balance), 0n);
    if (
      earned !== allocated + bills.netFunding ||
      tracks.some((t) => BigInt(t.balance) < 0n) ||
      revenue.some(
        (r) =>
          r.source !== "card" ||
          !cards.some((c) => c.id === r.id && c.status === "active" && c.fee === r.amount),
      ) ||
      cards.some((c) => c.status === "active" && !revenue.some((r) => r.id === c.id && r.amount === c.fee))
    )
      problems.ledger_reconciliation =
        "Выручка не совпадает с подтверждёнными комиссиями и резервами распределения.";
    liabilities += allocated + bills.reserve;
    const incoming = deposits
      .filter((d) => d.status === "credited")
      .reduce((sum, d) => sum + BigInt(d.amount), 0n);
    if (
      !swapsOK ||
      liabilities !== incoming - outgoing - cardSpent + netConverted ||
      [...journal.keys(), ...reserved.keys()].some((k) => !keys.has(k))
    )
      problems.ledger_reconciliation = "Обязательства не совпадают с подтверждёнными депозитами и выводами.";
    if ([...transfers.values()].some((t) => t.count !== 2 || t.sum !== 0n))
      problems.ledger_reconciliation = "Нарушена сверка внутреннего перевода.";
    if (stuck) problems.withdrawals_stuck = `Выводов в ожидании дольше ${pendingSeconds / 60} минут: ${stuck}.`;
    if (review) problems.withdrawals_review = `Выводов, требующих ручной проверки: ${review}.`;
    if (treasury !== EXPECTED.treasury)
      problems.treasury_identity = "Казна в базе отличается от настроенной казны мониторинга.";
    return { treasury, liabilities, accounts: accounts.length, problems };
  } finally {
    db.close();
  }
}
