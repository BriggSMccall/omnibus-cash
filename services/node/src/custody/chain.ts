import {
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import type { Instruction, KeyPairSigner, Blockhash } from "@solana/kit";
import {
  associatedTokenAddress,
  createAssociatedTokenAccount,
  TOKEN_PROGRAM,
  USDC_MAINNET,
} from "../../../../packages/sdk/src/program.ts";
import { Writer } from "../../../../packages/sdk/src/bytes.ts";
import { depositMemo, withdrawalMemo } from "../../../../packages/sdk/src/custodial.ts";
import { HttpError } from "../http.ts";
import type { CustodyLedger, DepositRow, WithdrawalRow } from "./ledger.ts";

export const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export interface TransactionView {
  blockTime: number | null;
  meta: { err: unknown; preTokenBalances: TokenBalance[]; postTokenBalances: TokenBalance[] } | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: { pubkey: string; signer: boolean }[];
      instructions: { programId: string; parsed?: unknown }[];
    };
  };
}
interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  programId?: string;
  uiTokenAmount: { amount: string; decimals: number };
}
export class CustodyRpc {
  private readonly url: string;
  private readonly fetcher: typeof fetch;
  constructor(url: string, fetcher: typeof fetch = fetch) {
    this.url = url;
    this.fetcher = fetcher;
  }
  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(503, "Solana connection unavailable. Your pending requests are saved.");
    }
    if (!response.ok) throw new HttpError(503, "Solana connection unavailable. Try again later.");
    const data = (await response.json()) as { result: T; error?: unknown };
    if (data.error || !("result" in data))
      throw new HttpError(503, "Solana could not complete this request. Try again later.");
    return data.result;
  }
  transaction(signature: string) {
    return this.call<TransactionView | null>("getTransaction", [
      signature,
      { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 },
    ]);
  }
}

/** Credit only a finalized net increase of the dedicated treasury's native USDC ATA, with this deposit's memo. */
export function verifyDeposit(
  tx: TransactionView | null,
  d: DepositRow,
  signature: string,
  treasury: string,
  treasuryToken: string,
) {
  if (!tx) throw new HttpError(409, "Payment is not finalized yet. Wait and check again; do not pay again.");
  if (
    !tx.meta ||
    tx.meta.err !== null ||
    tx.transaction.signatures[0] !== signature ||
    tx.blockTime === null ||
    tx.blockTime < d.at - 120
  )
    throw new HttpError(400, "This transaction does not confirm this deposit.");
  const keys = tx.transaction.message.accountKeys;
  if (keys.some((k) => k.pubkey === treasury && k.signer))
    throw new HttpError(400, "Treasury operations cannot be credited as user deposits.");
  const memos = tx.transaction.message.instructions.filter((i) => i.programId === MEMO_PROGRAM);
  if (memos.length !== 1 || memos[0].parsed !== depositMemo(d.id))
    throw new HttpError(400, "Payment reference does not match this deposit.");
  const index = keys.findIndex((k) => k.pubkey === treasuryToken);
  const after = tx.meta.postTokenBalances.find((b) => b.accountIndex === index);
  const before = tx.meta.preTokenBalances.find((b) => b.accountIndex === index);
  const valid = (b: TokenBalance) =>
    b.mint === USDC_MAINNET &&
    b.owner === treasury &&
    b.programId === TOKEN_PROGRAM &&
    b.uiTokenAmount.decimals === 6 &&
    /^\d+$/.test(b.uiTokenAmount.amount);
  if (
    !after ||
    !valid(after) ||
    (before && !valid(before)) ||
    BigInt(after.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? "0") !== BigInt(d.amount)
  )
    throw new HttpError(400, "The finalized USDC amount or destination does not match this deposit.");
}

export function transferInstruction(from: string, to: string, owner: KeyPairSigner, n: bigint): Instruction {
  const authority = { address: owner.address, role: 2 as const, signer: owner };
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [
      { address: address(from), role: 1 },
      { address: USDC_MAINNET, role: 0 },
      { address: address(to), role: 1 },
      authority,
    ],
    data: new Writer().u8(12).u64(n).u8(6).done(),
  };
}

