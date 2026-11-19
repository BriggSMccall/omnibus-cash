import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { base58 } from "@scure/base";

export interface Keys {
  controllerSeed: Uint8Array;
  controller: string;
}

const SALT = utf8ToBytes("omnibus");
export function deriveKeys(seed: Uint8Array): Keys {
  if (seed.length < 32) throw new RangeError("seed must be at least 32 bytes");
  const controllerSeed = hkdf(sha256, seed, SALT, utf8ToBytes("solana controller key v1"), 32);
  return { controllerSeed, controller: base58.encode(ed25519.getPublicKey(controllerSeed)) };
}
