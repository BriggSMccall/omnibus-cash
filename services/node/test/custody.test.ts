import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  getAddressEncoder,
  getTransactionDecoder,
  lamports,
} from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { deriveKeys } from "../../../packages/sdk/src/keys.ts";
import { custodyRequest, depositMemo } from "../../../packages/sdk/src/custodial.ts";
import { associatedTokenAddress, TOKEN_PROGRAM, USDC_MAINNET } from "../../../packages/sdk/src/program.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { CustodyRpc, CustodySettlement, MEMO_PROGRAM, verifyDeposit } from "../src/custody/chain.ts";
import type { TransactionView } from "../src/custody/chain.ts";
import { custodyRoutes } from "../src/custody/main.ts";
import { localFetch } from "../src/http.ts";
import { EmailAccess } from "../src/email.ts";
import { importRecovery } from "../src/custody/recovery.ts";
import { DatabaseSync } from "node:sqlite";

const alice = deriveKeys(new Uint8Array(32).fill(31)),
  bob = deriveKeys(new Uint8Array(32).fill(32));
const request = (
  who: typeof alice,
  action: Parameters<typeof custodyRequest>[1],
  fields: Record<string, unknown> = {},
) => custodyRequest(who, action, fields, 1000);
function fixture() {
  let now = 1000;
  const dir = mkdtempSync(join(tmpdir(), "omnibus-custody-test-")),
    path = join(dir, "accounts.sqlite");
  let l = new CustodyLedger(path, () => now);
  const credit = (n = "10000000") => {
    const d = l.deposit(request(alice, "deposit", { amount: n }), () => {});
    l.credit(request(alice, "confirm-deposit", { id: d.id, signature: d.id }), d.id, d.id);
  };
  return {
    get l() {
      return l;
    },
    credit,
    advance() {
      now += 600;
    },
    restart() {
      l.db.close();
      l = new CustodyLedger(path, () => now);
    },
    close() {
      l.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("account authorization binds action, account, fields and nonce; stale mutations cannot begin", () => {
  const f = fixture();
  try {
    const r = request(alice, "transfer", { to: "bob", amount: "1000000" });
    assert.equal(f.l.authenticate(r, "transfer").key, alice.controller);
    for (const bad of [
      { ...r, key: bob.controller },
      { ...r, fields: { to: "attacker", amount: "1000000" } },
      { ...r, action: "withdraw" },
      { ...r, extra: true },
    ])
      assert.throws(() => f.l.authenticate(bad, "transfer"));
    f.advance();
    assert.throws(() => f.l.register(request(alice, "register", { handle: "alice" })), /expired/);
    assert.equal(f.l.liabilities(), 0n);
  } finally {
    f.close();
  }
});
test("transfer is atomic, conserves liabilities and returns the same receipt after lost response, expiry and restart", () => {
  const f = fixture();
  try {
    f.l.register(request(alice, "register", { handle: "alice" }));
    f.l.register(request(bob, "register", { handle: "bob" }));
    f.credit();
    const r = request(alice, "transfer", { to: "bob.strt", amount: "3000000" }),
      first = f.l.transfer(r);
    f.restart();
    f.advance();
    assert.deepEqual(f.l.transfer(r), first);
    assert.equal(f.l.row(alice.controller).available, "7000000");
    assert.equal(f.l.row(bob.controller).available, "3000000");
    assert.equal(f.l.liabilities(), 10000000n);
  } finally {
    f.close();
  }
});
test("overspend, changed nonce content, duplicate deposit and foreign deposit claims cannot change balances", () => {
  const f = fixture();
  try {
    f.l.register(request(bob, "register", { handle: "bob" }));
    f.credit();
    const r = request(alice, "transfer", { to: "bob", amount: "1000000" });
    f.l.transfer(r);
    assert.throws(() => f.l.transfer({ ...r, fields: { to: "bob", amount: "2000000" } }), /already used/);
    assert.throws(
      () => f.l.transfer(request(alice, "transfer", { to: "bob", amount: "10000000" })),
      /Insufficient/,
    );
    const d = f.l.deposit(request(alice, "deposit", { amount: "1000000" }), () => {});
    assert.throws(() => f.l.depositOf(d.id, bob.controller), /not found/);
    f.l.credit(request(alice, "confirm-deposit", { id: d.id }), d.id, "shared-signature");
    const other = f.l.deposit(request(bob, "deposit", { amount: "1000000" }), () => {});
    assert.throws(
      () => f.l.credit(request(bob, "confirm-deposit", { id: other.id }), other.id, "shared-signature"),
      /already credited/,
    );
    assert.equal(f.l.liabilities(), 11000000n);
    assert.equal(f.l.row(bob.controller).available, "1000000");
  } finally {
    f.close();
  }
});
test("withdrawal reservations survive restart; failed finalized payout restores money once", () => {
  const f = fixture();
  try {
    f.credit();
    const r = request(alice, "withdraw", { amount: "2000000", recipient: bob.controller }),
      w = f.l.withdraw(r, () => {}, []);
    f.restart();
    assert.deepEqual(
      f.l.withdraw(r, () => {}, []),
      w,
    );
    assert.equal(f.l.row(alice.controller).available, "8000000");
    assert.equal(f.l.row(alice.controller).reserved, "2000000");
    assert.equal(f.l.liabilities(), 10000000n);
    f.l.finish(w.id, false);
    f.l.finish(w.id, false);
    assert.equal(f.l.row(alice.controller).available, "10000000");
    assert.equal(f.l.row(alice.controller).reserved, "0");
  } finally {
    f.close();
  }
});
test("deposits require the exact finalized mint, treasury, reference and net amount", () => {
  const f = fixture();
  try {
    const d = f.l.deposit(request(alice, "deposit", { amount: "1000000" }), () => {}),
      row = f.l.depositOf(d.id, alice.controller);
    const tx: TransactionView = {
      blockTime: 1000,
      transaction: {
        signatures: ["sig"],
        message: {
          accountKeys: [{ pubkey: "treasury-ata", signer: false }],
          instructions: [{ programId: MEMO_PROGRAM, parsed: depositMemo(d.id) }],
        },
      },
      meta: {
        err: null,
        preTokenBalances: [],
        postTokenBalances: [
          {
            accountIndex: 0,
            mint: USDC_MAINNET,
            owner: "treasury",
            programId: TOKEN_PROGRAM,
            uiTokenAmount: { amount: "1000000", decimals: 6 },
          },
        ],
      },
    };
    verifyDeposit(tx, row, "sig", "treasury", "treasury-ata");
    assert.throws(() => verifyDeposit(null, row, "sig", "treasury", "treasury-ata"), /not finalized/);
    for (const change of [
      (x: TransactionView) => {
        x.meta!.err = { InstructionError: 1 };
      },
      (x: TransactionView) => {
        x.meta!.postTokenBalances[0].mint = bob.controller;
      },
      (x: TransactionView) => {
        x.meta!.postTokenBalances[0].uiTokenAmount.amount = "999999";
      },
      (x: TransactionView) => {
        x.transaction.message.instructions[0].parsed = "another";
      },
      (x: TransactionView) => {
        x.transaction.message.accountKeys.push({ pubkey: "treasury", signer: true });
      },
      (x: TransactionView) => {
        x.meta!.postTokenBalances[0].programId = bob.controller;
      },
      (x: TransactionView) => {
        x.blockTime = 1;
      },
    ]) {
      const bad = structuredClone(tx);
      change(bad);
      assert.throws(() => verifyDeposit(bad, row, "sig", "treasury", "treasury-ata"));
    }
  } finally {
    f.close();
  }
});
test("treasury identity is pinned to the database", () => {
  const f = fixture();
  try {
    f.l.bindTreasury(alice.controller);
    f.restart();
    f.l.bindTreasury(alice.controller);
    assert.throws(() => f.l.bindTreasury(bob.controller), /different treasury/);
  } finally {
    f.close();
  }
});

async function settlementFixture() {
  const f = fixture();
  f.credit();
  const treasury = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(61)),
    payer = await generateKeyPairSigner(),
    recipient = await generateKeyPairSigner();
  const svm = new LiteSVM();
  svm.airdrop(payer.address, lamports(1000000000n));
  const mint = new Uint8Array(82);
  mint[44] = 6;
  mint[45] = 1;
  svm.setAccount({
    address: USDC_MAINNET,
    programAddress: TOKEN_PROGRAM,
    data: mint,
    lamports: lamports(1461600n),
    executable: false,
    space: 82n,
  });
  const token = await associatedTokenAddress(treasury.address, USDC_MAINNET, TOKEN_PROGRAM),
    to = await associatedTokenAddress(recipient.address, USDC_MAINNET, TOKEN_PROGRAM);
  const data = new Uint8Array(165);
  data.set(getAddressEncoder().encode(USDC_MAINNET));
  data.set(getAddressEncoder().encode(treasury.address), 32);
  new DataView(data.buffer).setBigUint64(64, 10000000n, true);
  data[108] = 1;
  svm.setAccount({
    address: token,
    programAddress: TOKEN_PROGRAM,
    data,
    lamports: lamports(2039280n),
    executable: false,
    space: 165n,
  });
  let lost = false,
    finalized = false,
    expired = false,
    seen = false,
    hideHistory = false,
    broadcasts = 0,
    builds = 0;
  const statuses = new Map<string, { confirmationStatus: string; err: unknown }>();
  const rpc = new CustodyRpc("http://fixture", async (_input, init) => {
    const { method, params } = JSON.parse(String(init!.body));
    let result: unknown;
    if (method === "getBalance") result = { value: 1000000000 };
    else if (method === "getAccountInfo") {
      const a = svm.getAccount(params[0]);
      result = {
        value: a.exists
          ? { owner: TOKEN_PROGRAM, data: [Buffer.from(a.data).toString("base64"), "base64"] }
          : null,
      };
    } else if (method === "getLatestBlockhash") {
      builds++;
      result = { value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 100 } };
    } else if (method === "getEpochInfo") result = { blockHeight: expired ? 101 : 1 };
    else if (method === "getSignatureStatuses")
      result = {
        value: params[0].map((sig: string) =>
          hideHistory
            ? null
            : statuses.has(sig)
              ? {
                  ...statuses.get(sig),
                  confirmationStatus: finalized ? "finalized" : seen ? "confirmed" : "processed",
                }
              : null,
        ),
      };
    else if (method === "getTransaction") result = null;
    else if (method === "sendTransaction") {
      broadcasts++;
      const tx = getTransactionDecoder().decode(Buffer.from(params[0], "base64"));
      const sent = svm.sendTransaction(tx as never);
      assert.ok(!(sent instanceof FailedTransactionMetadata), String(sent));
      const sig = f.l.pending()[0].signature!;
      statuses.set(sig, { confirmationStatus: "confirmed", err: null });
      if (lost) throw Error("Lost reply after chain acceptance");
      result = sig;
    } else throw Error(`Unexpected method ${method}`);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  const make = () => new CustodySettlement(f.l, rpc, treasury, payer, token);
  return {
    f,
    make,
    rpc,
    treasury,
    payer,
    token,
    to,
    svm,
    recipient,
    control: (v: {
      lost?: boolean;
      finalized?: boolean;
      expired?: boolean;
      seen?: boolean;
      hideHistory?: boolean;
    }) => {
      lost = v.lost ?? lost;
      finalized = v.finalized ?? finalized;
      expired = v.expired ?? expired;
      seen = v.seen ?? seen;
      hideHistory = v.hideHistory ?? hideHistory;
    },
    get broadcasts() {
      return broadcasts;
    },
    get builds() {
      return builds;
    },
  };
}
test("a real SPL withdrawal needs no Omnibus program; lost reply and restart never pay twice", async () => {
  const x = await settlementFixture();
  try {
    x.f.l.withdraw(
      request(alice, "withdraw", { amount: "2000000", recipient: x.recipient.address }),
      () => {},
      [],
    );
    x.control({ lost: true });
    await x.make().tick();
    assert.equal(x.broadcasts, 1);
    const a = x.svm.getAccount(x.to);
    assert.ok(a.exists);
    assert.equal(new DataView(new Uint8Array(a.data).buffer).getBigUint64(64, true), 2000000n);
    x.f.restart();
    x.control({ finalized: true });
    await x.make().tick();
    await x.make().tick();
    assert.equal(x.broadcasts, 1);
    assert.equal(x.builds, 1);
    assert.equal(x.f.l.liabilities(), 8000000n);
    assert.equal(x.f.l.row(alice.controller).reserved, "0");
  } finally {
    x.f.close();
  }
});
test("a previously seen withdrawal is held if history disappears after expiry", async () => {
  const x = await settlementFixture();
  try {
    x.f.l.withdraw(
      request(alice, "withdraw", { amount: "2000000", recipient: x.recipient.address }),
      () => {},
      [],
    );
    const s = x.make();
    await s.tick();
    x.control({ seen: true });
    await s.tick();
    x.f.restart();
    x.control({ expired: true, hideHistory: true });
    await x.make().tick();
    assert.equal(x.f.l.row(alice.controller).reserved, "2000000");
    assert.equal(x.broadcasts, 1);
    assert.equal(x.builds, 1);
  } finally {
    x.f.close();
  }
});
test("missing RPC history after expiry never releases a reservation or signs another payment", async () => {
  const x = await settlementFixture();
  try {
    x.f.l.withdraw(
      request(alice, "withdraw", { amount: "2000000", recipient: x.recipient.address }),
      () => {},
      [],
    );
    await x.make().tick();
    x.f.restart();
    x.control({ expired: true, hideHistory: true });
    await x.make().tick();
    await x.make().tick();
    assert.equal(x.f.l.row(alice.controller).reserved, "2000000");
    assert.equal(x.f.l.pending()[0].status, "review");
    assert.equal(x.broadcasts, 1);
    assert.equal(x.builds, 1);
    x.control({ hideHistory: false, finalized: true });
    await x.make().tick();
    assert.equal(x.f.l.row(alice.controller).reserved, "0");
    assert.equal(x.f.l.liabilities(), 8000000n);
  } finally {
    x.f.close();
  }
});
test("recovery import copies encrypted email envelopes once, never old monetary state", () => {
  const f = fixture(),
    dir = mkdtempSync(join(tmpdir(), "custody-legacy-")),
    path = join(dir, "legacy.sqlite");
  try {
    const old = new DatabaseSync(path);
    old.exec(
      "CREATE TABLE email_vaults(email TEXT PRIMARY KEY,envelope TEXT,created INTEGER);CREATE TABLE notes(value INTEGER);INSERT INTO notes VALUES (900000000);",
    );
    old.prepare("INSERT INTO email_vaults VALUES (?,?,?)").run("opaque-email-hmac", "encrypted-envelope", 1);
    old.close();
    new EmailAccess(f.l.db);
    importRecovery(f.l, path);
    importRecovery(f.l, path);
    assert.equal(f.l.db.prepare("SELECT COUNT(*) AS n FROM email_vaults").get()!.n, 1);
    assert.equal(f.l.liabilities(), 0n);
    assert.equal(f.l.db.prepare("SELECT name FROM sqlite_schema WHERE name='notes'").get(), undefined);
  } finally {
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("HTTP routes never credit caller-supplied payment data and reject impersonation", async () => {
  const x = await settlementFixture();
  try {
    const routes = custodyRoutes(x.f.l, x.make(), true).routes;
    const api = localFetch(routes);
    const call = async (path: string, body: unknown) =>
      api(`http://local/${path}`, { method: "POST", body: JSON.stringify(body) });
    const before = x.f.l.liabilities();
    const d = x.f.l.deposit(request(alice, "deposit", { amount: "1000000" }), () => {});
    const unconfirmed = await call(
      "confirm-deposit",
      request(alice, "confirm-deposit", { id: d.id, signature: "1".repeat(88), amount: "1000000000000" }),
    );
    assert.equal(unconfirmed.status, 409);
    assert.equal(x.f.l.liabilities(), before);
    const stolen = await call("account", { ...request(alice, "account"), key: bob.controller });
    assert.equal(stolen.status, 401);
    const status = (await (await api("http://local/status")).json()) as {
      mode: string;
      paymentsAvailable: boolean;
    };
    assert.equal(status.mode, "custodial");
    assert.equal(status.paymentsAvailable, true);
  } finally {
    x.f.close();
  }
});
