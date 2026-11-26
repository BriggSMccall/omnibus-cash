import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import type { Address, Instruction, TransactionSigner } from "@solana/kit";

export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const USDC_MAINNET = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const enc = getAddressEncoder();
const bytesOf = (a: Address): Uint8Array => new Uint8Array(enc.encode(a));
type Meta = Instruction["accounts"] extends readonly (infer M)[] | undefined ? M : never;

const ro = (a: Address): Meta => ({ address: a, role: AccountRole.READONLY });
const rw = (a: Address): Meta => ({ address: a, role: AccountRole.WRITABLE });
const signer = (s: TransactionSigner | Address, writable = true): Meta =>
  typeof s === "string"
    ? { address: s, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER }
    : ({
        address: s.address,
        role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER,
        signer: s,
      } as Meta);
export async function associatedTokenAddress(
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_2022_PROGRAM,
): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [bytesOf(owner), bytesOf(tokenProgram), bytesOf(mint)],
  });
  return a;
}

/** The associated token program's CreateIdempotent: makes `owner`'s account of `mint` unless it exists. */
export async function createAssociatedTokenAccount(
  payer: TransactionSigner | Address,
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_2022_PROGRAM,
): Promise<Instruction> {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      signer(payer),
      rw(await associatedTokenAddress(owner, mint, tokenProgram)),
      ro(owner),
      ro(mint),
      ro(SYSTEM_PROGRAM),
      ro(tokenProgram),
    ],
    data: Uint8Array.of(1),
  };
}
