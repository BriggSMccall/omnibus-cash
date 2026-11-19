// All wire quantities are decimal strings of sats or millionths of USDC.
import { bech32, bech32m, createBase58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
export type Asset = "BTC" | "USDC";
export type Move = "send" | "withdraw" | "pay" | "convert";
export interface BitcoinQuote {
  id: string;
  kind: Move;
  asset: Asset;
  amount: string;
  fee: string;
  total: string;
  to: string;
  output: string;
  expires: number;
  rate?: string;
  bps?: number;
  holder?: boolean;
  invoiceHash?: string;
}
export interface BitcoinEvent {
  id: string;
  kind: string;
  asset: Asset;
  amount: string;
  fee: string;
  at: number;
  status: "completed" | "reserved" | "review" | "failed" | "pending" | "expired";
  counterparty: string;
  reference?: string;
  expires?: number;
}
export interface BitcoinState {
  available: string;
  reserved: string;
  entries: BitcoinEvent[];
  enabled: boolean;
  lightning: boolean;
  convert: boolean;
  address: string | null;
  holder: boolean;
  mint: string | null;
  minimum: string | null;
  linked: string | null;
}
export const bitcoinOffline: BitcoinState = {
  available: "0",
  reserved: "0",
  entries: [],
  enabled: false,
  lightning: false,
  convert: false,
  address: null,
  holder: false,
  mint: null,
  minimum: null,
  linked: null,
};
export const scale = (asset: Asset) => (asset === "BTC" ? 100_000_000n : 1_000_000n);
export function quantity(input: string, asset: Asset) {
  const decimals = asset === "BTC" ? 8 : 6;
  const [whole, fraction = ""] = input.trim().split(".");
  if (!/^\d{1,8}(?:\.\d+)?$/.test(input.trim()) || fraction.length > decimals)
    throw Error("Enter a " + asset + " amount with up to " + decimals + " decimals.");
  const units = BigInt(whole) * scale(asset) + BigInt(fraction.padEnd(decimals, "0"));
  if (units <= 0n || units > (asset === "BTC" ? 2_100_000_000_000_000n : 1_000_000_000_000n))
    throw Error("Amount outside the allowed range.");
  return units;
}
export function showUnits(raw: string | bigint, asset: Asset) {
  let n = BigInt(raw);
  const sign = n < 0n ? "−" : "";
  if (n < 0n) n = -n;
  const base = scale(asset),
    fract = String(n % base)
      .padStart(asset === "BTC" ? 8 : 6, "0")
      .replace(/0+$/, "");
  return sign + (n / base).toString() + (fract ? "." + fract : "");
}
export function sats(raw: string) {
  if (!/^[1-9]\d{0,15}$/.test(raw) || BigInt(raw) > 2_100_000_000_000_000n)
    throw Error("Enter whole positive satoshis.");
  return BigInt(raw);
}
export function validateBitcoinAddress(raw: string) {
  const s = raw.trim();
  try {
    if (/^(bc1)/i.test(s)) {
      const { prefix, words } = s.toLowerCase().startsWith("bc1q") ? bech32.decode(s) : bech32m.decode(s);
      const [version, ...data] = words,
        size = bech32.fromWords(data).length;
      if (
        prefix === "bc" &&
        ((version === 0 && (size === 20 || size === 32)) || (version === 1 && size === 32))
      )
        return s.toLowerCase();
    } else if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) {
      const bytes = createBase58check(sha256).decode(s);
      if (bytes.length === 21 && (bytes[0] === 0 || bytes[0] === 5)) return s;
    }
  } catch {
    /* report a single plain-language error */
  }
  throw Error("Enter a valid mainnet Bitcoin address.");
}
export function lightningText(input: string) {
  const encoded = input.trim().replace(/^lightning:/i, "");
  if (encoded.length > 4096 || !/^lnbc[0-9]+[munp]?1[a-z0-9]+$/i.test(encoded))
    throw Error("Use a mainnet BOLT11 invoice with an amount.");
  try {
    bech32.decode(encoded, false);
  } catch {
    throw Error("Invalid Lightning invoice checksum.");
  }
  return encoded.toLowerCase();
}
// Rates are USDC micro-units per BTC. Fee is taken from the input, rounded up to an atomic unit.
export function exchange(input: Asset, amount: bigint, rate: bigint, holder: boolean) {
  const bps = holder ? 25 : 50;
  if (amount <= 0n || rate <= 0n) throw Error("Invalid rate or amount.");
  const fee = (amount * BigInt(bps) + 9999n) / 10000n;
  const output =
    input === "BTC" ? ((amount - fee) * rate) / scale("BTC") : ((amount - fee) * scale("BTC")) / rate;
  if (output <= 0n) throw Error("Amount is too small at this rate.");
  return { bps, fee: String(fee), rate: String(rate), output: String(output), total: String(amount), holder };
}
export function holderMessage(owner: string, wallet: string, mint: string, nonce: string, expiry: number) {
  return [
    "omnibus.cash",
    "Verify token ownership for fee discounts only.",
    "Omnibus account " + owner,
    "Solana wallet " + wallet,
    "Mint " + mint,
    "Challenge " + nonce,
    "Expires " + expiry,
  ].join("\n");
}
