// One canonical message, independent keys and mandatory verification of both algorithms.
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64 } from "@scure/base";
import { canonicalJson } from "./canonical.ts";
import { custodyRequest, custodyMessage, type CustodyRequest, type CustodyAction } from "./custodial.ts";
import type { Keys } from "./keys.ts";
import { base58 } from "@scure/base";

export type Pair = { ed25519: string; mlDsa65: string };
export type DeviceStatus = { device: string; recovery: string; frozen: boolean; since: number };
export const protectedActions: ReadonlySet<CustodyAction> = new Set([
  "withdraw",
  "transfer",
  "card-buy",
  "bill-buy",
  "bitcoin-commit",
  "card-details",
  "card-codes",
  "card-lock",
]);
export function identity(pair: Pair) {
  return bytesToHex(sha256(utf8ToBytes(canonicalJson(pair))));
}
export function keyPair(seed: Uint8Array): Pair {
  if (seed.length !== 64) throw Error("Invalid key material.");
  const pq = ml_dsa65.keygen(seed.subarray(32));
  pq.secretKey.fill(0);
  return {
    ed25519: base64.encode(ed25519.getPublicKey(seed.subarray(0, 32))),
    mlDsa65: base64.encode(pq.publicKey),
  };
}
export function signBoth(bytes: Uint8Array, seed: Uint8Array): Pair {
  if (seed.length !== 64) throw Error("Invalid key material.");
  const pq = ml_dsa65.keygen(seed.subarray(32));
  try {
    return {
      ed25519: base64.encode(ed25519.sign(bytes, seed.subarray(0, 32))),
      mlDsa65: base64.encode(ml_dsa65.sign(bytes, pq.secretKey)),
    };
  } finally {
    pq.secretKey.fill(0);
  }
}
export function signatures(bytes: Uint8Array, proof: Pair, key: Pair) {
  let classic = false,
    postQuantum = false;
  try {
    classic = ed25519.verify(base64.decode(proof.ed25519), bytes, base64.decode(key.ed25519), {
      zip215: false,
    });
  } catch {
    /* malformed */
  }
  try {
    postQuantum = ml_dsa65.verify(base64.decode(proof.mlDsa65), bytes, base64.decode(key.mlDsa65));
  } catch {
    /* malformed */
  }
  return { classic, postQuantum, valid: classic && postQuantum };
}
export const pairShape = (p: unknown): p is Pair =>
  !!p &&
  typeof p === "object" &&
  Object.keys(p).sort().join(",") === "ed25519,mlDsa65" &&
  typeof (p as Pair).ed25519 === "string" &&
  typeof (p as Pair).mlDsa65 === "string";
export const domain = (type: string, data: unknown) =>
  utf8ToBytes("omnibus.cash/quantum/v2/" + type + "\n" + canonicalJson(data));
export function approval(r: CustodyRequest) {
  const { proof: _, replacement: __, backupProof: ___, ...fields } = r.fields;
  return domain("authorization", {
    network: "solana:mainnet",
    asset: "USDC",
    key: r.key,
    action: r.action,
    at: r.at,
    expires: r.at + 120,
    nonce: r.nonce,
    fields,
    ...(r.action === "withdraw" ? { fee: "0", debit: fields.amount } : {}),
  });
}
export function deviceRequest(
  keys: Pick<Keys, "controller" | "controllerSeed">,
  action: CustodyAction,
  fields: Record<string, unknown>,
  seed: Uint8Array,
  replacement?: Uint8Array,
  backup?: Uint8Array,
) {
  const r = custodyRequest(keys, action, { ...fields, device: identity(keyPair(seed)) });
  const bytes = approval(r);
  r.fields.proof = signBoth(bytes, seed);
  if (replacement) r.fields.replacement = signBoth(bytes, replacement);
  if (backup) r.fields.backupProof = signBoth(bytes, backup);
  const { sig: _, ...msg } = r;
  r.sig = base58.encode(ed25519.sign(custodyMessage(msg), keys.controllerSeed));
  return r;
}

export type ReceiptBody = {
  id: string;
  kind: "transfer" | "withdrawal" | "deposit";
  amount: string;
  asset: "USDC";
  network: "Omnibus" | "Solana";
  recipient: string;
  at: number;
  issuedAt: number;
  status: "completed";
  transaction: string | null;
};
export type SignedReceipt = { version: 2; issuer: Pair; body: ReceiptBody; proof: Pair };
export function checkReceipt(r: SignedReceipt, trusted: string) {
  if (
    !r ||
    r.version !== 2 ||
    !r.body ||
    Object.keys(r).sort().join(",") !== "body,issuer,proof,version" ||
    !pairShape(r.issuer) ||
    !pairShape(r.proof) ||
    identity(r.issuer) !== trusted
  ) {
    throw Error("Unknown issuer or incomplete Quantum Proof receipt.");
  }
  return signatures(domain("receipt", r.body), r.proof, r.issuer);
}