export class CustodySettlement {
  readonly rpc: CustodyRpc;
  readonly ledger: CustodyLedger;
  readonly treasury: KeyPairSigner;
  readonly payer: KeyPairSigner;
  readonly treasuryToken: string;
  private busy = false;
  constructor(
    ledger: CustodyLedger,
    rpc: CustodyRpc,
    treasury: KeyPairSigner,
    payer: KeyPairSigner,
    treasuryToken: string,
  ) {
    this.rpc = rpc;
    this.ledger = ledger;
    this.treasury = treasury;
    this.payer = payer;
    this.treasuryToken = treasuryToken;
  }
  async state() {
    const [balance, raw] = await Promise.all([
      this.rpc.call<{ value: number }>("getBalance", [this.payer.address, { commitment: "finalized" }]),
      this.rpc.call<{ context?: { slot: number }; value: { owner: string; data: [string, string] } | null }>(
        "getAccountInfo",
        [this.treasuryToken, { encoding: "base64", commitment: "finalized" }],
      ),
    ]);
    let reserve = 0n;
    if (raw.value) {
      const b = Buffer.from(raw.value.data[0], "base64");
      if (
        raw.value.owner !== TOKEN_PROGRAM ||
        b.length !== 165 ||
        getAddressDecoder().decode(b.subarray(0, 32)) !== USDC_MAINNET ||
        getAddressDecoder().decode(b.subarray(32, 64)) !== this.treasury.address ||
        b[108] !== 1
      )
        throw Error("Invalid custody reserve account");
      reserve = b.readBigUInt64LE(64);
    }
    return {
      slot: raw.context?.slot,
      payerLamports: BigInt(balance.value),
      reserve,
      liabilities: this.ledger.liabilities(),
    };
  }
  async build(w: WithdrawalRow) {
    const to = await associatedTokenAddress(address(w.recipient), USDC_MAINNET, TOKEN_PROGRAM);
    const block = await this.rpc.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>(
      "getLatestBlockhash",
      [{ commitment: "confirmed" }],
    );
    const instructions = [
      await createAssociatedTokenAccount(this.payer, address(w.recipient), USDC_MAINNET, TOKEN_PROGRAM),
      transferInstruction(this.treasuryToken, to, this.treasury, BigInt(w.amount)),
      { programAddress: MEMO_PROGRAM, data: new TextEncoder().encode(withdrawalMemo(w.id)) },
    ];
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(this.payer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: block.value.blockhash as Blockhash,
            lastValidBlockHeight: BigInt(block.value.lastValidBlockHeight),
          },
          m,
        ),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const tx = await signTransactionMessageWithSigners(message);
    return {
      signature: getSignatureFromTransaction(tx),
      wire: getBase64EncodedWireTransaction(tx),
      expiry: String(block.value.lastValidBlockHeight),
    };
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let w of this.ledger.pending()) {
        if (!w.wire) {
          const s = await this.state();
          if (s.reserve < s.liabilities || s.payerLamports < 10_000_000n) continue;
          const signed = await this.build(w);
          if (!this.ledger.signed(w, signed)) continue;
          w = { ...w, ...signed };
        }
        const status = await this.rpc.call<{ value: ({ confirmationStatus: string; err: unknown } | null)[] }>(
          "getSignatureStatuses",
          [[w.signature], { searchTransactionHistory: true }],
        );
        const landed = status.value[0];
        if (landed?.confirmationStatus === "finalized") {
          this.ledger.finish(w.id, landed.err === null);
          continue;
        }
        if (landed) {
          this.ledger.db.prepare("UPDATE custody_withdrawals SET seen=1 WHERE id=?").run(w.id);
          continue;
        }
        const epoch = await this.rpc.call<{ blockHeight: number }>("getEpochInfo", [
          { commitment: "finalized" },
        ]);
        if (BigInt(epoch.blockHeight) > BigInt(w.expiry!)) {
          // A second finality check after the height barrier closes the stale-status race.
          const tx = await this.rpc.transaction(w.signature!);
          if (tx?.meta) {
            this.ledger.finish(w.id, tx.meta.err === null);
            continue;
          }
          const again = await this.rpc.call<{ value: ({ confirmationStatus: string; err: unknown } | null)[] }>(
            "getSignatureStatuses",
            [[w.signature], { searchTransactionHistory: true }],
          );
          if (again.value[0] || w.seen) continue; // Previously observed but not yet reconciled: hold, never duplicate.
          // RPC history can be incomplete even after expiry. Never release money or re-sign on absence.
          // Keep reconciling the exact signature; an operator must investigate a lasting history gap.
          this.ledger.db
            .prepare("UPDATE custody_withdrawals SET status='review' WHERE id=? AND status='queued'")
            .run(w.id);
          continue;
        }
        try {
          await this.rpc.call("sendTransaction", [
            w.wire,
            { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 2 },
          ]);
        } catch {
          /* Keep exact signed bytes across errors/restarts until finalized or proven expired. */
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
