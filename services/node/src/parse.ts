// What the node takes from the outside, checked before anything else sees it.

import { base58, base64 } from "@scure/base";
import { HttpError } from "./http.ts";

export const U64 = (1n << 64n) - 1n;

export function obj(x: unknown, what: string): Record<string, unknown> {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new HttpError(400, `${what} must be an object`);
  return x as Record<string, unknown>;
}

export function uint(x: unknown, what: string, max: bigint = U64): bigint {
  if (typeof x !== "string" && typeof x !== "number") throw new HttpError(400, `${what} must be a number`);
  let v: bigint;
  try {
    v = BigInt(x);
  } catch {
    throw new HttpError(400, `${what} must be a number`);
  }
  if (v < 0n || v > max) throw new HttpError(400, `${what} is out of range`);
  return v;
}

/** A Solana address, base58 of 32 bytes. */
export function solAddress(x: unknown, what: string): string {
  if (typeof x !== "string") throw new HttpError(400, `${what} must be an address`);
  let b: Uint8Array;
  try {
    b = base58.decode(x);
  } catch {
    throw new HttpError(400, `${what} must be an address`);
  }
  if (b.length !== 32) throw new HttpError(400, `${what} must be an address`);
  return x;
}

/** Bytes sent as base64, at most `max` of them. */
export function bytes64(x: unknown, what: string, max: number): Uint8Array {
  if (typeof x !== "string") throw new HttpError(400, `${what} must be base64`);
  let b: Uint8Array;
  try {
    b = base64.decode(x);
  } catch {
    throw new HttpError(400, `${what} must be base64`);
  }
  if (b.length === 0 || b.length > max) throw new HttpError(400, `${what} is too long or empty`);
  return b;
}

/** 32 bytes as hex, with or without 0x. */
export function hex32(x: unknown, what: string): Uint8Array {
  if (typeof x !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(x)) throw new HttpError(400, `${what} must be 32 bytes of hex`);
  const h = x.replace(/^0x/, "");
  return Uint8Array.from({ length: 32 }, (_, i) => parseInt(h.slice(2 * i, 2 * i + 2), 16));
}

export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
