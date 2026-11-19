// Explicitly custodial accounts. This authentication domain is separate from pool/card signatures.
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { canonicalJson } from "./canonical.ts";
import type { Keys } from "./keys.ts";

export const CUSTODY_VERSION = "omnibus-custody-v1";
export type CustodyAction =
  | "quantum-bind"
  | "quantum-freeze"
  | "quantum-replace"
  | "quantum-receipt"
  | "bitcoin-quote"
  | "bitcoin-commit"
  | "bitcoin-receive"
  | "holder-challenge"
  | "holder-link"
  | "reserve-proof"
  | "bill-positions"
  | "bill-buy"
  | "bill-redeem"
  | "account"
  | "history"
  | "register"
  | "deposit"
  | "confirm-deposit"
  | "transfer"
  | "withdraw"
  | "card-quote"
  | "card-buy"
  | "card-orders"
  | "card-cancel"
  | "card-details"
  | "card-codes"
  | "card-history"
  | "card-lock";
export interface CustodyRequest {
  key: string;
  action: CustodyAction;
  at: number;
  nonce: string;
  fields: Record<string, unknown>;
  sig: string;
}
export const custodyMessage = (r: Omit<CustodyRequest, "sig">) =>
  utf8ToBytes(`${CUSTODY_VERSION}\n${canonicalJson(r)}`);
export function custodyRequest(
  keys: Pick<Keys, "controller" | "controllerSeed">,
  action: CustodyAction,
  fields: Record<string, unknown> = {},
  at = Math.floor(Date.now() / 1000),
): CustodyRequest {
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
  const r = { key: keys.controller, action, at, nonce, fields };
  return { ...r, sig: base58.encode(ed25519.sign(custodyMessage(r), keys.controllerSeed)) };
}
export function custodySignatureValid(r: CustodyRequest): boolean {
  try {
    const { sig, ...message } = r;
    return ed25519.verify(base58.decode(sig), custodyMessage(message), base58.decode(r.key));
  } catch {
    return false;
  }
}
export const depositMemo = (id: string) => `${CUSTODY_VERSION}:deposit:${id}`;
export const withdrawalMemo = (id: string) => `${CUSTODY_VERSION}:withdraw:${id}`;
export interface CustodyStatus {
  quantumVersion?: number;
  bitcoinVersion?: number;
  historyVersion?: number;
  billsVersion?: number;
  billsEnabled?: boolean;
  mode: "custodial";
  version: string;
  cluster: string;
  mint: string;
  treasury: string;
  treasuryToken: string;
  paymentsAvailable: boolean;
  reason: string | null;
  fee: string;
  legacyProgram: string;
  cardsAvailable: boolean;
}
export interface CustodyAccount {
  quantum?: import("./quantum.ts").DeviceStatus | null;
  bitcoin?: import("./bitcoin.ts").BitcoinState;
  key: string;
  handle: string | null;
  available: string;
  reserved: string;
  entries: { id: string; kind: string; amount: string; counterparty: string; at: number }[];
  deposits: { id: string; amount: string; signature: string | null; status: string; at: number }[];
  withdrawals: {
    id: string;
    amount: string;
    recipient: string;
    status: string;
    signature: string | null;
    at: number;
  }[];
}
export interface CustodyHistoryEntry {
  id: string;
  kind: string;
  amount: string;
  counterparty: string;
  at: number;
  operationAmount: string;
  recipient: string;
  status: string;
  signature: string | null;
  observedAt: number;
}
export interface CustodyHistory {
  entries: CustodyHistoryEntry[];
  nextCursor: string | null;
  observedAt: number;
}

export interface CustodyBillSeries {
  id: string;
  termWeeks: number;
  discountPPM: number;
  capFace: string;
  remainingFace: string;
  opensAt: number;
  closesAt: number;
  maturesAt: number;
  unitPrice: string;
  fundingTrack: "treasury";
  available: boolean;
  status: "selling" | "scheduled" | "sold-out" | "closed" | "matured";
}
export interface CustodyBillPosition {
  id: string;
  owner: string;
  series: string;
  face: string;
  price: string;
  reward: string;
  termWeeks: number;
  status: "held" | "redeemed";
  at: number;
  redeemedAt: number | null;
  maturesAt: number;
  redeemable: boolean;
}
