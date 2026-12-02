import { identity, keyPair } from "../../../../packages/sdk/src/quantum.ts";
import { randomBytes } from "node:crypto";
import { commitment, signReport, tree, verifyReport } from "../../../../packages/sdk/src/reserves.ts";
import type { PrivateProof, Publication, Totals } from "../../../../packages/sdk/src/reserves.ts";
import type { CustodyLedger } from "./ledger.ts";
import type { CustodyRequest } from "../../../../packages/sdk/src/custodial.ts";
import type { ChainProvider } from "./bitcoin-provider.ts";
import type { CustodySettlement } from "./chain.ts";
import { HttpError } from "../http.ts";
const salt = () => randomBytes(32).toString("hex");
export class Reports {
  readonly ledger: CustodyLedger;
  readonly seed: Uint8Array;
  constructor(ledger: CustodyLedger, seed: Uint8Array) {
    if (seed.length !== 32) throw Error("Missing dedicated report signing seed");
    this.ledger = ledger;
    this.seed = seed;
    ledger.db.exec(`
      CREATE TABLE IF NOT EXISTS reserve_reports(day INTEGER PRIMARY KEY,hash TEXT UNIQUE,record TEXT NOT NULL, inscription TEXT UNIQUE,published INTEGER);
      CREATE TABLE IF NOT EXISTS reserve_paths(hash TEXT REFERENCES reserve_reports(hash),owner TEXT,path TEXT NOT NULL,PRIMARY KEY(hash,owner));
    `);
  }
  private quantum?: Uint8Array;
  private rows = "reserve_reports";
  private paths = "reserve_paths";
  enableQuantum(seed: Uint8Array) {
    if (seed.length !== 64 || !Buffer.from(seed.subarray(0, 32)).equals(this.seed))
      throw Error("Unexpected report signer");
    this.quantum = seed;
    this.ledger.db.exec(`
      CREATE TABLE IF NOT EXISTS quantum_reports(day INTEGER PRIMARY KEY,hash TEXT UNIQUE,record TEXT NOT NULL,inscription TEXT UNIQUE,published INTEGER);
      CREATE TABLE IF NOT EXISTS quantum_paths(hash TEXT REFERENCES quantum_reports(hash),owner TEXT,path TEXT NOT NULL,PRIMARY KEY(hash,owner));
    `);
    this.rows = "quantum_reports";
    this.paths = "quantum_paths";
  }
  latest(): Publication | null {
    const data = this.ledger.db.prepare(`SELECT * FROM ${this.rows} ORDER BY day DESC LIMIT 1`).get();
    return data
      ? {
          report: JSON.parse(String(data.record)),
          inscription: data.inscription as string | null,
          publishedAt: data.published as number | null,
        }
      : null;
  }
  proof(r: CustodyRequest): PrivateProof {
    this.ledger.account(r);
    const row = this.ledger.db
      .prepare(`SELECT path FROM ${this.paths} WHERE hash=? AND owner=?`)
      .get(String(r.fields.report), r.key);
    if (!row)
      throw new HttpError(
        404,
        "No proof for this account at the selected snapshot. Try the next daily report.",
      );
    return JSON.parse(String(row.path));
  }
  async daily(sol: Pick<CustodySettlement, "state" | "treasuryToken">, chain?: Pick<ChainProvider, "balance">) {
    const { db, now } = this.ledger,
      at = now(),
      day = Math.floor(at / 86400);
    if (db.prepare(`SELECT 1 FROM ${this.rows} WHERE day=?`).get(day)) return;
    const changes = () => db.prepare("SELECT total_changes() n").get()!.n;
    const start = changes();
    const [u, b] = await Promise.all([sol.state(), chain?.balance().catch(() => undefined)]);
    if (!u.slot || changes() !== start || now() - at > 30 || u.reserve < 0n) return;
    this.ledger.atomic(() => {
      if (db.prepare(`SELECT 1 FROM ${this.rows} WHERE day=?`).get(day)) return;
      const rows = db
        .prepare(
          `SELECT a.key account,a.available,a.reserved,coalesce(b.available,'0') sats,coalesce(b.reserved,'0') locked
        FROM custody_accounts a LEFT JOIN bitcoin_accounts b ON b.owner=a.key ORDER BY a.key`,
        )
        .all() as Record<string, string>[];
      const held = new Map<string, bigint>();
      for (const x of db.prepare("SELECT owner,face FROM custody_bill_positions WHERE status='held'").all()) {
        held.set(String(x.owner), (held.get(String(x.owner)) ?? 0n) + BigInt(String(x.face)));
      }
      const usdc = tree(
        "USDC",
        rows.map(({ account, available, reserved }) => ({
          account,
          available,
          reserved,
          held: String(held.get(account) ?? 0n),
          salt: salt(),
        })),
      );
      const btc = tree(
        "BTC",
        rows.map(({ account, sats, locked }) => ({
          account,
          available: sats,
          reserved: locked,
          held: "0",
          salt: salt(),
        })),
      );
      if (BigInt(usdc.root.sum) > u.liabilities) throw Error("Bill coverage mismatch");
      // Exclude funds earmarked for operator revenue and unsold series from customer coverage.
      const net = u.reserve - (u.liabilities - BigInt(usdc.root.sum));
      const USDC: Totals = {
        ...usdc.root,
        reserve: String(net < 0n ? 0n : net),
        source: sol.treasuryToken,
        height: u.slot!,
      };
      const BTC: Totals = {
        ...btc.root,
        reserve: b ? String(b.balance) : null,
        source: b?.identity ?? "No Bitcoin node connected",
        height: b?.height ?? null,
      };
      const report = signReport(
        {
          version: this.quantum ? "omnibus-reserves-v2" : "omnibus-reserves-v1",
          mode: "live",
          at,
          BTC,
          USDC,
          exclusions: "issuer balances, Lightning liquidity, project token",
        },
        this.quantum ?? this.seed,
      );
      const hash = verifyReport(
        report,
        report.publicKey,
        "live",
        this.quantum ? identity(keyPair(this.quantum)) : undefined,
      ).report;
      db.prepare(`INSERT INTO ${this.rows}(day,hash,record) VALUES (?,?,?)`).run(
        day,
        hash,
        JSON.stringify(report),
      );
      const save = db.prepare(`INSERT INTO ${this.paths} VALUES (?,?,?)`);
      rows.forEach(({ account }, i) =>
        save.run(hash, account, JSON.stringify({ report: hash, BTC: btc.paths[i], USDC: usdc.paths[i] })),
      );
    });
  }
  // Operator supplies an inscription ID after broadcast. Refuse unrelated or unconfirmed content.
  async attach(id: string, ordOrigin: string) {
    const current = this.latest();
    if (
      !current ||
      current.inscription ||
      !/^([a-f0-9]{64})i[0-9]{1,6}$/.test(id) ||
      new URL(ordOrigin).protocol !== "https:"
    )
      throw Error("Invalid publication");
    const get = async (path: string) => {
      const r = await fetch(new URL(path, ordOrigin), {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) throw Error("Ord lookup failed");
      return r.json();
    };
    const [meta, content] = await Promise.all([get("/inscription/" + id), get("/content/" + id)]);
    const expected = commitment(current.report);
    if (
      !meta ||
      typeof meta !== "object" ||
      !("id" in meta) ||
      meta.id !== id ||
      !("height" in meta) ||
      typeof meta.height !== "number" ||
      !Number.isSafeInteger(meta.height) ||
      meta.height < 1 ||
      JSON.stringify(content) !== JSON.stringify(expected)
    )
      throw Error("Inscription mismatch");
    this.ledger.db
      .prepare(`UPDATE ${this.rows} SET inscription=?,published=? WHERE hash=? AND inscription IS NULL`)
      .run(id, this.ledger.now(), expected.report);
  }
}
