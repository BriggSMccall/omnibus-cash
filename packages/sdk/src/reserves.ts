// Same verifier in the browser and CLI. An inscription binds bytes. It cannot prove completeness.
import { base64 } from "@scure/base";
import { identity, keyPair, signatures, signBoth } from "./quantum.ts";
import { issuerPin } from "./issuer.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { canonicalJson } from "./canonical.ts";
import type { Asset } from "./bitcoin.ts";
export type NodeSum = { hash: string; sum: string };
export type BalanceLeaf = { account: string; available: string; reserved: string; held: string; salt: string };
export type Path = { leaf: BalanceLeaf; siblings: (NodeSum & { side: "left" | "right" })[] };
export type PrivateProof = { report: string; BTC: Path; USDC: Path };
export type Totals = NodeSum & { reserve: string | null; height: number | null; source: string };
export type RecordBody = {
  version: "omnibus-reserves-v1" | "omnibus-reserves-v2";
  at: number;
  mode: "sample" | "live";
  BTC: Totals;
  USDC: Totals;
  exclusions: "issuer balances, Lightning liquidity, project token";
};
export type Report = {
  body: RecordBody;
  publicKey: string;
  signature: string;
  mlPublicKey?: string;
  mlSignature?: string;
};
export type Publication = { report: Report; inscription: string | null; publishedAt: number | null };
const digest = (obj: unknown) => bytesToHex(sha256(utf8ToBytes(canonicalJson(obj))));
const bytes = (obj: RecordBody) => utf8ToBytes(obj.version + "\n" + canonicalJson(obj));
function valid(b: unknown): asserts b {
  if (!b) throw Error("Invalid reserve report or proof.");
}
function amount(x: string) {
  valid(typeof x === "string" && /^(0|[1-9][0-9]{0,23})$/.test(x));
  return BigInt(x);
}
const isHash = (x: string) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
function leaf(asset: Asset, x: BalanceLeaf): NodeSum {
  valid(isHash(x.salt) && typeof x.account === "string" && x.account.length > 0 && x.account.length < 100);
  const sum = String(amount(x.available) + amount(x.reserved) + amount(x.held));
  return { sum, hash: digest(["leaf-v1", asset, x, sum]) };
}
function merge(asset: Asset, a: NodeSum, b: NodeSum) {
  valid(isHash(a.hash) && isHash(b.hash));
  const sum = String(amount(a.sum) + amount(b.sum));
  return { sum, hash: digest(["node-v1", asset, a.hash, a.sum, b.hash, b.sum, sum]) };
}
export function tree(asset: Asset, rows: BalanceLeaf[]) {
  const paths: Path[] = rows.map((leaf) => ({ leaf, siblings: [] }));
  valid(new Set(rows.map((r) => r.account)).size === rows.length);
  let nodes = rows.map((r, i) => ({ value: leaf(asset, r), indices: [i] }));
  while (nodes.length > 1) {
    const next: typeof nodes = [];
    for (let i = 0; i < nodes.length; i += 2) {
      const a = nodes[i],
        b = nodes[i + 1];
      if (!b) {
        next.push(a);
        continue;
      }
      for (const k of a.indices) paths[k].siblings.push({ ...b.value, side: "right" });
      for (const k of b.indices) paths[k].siblings.push({ ...a.value, side: "left" });
      next.push({ value: merge(asset, a.value, b.value), indices: a.indices.concat(b.indices) });
    }
    nodes = next;
  }
  return { paths, root: nodes[0]?.value ?? { hash: digest(["empty-v1", asset]), sum: "0" } };
}
export function signReport(body: RecordBody, seed: Uint8Array): Report {
  if (body.version === "omnibus-reserves-v2") {
    const pub = keyPair(seed),
      sig = signBoth(bytes(body), seed);
    return {
      body,
      publicKey: bytesToHex(base64.decode(pub.ed25519)),
      signature: bytesToHex(base64.decode(sig.ed25519)),
      mlPublicKey: pub.mlDsa65,
      mlSignature: sig.mlDsa65,
    };
  }
  return {
    body,
    publicKey: bytesToHex(ed25519.getPublicKey(seed)),
    signature: bytesToHex(ed25519.sign(bytes(body), seed)),
  };
}
export function commitment(report: Report) {
  return {
    protocol: report.body.version,
    report: digest(report),
    BTC: report.body.BTC.hash,
    USDC: report.body.USDC.hash,
  };
}
export function verifyReport(r: Report, pinnedKey: string, mode: "sample" | "live", issuer = issuerPin) {
  const b = r.body;
  valid(b.mode === mode && isHash(pinnedKey) && r.publicKey === pinnedKey);
  valid(
    Number.isSafeInteger(b.at) && b.at > 0 && typeof r.signature === "string" && r.signature.length === 128,
  );
  if (b.version === "omnibus-reserves-v2") {
    valid(typeof r.mlPublicKey === "string" && typeof r.mlSignature === "string");
    const keys = { ed25519: base64.encode(hexToBytes(pinnedKey)), mlDsa65: r.mlPublicKey! };
    valid(!!issuer && identity(keys) === issuer);
    valid(
      signatures(bytes(b), { ed25519: base64.encode(hexToBytes(r.signature)), mlDsa65: r.mlSignature! }, keys)
        .valid,
    );
  } else {
    valid(b.version === "omnibus-reserves-v1" && !("mlSignature" in r || "mlPublicKey" in r));
    valid(ed25519.verify(hexToBytes(r.signature), bytes(b), hexToBytes(pinnedKey), { zip215: false }));
  }
  for (const a of ["BTC", "USDC"] as const) {
    const row = b[a];
    valid(isHash(row.hash));
    amount(row.sum);
    if (row.reserve !== null) {
      amount(row.reserve);
      valid(Number.isSafeInteger(row.height) && row.height! > 0);
    } else valid(row.height === null);
  }
  return commitment(r);
}
export function verifyInclusion(
  r: Report,
  proof: PrivateProof,
  account: string,
  pinnedKey: string,
  mode: "sample" | "live",
  inscribed?: unknown,
  issuer = issuerPin,
) {
  const hash = verifyReport(r, pinnedKey, mode, issuer);
  valid(proof.report === hash.report);
  if (inscribed !== undefined) valid(canonicalJson(inscribed) === canonicalJson(hash));
  for (const asset of ["BTC", "USDC"] as const) {
    const path = proof[asset];
    valid(path.leaf.account === account && Array.isArray(path.siblings) && path.siblings.length <= 64);
    let node = leaf(asset, path.leaf);
    for (const sib of path.siblings) {
      valid(sib.side === "left" || sib.side === "right");
      node = sib.side === "left" ? merge(asset, sib, node) : merge(asset, node, sib);
    }
    valid(node.hash === hash[asset] && node.sum === r.body[asset].sum);
  }
  return { included: true, anchored: inscribed !== undefined };
}
export function coverage(t: Totals) {
  if (t.reserve === null) return "Unverified";
  const owed = amount(t.sum),
    available = amount(t.reserve);
  if (!owed) return "No liabilities";
  const bp = (available * 10000n) / owed;
  return String(bp / 100n) + "." + String(bp % 100n).padStart(2, "0") + "%";
}
