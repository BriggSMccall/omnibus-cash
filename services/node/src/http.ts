// A small JSON router over node:http. A handful of endpoints does not need a framework, and every
// dependency here is one more thing that sees users' requests.

import { createServer } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A handler's answer with a status other than 200, such as a failing health check. */
export class Reply {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}

export interface Request {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  headers: IncomingHttpHeaders;
  /** Who is asking, for rate limits only: the client's IPv4 address, or the /64 of its IPv6 one. */
  ip: string;
}

export type Handler = (req: Request) => Promise<unknown> | unknown;

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

const MAX_BODY = 256 * 1024;

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not JSON");
  }
}

function match(route: Route, method: string, parts: string[]): Record<string, string> | null {
  if (route.method !== method || route.parts.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const p = route.parts[i];
    if (p.startsWith(":")) {
      try {
        params[p.slice(1)] = decodeURIComponent(parts[i]);
      } catch {
        throw new HttpError(400, "bad path");
      }
    } else if (p !== parts[i]) return null;
  }
  return params;
}

/**
 * The key a rate limit counts a client by. IPv6 hands every home a /64, so one address there is
 * nothing: count the /64. IPv4 inside IPv6 counts as the IPv4 address.
 */
export function clientKey(ip: string): string {
  const addr = ip.trim().replace(/%.*$/, "");
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  if (v4) return v4[1];
  if (!addr.includes(":")) return addr || "unknown";
  const [head, tail] = addr.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

// bigint does not survive JSON.stringify; send it as a decimal string.
const replacer = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, replacer));
}

type Table = Route[];

function tableOf(routes: Record<string, Handler>): Table {
  return Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.split(" ");
    return { method, parts: path.split("/").filter(Boolean), handler };
  });
}

/** One request through the routes: what the server does with each, the socket aside. */
async function dispatch(table: Table, method: string, url: URL, body: () => Promise<unknown>, headers: IncomingHttpHeaders, ip: string): Promise<{ status: number; body: unknown }> {
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    for (const route of table) {
      const params = match(route, method, parts);
      if (!params) continue;
      const out = await route.handler({ params, query: url.searchParams, body: method === "POST" ? await body() : undefined, headers, ip });
      return out instanceof Reply ? { status: out.status, body: out.body } : { status: 200, body: out };
    }
    return { status: 404, body: { error: "not found" } };
  } catch (err) {
    if (err instanceof HttpError) return { status: err.status, body: { error: err.message } };
    console.error(`${method} ${url.pathname}:`, err);
    return { status: 500, body: { error: "internal error" } };
  }
}

export function createRouter(routes: Record<string, Handler>, corsOrigins: string[], trustProxy = false): Server {
  const table = tableOf(routes);
  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && (corsOrigins.includes(origin) || corsOrigins.includes("*"))) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
      // solana-client: the header @solana/kit puts on every RPC request, POST /rpc's among them.
      res.setHeader("access-control-allow-headers", "content-type, solana-client");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    // The proxy appends the address it saw to whatever the client sent: only the last one is real.
    const forwarded = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim() : "";
    const ip = clientKey(forwarded || req.socket.remoteAddress || "unknown");
    const out = await dispatch(table, req.method ?? "GET", new URL(req.url ?? "/", "http://localhost"), () => readBody(req), req.headers, ip);
    if (!res.headersSent) send(res, out.status, out.body);
  });
}

/**
 * The routes as a fetch function, so a client (the SDK's NodeApi) talks to them in the same process, as
 * the tests do, with no socket. Every call counts as coming from `ip`.
 */
export function localFetch(routes: Record<string, Handler>, ip = "127.0.0.1"): typeof fetch {
  const table = tableOf(routes);
  return (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = init?.method ?? "GET";
    const body = async () => {
      if (typeof init?.body !== "string") return undefined;
      if (init.body.length > MAX_BODY) throw new HttpError(413, "body too large");
      try {
        return JSON.parse(init.body);
      } catch {
        throw new HttpError(400, "body is not JSON");
      }
    };
    const out = await dispatch(table, method, url, body, {}, ip);
    return new Response(JSON.stringify(out.body, replacer), { status: out.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
