import { readFileSync } from "node:fs";
import { verifyInclusion, verifyReport, coverage } from "../packages/sdk/src/reserves.ts";
import type { Report } from "../packages/sdk/src/reserves.ts";
// Public verification key, checked independently of the downloaded report.
const trusted = "e6c342d48f384b691cbafc61d51173df20dd142e3a36428905d6709c93b73079";
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const [reportFile, proofFile, account, inscriptionFile] = process.argv.slice(2);
if (!reportFile || !!proofFile !== !!account)
  throw Error("Usage: node tools/verify-reserves.ts report.json [proof.json ACCOUNT [inscription.json]]");
const r = read(reportFile) as Report;
const commitment = verifyReport(r, trusted, "live");
const inclusion = proofFile
  ? verifyInclusion(
      r,
      read(proofFile),
      account,
      trusted,
      "live",
      inscriptionFile ? read(inscriptionFile) : undefined,
    )
  : undefined;
console.log(
  JSON.stringify(
    {
      signature: true,
      at: new Date(r.body.at * 1000).toISOString(),
      BTC: coverage(r.body.BTC),
      USDC: coverage(r.body.USDC),
      commitment,
      inclusion: inclusion?.included ?? "unchecked",
      inscriptionFile: inclusion?.anchored ? "matches" : "unchecked",
      bitcoinFinality: "verify independently",
    },
    null,
    2,
  ),
);
