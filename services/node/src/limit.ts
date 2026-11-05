// Requests per client over a sliding window, kept in memory. A restart forgets the counts, which errs
// on the side of the user; the proxy in front of the node is the first line (docs/onchain/DEPLOY.md).

import { HttpError } from "./http.ts";

export class RateLimit {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly message: string;
  private readonly hits = new Map<string, number[]>();
  private taken = 0;

  constructor(max: number, windowMs: number, message: string) {
    this.max = max;
    this.windowMs = windowMs;
    this.message = message;
  }

  /** Counts one request from `client`, or refuses it with 429. */
  take(client: string, now = Date.now()): void {
    const recent = (this.hits.get(client) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) throw new HttpError(429, this.message);
    recent.push(now);
    this.hits.set(client, recent);
    // Now and then, drop clients who have gone quiet, so the map does not grow for ever.
    if (++this.taken % 1000 === 0) {
      for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    }
  }
}
