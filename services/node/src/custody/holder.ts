import { readFileSync } from "node:fs";
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM, USDC_MAINNET } from "../../../../packages/sdk/src/program.ts";
import type { CustodyRpc } from "./chain.ts";

export type HolderTier = { mint: string; minimum: bigint; decimals?: number; pump?: boolean };
export const pumpProgram = address("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export function publicTier(value?: HolderTier) {
  return value
    ? { mint: value.mint, minimum: String(value.minimum), decimals: value.decimals ?? 0, pump: !!value.pump }
    : null;
}
export function tierFromFile(file: string): HolderTier | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  const c = JSON.parse(text);
  if (c === null) return;
  if (
    c.schema !== 1 ||
    !Number.isInteger(c.decimals) ||
    c.decimals < 0 ||
    c.decimals > 18 ||
    typeof c.pump !== "boolean" ||
    !/^[1-9]\d{0,19}$/.test(c.minimum) ||
    BigInt(c.minimum) > 18446744073709551615n ||
    c.mint === USDC_MAINNET
  )
    throw Error("Invalid holder configuration");
  return { mint: address(c.mint), minimum: BigInt(c.minimum), decimals: c.decimals, pump: c.pump };
}
type Account = { owner: string; data: [string, string]; executable: boolean };
export async function inspectMint(rpc: Pick<CustodyRpc, "call">, input: string, threshold: string) {
  const mint = address(input);
  if (mint === USDC_MAINNET || !/^[1-9]\d{0,15}$/.test(threshold))
    throw Error("Use the project mint and a whole positive threshold");
  const [curve] = await getProgramDerivedAddress({
    programAddress: pumpProgram,
    seeds: ["bonding-curve", getAddressEncoder().encode(mint)],
  });
  const {
    value: [account, bond],
  } = await rpc.call<{ value: (Account | null)[] }>("getMultipleAccounts", [
    [mint, curve],
    { encoding: "base64", commitment: "confirmed" },
  ]);
  if (!account) return null;
  if (
    account.executable ||
    ![String(TOKEN_PROGRAM), String(TOKEN_2022_PROGRAM)].includes(account.owner) ||
    account.data[1] !== "base64"
  )
    throw Error("This address is not a Solana token mint");
  const data = Buffer.from(account.data[0], "base64");
  if (
    (data.length !== 82 && !(account.owner === TOKEN_2022_PROGRAM && data.length > 166 && data[165] === 1)) ||
    data[45] !== 1 ||
    data[44] > 18 ||
    data.readUInt32LE(0) > 1 ||
    data.readUInt32LE(46) > 1
  )
    throw Error("Uninitialized or malformed mint");
  const decimals = data[44],
    supply = data.readBigUInt64LE(36),
    minimum = BigInt(threshold) * 10n ** BigInt(decimals);
  if (!supply) return null;
  if (minimum > supply) throw Error("Threshold exceeds issued supply");
  return {
    schema: 1,
    mint,
    minimum: String(minimum),
    decimals,
    pump: !!bond && !bond.executable && bond.owner === pumpProgram,
  };
}
