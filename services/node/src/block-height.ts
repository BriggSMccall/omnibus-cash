/** Epoch RPC distinguishes produced blocks from slots; a slot must never expire a transaction. */
export function epochBlockHeight(value: unknown): bigint {
  const invalid = () => new TypeError("the RPC returned invalid epoch block height");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const integer = (n: unknown): bigint => {
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return BigInt(n);
    if (typeof n === "bigint" && n >= 0n && n <= 0xffff_ffff_ffff_ffffn) return n;
    throw invalid();
  };
  const epoch = value as { blockHeight?: unknown; absoluteSlot?: unknown };
  const height = integer(epoch.blockHeight),
    slot = integer(epoch.absoluteSlot);
  // Equality is valid on a local/genesis chain with no skipped slots.
  if (height > slot) throw invalid();
  return height;
}
