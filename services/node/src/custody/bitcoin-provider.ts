import { readFileSync } from "node:fs";
import { HttpError } from "../http.ts";
import { validateBitcoinAddress, lightningText, sats } from "../../../../packages/sdk/src/bitcoin.ts";
import type { BitcoinQuote } from "../../../../packages/sdk/src/bitcoin.ts";

export interface ChainPayment {
  reference: string;
  address: string;
  amount: string;
  confirmations: number;
}
export type Outcome = "completed" | "failed" | "pending" | "review";
export interface ChainProvider {
  balance(): Promise<{ balance: bigint; height: number; identity: string }>;
  address(): Promise<string>;
  payments(): Promise<ChainPayment[]>;
  confirmed(txid: string): Promise<boolean>;
  payout(address: string, amount: string, label: string): Promise<string>;
}
export interface LightningProvider {
  invoice(amount: string): Promise<{ hash: string; request: string; expires: number }>;
  decode(text: string): Promise<{ hash: string; amount: string; expires: number }>;
  incoming(hash: string, amount: string): Promise<Outcome>;
  pay(quote: BitcoinQuote): Promise<Outcome>;
  lookup(hash: string): Promise<Outcome>;
}
export type Market = { at: number; ask: string; bid: string; askSize: string; bidSize: string };
function fixed(raw: string, decimals: number) {
  if (typeof raw !== "string" || !/^\d+(\.\d+)?$/.test(raw)) throw Error("Malformed market data");
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.slice(decimals).match(/[1-9]/)) throw Error("Market precision");
  return BigInt(whole + fraction.padEnd(decimals, "0").slice(0, decimals));
}
// Indicative bid/ask. Kraken never receives account identifiers, funds or orders.
export function marketSource(fetcher: typeof fetch = fetch) {
  let last: Market | undefined, inflight: Promise<Market> | undefined;
  return async () => {
    const at = Math.floor(Date.now() / 1000);
    if (last && at >= last.at && at - last.at < 8) return last;
    if (!inflight)
      inflight = (async () => {
        const r = await fetcher("https://api.kraken.com/0/public/Depth?pair=XBTUSDC&count=5", {
          signal: AbortSignal.timeout(5000),
          redirect: "error",
          cache: "no-store",
        });
        if (!r.ok) throw Error("Market unavailable");
        const d = await r.json();
        if (
          !d ||
          typeof d !== "object" ||
          !("error" in d) ||
          !Array.isArray(d.error) ||
          d.error.length ||
          !("result" in d) ||
          !d.result ||
          typeof d.result !== "object" ||
          !("XBTUSDC" in d.result)
        )
          throw Error("Market unavailable");
        const book = d.result.XBTUSDC;
        if (!book || typeof book !== "object" || !("asks" in book) || !("bids" in book))
          throw Error("Market unavailable");
        const { asks, bids } = book;
        if (!Array.isArray(asks) || !Array.isArray(asks[0]) || !Array.isArray(bids) || !Array.isArray(bids[0]))
          throw Error("Market unavailable");
        const ask = fixed(asks[0][0], 6),
          bid = fixed(bids[0][0], 6),
          askSize = fixed(asks[0][1], 8),
          bidSize = fixed(bids[0][1], 8);
        if (ask <= bid || bid <= 0n || 100n * ask > 103n * bid || askSize <= 0n || bidSize <= 0n)
          throw Error("Market unavailable");
        return (last = {
          at,
          ask: String(ask),
          bid: String(bid),
          askSize: String(askSize),
          bidSize: String(bidSize),
        });
      })().finally(() => {
        inflight = undefined;
      });
    try {
      return await inflight;
    } catch {
      throw new HttpError(503, "BTC/USDC price unavailable. No exchange was made.");
    }
  };
}
const hex = (s: string) => {
  if (!/^[a-f0-9]{64}$/.test(s)) throw Error("Invalid payment ID");
  return s;
};
export function lndClient(url: string, macaroon: string, identity: string, fetcher: typeof fetch = fetch) {
  const host = new URL(url);
  if (
    host.protocol !== "https:" ||
    host.pathname !== "/" ||
    host.search ||
    host.hash ||
    host.username ||
    host.password ||
    !/^[0-9a-f]+$/.test(macaroon) ||
    !/^(02|03)[a-f0-9]{64}$/.test(identity)
  )
    throw Error("Invalid LND configuration");
  async function call(path: string, body?: object, stream = false) {
    const r = await fetcher(host.origin + path, {
      headers: { "Grpc-Metadata-macaroon": macaroon, "content-type": "application/json" },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(stream ? 50000 : 9000),
    });
    if (!r.ok) throw Error("LND request failed");
    if (!stream) return await r.json();
    // The REST router returns a newline-delimited stream. Never treat transport failure as a rejected payment.
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += value ?? "";
        if (buffer.length > 1_000_000) throw Error("Large payment response");
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const p = JSON.parse(line).result;
          if (p?.status === "SUCCEEDED" || p?.status === "FAILED") return p;
        }
        if (done) throw Error("Unknown payment outcome");
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  async function node() {
    const info = await call("/v1/getinfo");
    if (
      info.identity_pubkey !== identity ||
      !info.synced_to_chain ||
      !info.chains?.some(
        (c: { network: string; chain: string }) => c.chain === "bitcoin" && c.network === "mainnet",
      ) ||
      !Number.isSafeInteger(info.block_height)
    )
      throw Error("Check LND network, sync and identity");
    return info;
  }
  return { call, node, identity };
}
export function lndChain(c: ReturnType<typeof lndClient>, confirmations: number): ChainProvider {
  return {
    async balance() {
      const info = await c.node(),
        r = await c.call("/v1/balance/blockchain?min_confs=" + confirmations);
      if (!/^\d+$/.test(r.confirmed_balance)) throw Error("Invalid reserve");
      return { balance: BigInt(r.confirmed_balance), height: info.block_height, identity: c.identity };
    },
    async address() {
      await c.node();
      return validateBitcoinAddress((await c.call("/v1/newaddress?type=WITNESS_PUBKEY_HASH")).address);
    },
    async payments() {
      await c.node();
      const r = await c.call("/v1/transactions?start_height=0&end_height=-1");
      const out: ChainPayment[] = [];
      for (const tx of r.transactions ?? []) {
        if (!Number.isInteger(tx.num_confirmations)) continue;
        for (const o of tx.output_details ?? []) {
          if (
            !o.is_our_address ||
            !o.address ||
            !Number.isSafeInteger(o.output_index) ||
            o.output_index < 0 ||
            BigInt(o.amount) <= 0n
          )
            continue;
          out.push({
            address: o.address,
            reference: hex(tx.tx_hash) + ":" + o.output_index,
            amount: String(sats(o.amount)),
            confirmations: tx.num_confirmations,
          });
        }
      }
      return out;
    },
    async confirmed(txid) {
      await c.node();
      const r = await c.call("/v1/transactions?start_height=0&end_height=-1");
      return !!r.transactions?.some(
        (tx: { tx_hash: string; num_confirmations: number }) =>
          tx.tx_hash === hex(txid) && tx.num_confirmations >= confirmations,
      );
    },
    async payout(address, amount, label) {
      await c.node();
      return hex(
        (
          await c.call("/v1/transactions", {
            addr: validateBitcoinAddress(address),
            amount: String(sats(amount)),
            target_conf: 6,
            min_confs: confirmations,
            spend_unconfirmed: false,
            label,
          })
        ).txid,
      );
    },
  };
}
export function lndLightning(c: ReturnType<typeof lndClient>): LightningProvider {
  const result = (v: { payment_hash: string; status: string }, hash: string): Outcome =>
    v.payment_hash !== hash
      ? "review"
      : v.status === "SUCCEEDED"
        ? "completed"
        : v.status === "FAILED"
          ? "failed"
          : "pending";
  return {
    async invoice(amount) {
      await c.node();
      const r = await c.call("/v1/invoices", { value: String(sats(amount)), expiry: "1800", private: true });
      const request = lightningText(r.payment_request),
        d = await this.decode(request);
      if (d.hash !== Buffer.from(r.r_hash, "base64").toString("hex") || d.amount !== amount)
        throw Error("Invoice mismatch");
      return { hash: d.hash, expires: d.expires, request };
    },
    async decode(text) {
      await c.node();
      const r = await c.call("/v1/payreq/" + lightningText(text));
      if (!/^\d+$/.test(r.num_msat) || BigInt(r.num_msat) % 1000n !== 0n)
        throw new HttpError(400, "Use an invoice for a whole number of satoshis.");
      const expires = Number(r.timestamp) + Number(r.expiry);
      if (!Number.isSafeInteger(expires)) throw Error("Invalid invoice");
      return { hash: hex(r.payment_hash), amount: String(sats(String(BigInt(r.num_msat) / 1000n))), expires };
    },
    async incoming(hash, amount) {
      await c.node();
      const r = await c.call("/v1/invoice/" + hex(hash));
      if (Buffer.from(r.r_hash, "base64").toString("hex") !== hash) return "review";
      if (r.state === "CANCELED") return "failed";
      if (r.state !== "SETTLED") return "pending";
      return BigInt(r.amt_paid_msat) === BigInt(amount) * 1000n ? "completed" : "review";
    },
    async pay(q) {
      await c.node();
      const r = await c.call(
        "/v2/router/send",
        { payment_request: q.to, fee_limit_sat: q.fee, timeout_seconds: 30, no_inflight_updates: true },
        true,
      );
      return result(r, q.invoiceHash!);
    },
    async lookup(hash) {
      await c.node();
      const id = Buffer.from(hex(hash), "hex").toString("base64url");
      return result(
        await c.call("/v2/router/track/" + id + "?no_inflight_updates=true", undefined, true),
        hash,
      );
    },
  };
}
export function loadLnd(env: NodeJS.ProcessEnv, name: "BTC" | "LN") {
  const origin = env[name + "_LND_ORIGIN"];
  if (!origin) return undefined;
  return lndClient(
    origin,
    readFileSync(env[name + "_LND_MACAROON_FILE"]!).toString("hex"),
    env[name + "_LND_IDENTITY"]!,
  );
}
