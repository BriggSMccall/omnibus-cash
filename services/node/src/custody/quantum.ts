import {
  approval,
  domain,
  identity,
  keyPair,
  pairShape,
  protectedActions,
  signBoth,
  signatures,
} from "../../../../packages/sdk/src/quantum.ts";
import type { DeviceStatus, Pair, ReceiptBody, SignedReceipt } from "../../../../packages/sdk/src/quantum.ts";
import type { CustodyRequest } from "../../../../packages/sdk/src/custodial.ts";
import type { CustodyLedger } from "./ledger.ts";
import { HttpError } from "../http.ts";

function check(
  ok: unknown,
  message = "Quantum Proof requires both valid device signatures. Open Settings on your trusted device.",
): asserts ok {
  if (!ok) throw new HttpError(409, message);
}
type RecordKeys = { device: Pair; recovery: Pair; since: number; frozen: boolean };
export class Quantum {
  readonly ledger: CustodyLedger;
  readonly issuer: Pair;
  readonly seed: Uint8Array;
  constructor(ledger: CustodyLedger, seed: Uint8Array) {
    this.ledger = ledger;
    this.seed = seed;
    this.issuer = keyPair(seed);
    ledger.db.exec(
      "CREATE TABLE IF NOT EXISTS quantum_devices(owner TEXT PRIMARY KEY REFERENCES custody_accounts(key), record TEXT NOT NULL)",
    );
    ledger.authorize = (r) => this.authorize(r);
  }
  private row(owner: string): RecordKeys | null {
    const row = this.ledger.db.prepare("SELECT record FROM quantum_devices WHERE owner=?").get(owner);
    return row ? JSON.parse(String(row.record)) : null;
  }
  status(owner: string): DeviceStatus | null {
    const row = this.row(owner);
    return row
      ? { device: identity(row.device), recovery: identity(row.recovery), frozen: row.frozen, since: row.since }
      : null;
  }
  // Called inside the ledger transaction after the idempotency lookup, before changing a balance.
  authorize(r: CustodyRequest) {
    if (!protectedActions.has(r.action)) return;
    const row = this.row(r.key);
    if (!row) {
      check(!("proof" in r.fields || "device" in r.fields), "No device enrolled. Refresh Settings.");
      return;
    }
    if (r.action === "card-lock" && r.fields.locked === true) return;
    check(!row.frozen, "Outgoing payments are frozen. Replace your device in Settings.");
    check(
      r.at <= this.ledger.now() + 15 &&
        r.fields.device === identity(row.device) &&
        pairShape(r.fields.proof) &&
        signatures(approval(r), r.fields.proof, row.device).valid,
    );
  }
  manage(r: CustodyRequest) {
    return this.ledger.request(r, () => {
      const old = this.row(r.key);
      const { next, recovery, proof, backupProof, replacement, previous } = r.fields;
      check(r.at <= this.ledger.now() + 15, "Check this device’s clock.");
      check((old ? identity(old.device) : null) === previous, "Device changed. Refresh Settings.");
      let saved: RecordKeys;
      if (r.action === "quantum-freeze") {
        check(old, "No active device.");
        saved = { ...old, frozen: true };
      } else {
        const bytes = approval(r);
        check(
          pairShape(next) &&
            pairShape(recovery) &&
            next.ed25519 !== recovery.ed25519 &&
            next.mlDsa65 !== recovery.mlDsa65,
        );
        check(
          pairShape(backupProof) && signatures(bytes, backupProof, recovery).valid,
          "Invalid new recovery key.",
        );
        check(pairShape(proof));
        if (old) {
          check(
            r.action === "quantum-replace" &&
              r.fields.device === identity(old.recovery) &&
              signatures(bytes, proof, old.recovery).valid,
            "Use your current Quantum Proof recovery file.",
          );
          check(identity(next) !== identity(old.device) && identity(recovery) !== identity(old.recovery));
          check(pairShape(replacement) && signatures(bytes, replacement, next).valid);
        } else {
          check(
            r.action === "quantum-bind" &&
              r.fields.device === identity(next) &&
              signatures(bytes, proof, next).valid,
          );
        }
        saved = { device: next, recovery, since: this.ledger.now(), frozen: false };
      }
      this.ledger.db
        .prepare(
          "INSERT INTO quantum_devices VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET record=excluded.record",
        )
        .run(r.key, JSON.stringify(saved));
      return this.status(r.key);
    });
  }
  receipt(r: CustodyRequest): SignedReceipt {
    const { db } = this.ledger;
    const { id } = r.fields;
    check(typeof id === "string" && id.length <= 80, "Invalid payment reference.");
    this.ledger.account(r);
    // Never sign client-provided amounts, recipients, or claimed execution states.
    const e = db
      .prepare(
        "SELECT kind,amount,counterparty,at FROM custody_entries WHERE owner=? AND id=? AND kind IN ('deposit','sent','received','withdrawal_completed')",
      )
      .get(r.key, id);
    check(e, "Only your completed payments have a signed receipt.");
    const common = {
      id,
      asset: "USDC" as const,
      at: Number(e.at),
      issuedAt: this.ledger.now(),
      status: "completed" as const,
    };
    let body: ReceiptBody;
    if (e.kind === "sent" || e.kind === "received") {
      const sent = db
        .prepare("SELECT amount,counterparty FROM custody_entries WHERE id=? AND kind='sent'")
        .get(id);
      check(sent && BigInt(String(sent.amount)) < 0n, "Incomplete internal transfer.");
      body = {
        ...common,
        kind: "transfer",
        network: "Omnibus",
        transaction: null,
        amount: String(-BigInt(String(sent.amount))),
        recipient: String(sent.counterparty),
      };
    } else {
      const deposit = e.kind === "deposit";
      const payment = deposit
        ? db
            .prepare(
              "SELECT amount,owner recipient,signature FROM custody_deposits WHERE owner=? AND id=? AND status='credited'",
            )
            .get(r.key, id)
        : db
            .prepare(
              "SELECT amount,recipient,signature FROM custody_withdrawals WHERE owner=? AND id=? AND status='completed'",
            )
            .get(r.key, id);
      check(payment?.signature, "No settled transaction is recorded.");
      body = {
        ...common,
        kind: deposit ? "deposit" : "withdrawal",
        network: "Solana",
        transaction: String(payment.signature),
        amount: String(payment.amount),
        recipient: String(payment.recipient),
      };
    }
    return { version: 2, issuer: this.issuer, body, proof: signBoth(domain("receipt", body), this.seed) };
  }
}
