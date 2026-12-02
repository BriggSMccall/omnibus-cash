// Preview terms by default. Applying them requires a reconciled ledger and explicit configuration.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getAddressDecoder } from "@solana/kit";
import { CustodyLedger } from "../services/node/src/custody/ledger.ts";
import { CustodyBills, validateBillTerms } from "../services/node/src/custody/bills.ts";
import type { BillTerms } from "../services/node/src/custody/bills.ts";
import { inspectBillLedger } from "./bills-audit.mjs";

export async function manageBills(file: string, apply = false, env: NodeJS.ProcessEnv = process.env) {
  const terms = JSON.parse(readFileSync(file, "utf8")) as BillTerms;
  const { budget } = validateBillTerms(terms);
  const path = env.CUSTODY_DB_PATH;
  if (!path) throw Error("CUSTODY_DB_PATH is required");
  const db = new DatabaseSync(path, { readOnly: true });
  let report;
  try {
    const earned = String(
      db.prepare("SELECT balance FROM custody_revenue_tracks WHERE name='treasury'").get()?.balance ?? "0",
    );
    const existing = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='custody_bill_series'")
      .get()
      ? db.prepare("SELECT id FROM custody_bill_series WHERE id=?").get(terms.id)
      : null;
    report = {
      readOnly: !apply,
      terms,
      maturesAt: terms.closesAt + terms.termWeeks * 604800,
      rewardBudget: String(budget),
      treasuryRevenueAvailable: earned,
      fundingTrack: "treasury",
      canFund: BigInt(earned) >= budget,
      existing: !!existing,
    };
  } finally {
    db.close();
  }
  if (!apply) return report;
  if (path.startsWith("/var/lib/") && process.getuid?.() !== 0)
    throw Error("Applying production Bill terms requires root access.");
  // Require the upgraded service/monitor before adding obligations an old binary cannot count.
  if (env.CUSTODY_BILLS_ACCOUNTING_READY !== "1")
    throw Error(
      "Install and verify the Bills-aware node, monitor and audit first; set CUSTODY_BILLS_ACCOUNTING_READY=1 only after that check.",
    );
  const api = env.CUSTODY_BILLS_LOCAL_API ?? "http://127.0.0.1:8789/sol";
  const statusResponse = await fetch(api + "/status", { signal: AbortSignal.timeout(15000) });
  const status = await statusResponse.json();
  if (
    !statusResponse.ok ||
    !status ||
    typeof status !== "object" ||
    !("billsVersion" in status) ||
    !("mode" in status) ||
    !("mint" in status) ||
    !("treasuryToken" in status) ||
    typeof status.treasuryToken !== "string" ||
    !("treasury" in status) ||
    typeof status.treasury !== "string" ||
    status.billsVersion !== 1 ||
    status.mode !== "custodial" ||
    status.mint !== "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
  )
    throw Error("A Bills-aware native-USDC custody service is required.");
  const res = await fetch(api + "/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [status.treasuryToken, { encoding: "base64", commitment: "finalized" }],
    }),
    signal: AbortSignal.timeout(15000),
  });
  const body = (await res.json()) as {
    result?: { value?: { data?: [string, string]; owner?: string } };
  } | null;
  const raw = body?.result?.value;
  const b = raw ? Buffer.from(raw.data?.[0] ?? "", "base64") : null;
  if (
    !res.ok ||
    !raw ||
    !b ||
    b.length !== 165 ||
    raw.owner !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" ||
    b[108] !== 1 ||
    getAddressDecoder().decode(b.subarray(0, 32)) !== status.mint ||
    getAddressDecoder().decode(b.subarray(32, 64)) !== status.treasury
  )
    throw Error("Invalid treasury reserve account.");
  const reserve = b.readBigUInt64LE(64),
    ledger = new CustodyLedger(path);
  try {
    if (
      ledger.db.prepare("SELECT value FROM custody_meta WHERE key='treasury'").get()?.value !== status.treasury
    )
      throw Error("Treasury identity mismatch.");
    const bills = new CustodyBills(ledger, false);
    const series = bills.fund(terms, () => {
      if (!inspectBillLedger(ledger.db).ok || reserve < ledger.liabilities())
        throw Error("Ledger/treasury reconciliation required before funding.");
    });
    return { ...report, applied: true, series };
  } finally {
    ledger.db.close();
  }
}
