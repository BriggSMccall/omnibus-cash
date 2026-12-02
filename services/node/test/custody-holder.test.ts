import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base58 } from "@scure/base";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../../../packages/sdk/src/program.ts";
import { CustodyRpc } from "../src/custody/chain.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { configuredBitcoin } from "../src/custody/bitcoin.ts";
import { inspectMint, pumpProgram, publicTier } from "../src/custody/holder.ts";
import { CustodyBills } from "../src/custody/bills.ts";
const mint = base58.encode(new Uint8Array(32).fill(25));
const user = base58.encode(new Uint8Array(32).fill(30));
const wallet = base58.encode(new Uint8Array(32).fill(27));
const config = { schema: 1, mint, minimum: "25000000000", decimals: 6, pump: true };
test("SPL, Token-2022, Pump curve, fractional precision, absent and invalid mints", async () => {
  const buf = Buffer.alloc(180);
  buf[44] = 6;
  buf[45] = 1;
  buf[165] = 1;
  buf.writeBigUInt64LE(1000000000000000n, 36);
  let owner: string = TOKEN_2022_PROGRAM;
  let length = 180,
    missing = false;
  const rpc = new CustodyRpc("https://example.invalid", async (_url, opts) => {
    const r = JSON.parse(String(opts?.body));
    assert.equal(r.method, "getMultipleAccounts");
    assert.equal(r.params[1].commitment, "confirmed");
    return Response.json({
      result: {
        value: [
          missing
            ? null
            : { data: [buf.subarray(0, length).toString("base64"), "base64"], owner, executable: false },
          { owner: pumpProgram, executable: false },
        ],
      },
    });
  });
  assert.deepEqual(await inspectMint(rpc, mint, "25000"), config);
  owner = TOKEN_PROGRAM;
  length = 82;
  assert.deepEqual(await inspectMint(rpc, mint, "25000"), config);
  length = 165;
  await assert.rejects(inspectMint(rpc, mint, "25000"), /malformed/);
  length = 82;
  owner = "invalid";
  await assert.rejects(inspectMint(rpc, mint, "25000"), /not a Solana/);
  owner = TOKEN_PROGRAM;
  buf[45] = 0;
  await assert.rejects(inspectMint(rpc, mint, "25000"), /malformed/);
  missing = true;
  assert.equal(await inspectMint(rpc, mint, "25000"), null);
});
test("Running service hot loads config and rechecks finalized balances on each quote", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omnibus-config-"));
  const ledger = new CustodyLedger(":memory:");
  const file = join(dir, "holder.json");
  let amount = "24999999999";
  const rpc = new CustodyRpc("https://example.invalid", async (_url, opts) => {
    const r = JSON.parse(String(opts?.body));
    assert.equal(r.params[2].commitment, "finalized");
    assert.equal(r.params[1].mint, mint);
    return Response.json({
      result: {
        value: [{ account: { data: { parsed: { info: { owner: wallet, mint, tokenAmount: { amount } } } } } }],
      },
    });
  });
  const sol = {
    rpc,
    treasuryToken: user,
    state: async () => ({ reserve: 0n, liabilities: 0n, slot: 101, payerLamports: 0n }),
  };
  try {
    const service = configuredBitcoin(ledger, sol, { CUSTODY_BITCOIN_V1: "1", HOLDER_CONFIG_FILE: file })!;
    ledger.ensure(user);
    ledger.db.prepare("INSERT INTO holder_links VALUES (?,?)").run(user, wallet);
    assert.equal(service.state(user).mint, null);
    writeFileSync(file + ".new", JSON.stringify(config));
    renameSync(file + ".new", file);
    assert.equal(service.state(user).mint, mint);
    assert.equal(publicTier(service.cfg.token)?.decimals, 6);
    assert.equal(await service.holder(user), false);
    amount = "25000000000";
    assert.equal(await service.holder(user), true);
    amount = "0";
    assert.equal(await service.holder(user), false);
    writeFileSync(file, "null");
    assert.equal(service.state(user).mint, null);
  } finally {
    ledger.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("Only recent, synced BTC observer data can enter a daily report", async () => {
  let time = 1000000;
  const ledger = new CustodyLedger(":memory:", () => time);
  new CustodyBills(ledger, false);
  const dir = mkdtempSync(join(tmpdir(), "omnibus-obs-"));
  const file = join(dir, "status");
  const seed = join(dir, "seed");
  writeFileSync(seed, Buffer.alloc(32, 2));
  const sol = {
    rpc: new CustodyRpc("https://example.invalid"),
    treasuryToken: user,
    state: async () => ({ reserve: 0n, liabilities: 0n, slot: 109, payerLamports: 0n }),
  };
  try {
    const service = configuredBitcoin(ledger, sol, {
      CUSTODY_BITCOIN_V1: "1",
      BTC_OBSERVER: file,
      RESERVE_SIGNING_FILE: seed,
    })!;
    assert.equal(service.enabled, false);
    for (const [ts, synced, expected] of [
      [0, true, null],
      [1, false, null],
      [2, true, "30000"],
    ] as const) {
      time += 86400;
      writeFileSync(
        file,
        JSON.stringify({
          at: ts === 0 ? time - 200 : time,
          btc: { synced, height: 900001, identity: "02" + "e".repeat(64), balance: "30000" },
        }),
      );
      await service.tick();
      assert.equal(service.reports!.latest()!.report.body.BTC.reserve, expected);
    }
  } finally {
    ledger.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
