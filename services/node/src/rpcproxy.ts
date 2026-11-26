// Forward allowed Solana requests without exposing the upstream RPC URL.
import { HttpError } from "./http.ts";
import { epochBlockHeight } from "./block-height.ts";

// The only write forwards an already signed transaction.
const READS = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getLatestBlockhash",
  "getBlockHeight",
  "getBalance",
  "getSignatureStatuses",
  "sendTransaction",
]);

export class RpcProxy {
  private readonly url: string;
  private readonly fetch: typeof fetch;

  constructor(url: string, fetchFn: typeof fetch = fetch) {
    this.url = url;
    this.fetch = fetchFn;
  }

  async forward(body: unknown): Promise<unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new HttpError(400, "one JSON-RPC request, not a batch");
    const { id, method, params } = body as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof method !== "string" || !READS.has(method))
      throw new HttpError(403, `only ${[...READS].join(", ")}`);
    if (params !== undefined && !Array.isArray(params)) throw new HttpError(400, "params is not an array");
    if (method === "getMultipleAccounts" && (!Array.isArray(params?.[0]) || params[0].length > 100))
      throw new HttpError(400, "at most 100 accounts");
    if (method === "getSignatureStatuses" && (!Array.isArray(params?.[0]) || params[0].length > 10))
      throw new HttpError(400, "at most 10 signatures");
    if (method === "sendTransaction" && (typeof params?.[0] !== "string" || params[0].length > 1_700))
      throw new HttpError(400, "one signed transaction, base64");
    if (id !== undefined && typeof id !== "string" && typeof id !== "number")
      throw new HttpError(400, "bad id");
    let res: Response;
    try {
      res = await this.fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Some upstreams intermittently answer getBlockHeight with a slot. Epoch info names both.
        // Both RPC methods accept the same commitment/minContextSlot options; never cache this read.
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: id ?? 1,
          method: method === "getBlockHeight" ? "getEpochInfo" : method,
          params: params ?? [],
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(502, "the node's RPC is out of reach");
    }
    if (!res.ok) throw new HttpError(502, `the node's RPC answered ${res.status}`);
    if (method !== "getBlockHeight") return await res.json();
    try {
      const answer = await res.json();
      if (!answer || typeof answer !== "object") throw Error("Invalid RPC response");
      if ("error" in answer && answer.error) return answer;
      const height = epochBlockHeight("result" in answer ? answer.result : undefined);
      // JSON numbers must remain exact; do not round an expiry-critical counter.
      if (height > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("unsafe height");
      return { jsonrpc: "2.0", id: id ?? 1, result: Number(height) };
    } catch {
      throw new HttpError(502, "the node's RPC returned invalid block height");
    }
  }
}
