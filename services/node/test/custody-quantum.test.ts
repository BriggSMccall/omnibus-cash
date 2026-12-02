import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CustodyLedger } from "../src/custody/ledger.ts";
import { Quantum } from "../src/custody/quantum.ts";
import { custodyMessage, custodyRequest } from "../../../packages/sdk/src/custodial.ts";
import { checkReceipt, deviceRequest, identity, keyPair } from "../../../packages/sdk/src/quantum.ts";
import { signReport, verifyReport, commitment, tree } from "../../../packages/sdk/src/reserves.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
function user() {
  const controllerSeed = randomBytes(32);
  return { controllerSeed, controller: base58.encode(ed25519.getPublicKey(controllerSeed)) };
}
const issuer = randomBytes(64),
  pin = identity(keyPair(issuer));
function fixture() {
  const l = new CustodyLedger(":memory:"),
    q = new Quantum(l, issuer),
    a = user(),
    b = user(),
    device = randomBytes(64),
    backup = randomBytes(64);
  l.ensure(a.controller);
  l.change(a.controller, 9000000n, 0n);
  l.register(custodyRequest(b, "register", { handle: "demo" }));
  const fields = { previous: null, next: keyPair(device), recovery: keyPair(backup) };
  const bind = deviceRequest(a, "quantum-bind", fields, device, undefined, backup);
  q.manage(l.authenticate(bind, "quantum-bind"));
  const payment = { recipient: b.controller, amount: "1000000" };
  return { l, q, a, b, device, backup, payment, bind };
}
test("Bound withdrawals require both signatures, unchanged details and a fresh unique request", () => {
  const { l, a, device, payment } = fixture();
  const spend = (r: ReturnType<typeof custodyRequest>) =>
    l.withdraw(l.authenticate(r, "withdraw"), () => {}, []);
  assert.throws(() => spend(custodyRequest(a, "withdraw", payment)), /both valid/);
  const good = deviceRequest(a, "withdraw", payment, device);
  for (const mutate of [
    (r: typeof good) => {
      r.fields.amount = "2000000";
    },
    (r: typeof good) => {
      r.fields.recipient = user().controller;
    },
    (r: typeof good) => {
      delete (r.fields.proof as Record<string, unknown>).mlDsa65;
    },
    (r: typeof good) => {
      (r.fields.proof as Record<string, unknown>).ed25519 = "";
    },
    (r: typeof good) => {
      r.at -= 128;
    },
  ]) {
    const r = structuredClone(good);
    mutate(r);
    const { sig: _, ...msg } = r;
    r.sig = base58.encode(ed25519.sign(custodyMessage(msg), a.controllerSeed));
    assert.throws(() => spend(r));
  }
  assert.equal(l.row(a.controller).reserved, "0");
  const { id } = spend(good);
  assert.equal(spend(good).id, id);
  assert.equal(l.row(a.controller).reserved, "1000000");
});
test("Freeze stops all new debits, credentials alone cannot replace a device, recovery rotates both keys", () => {
  const { l, q, a, device, backup, payment } = fixture();
  const previous = identity(keyPair(device));
  q.manage(custodyRequest(a, "quantum-freeze", { previous }));
  for (const action of [
    "withdraw",
    "transfer",
    "card-buy",
    "bitcoin-commit",
    "bill-buy",
    "card-details",
  ] as const) {
    assert.throws(() => q.authorize(deviceRequest(a, action, {}, device)), /frozen/);
  }
  const next = randomBytes(64),
    newBackup = randomBytes(64),
    fields = { previous, next: keyPair(next), recovery: keyPair(newBackup) };
  assert.throws(() => q.manage(deviceRequest(a, "quantum-bind", fields, next, undefined, newBackup)));
  assert.throws(() => q.manage(deviceRequest(a, "quantum-replace", fields, device, next, newBackup)));
  q.manage(deviceRequest(a, "quantum-replace", fields, backup, next, newBackup));
  assert.throws(() => q.authorize(deviceRequest(a, "withdraw", payment, device)));
  q.authorize(deviceRequest(a, "withdraw", payment, next));
  assert.equal(q.status(a.controller)?.frozen, false);
  assert.throws(() => q.manage(deviceRequest(a, "quantum-replace", fields, backup, next, newBackup)));
  assert.equal(l.row(a.controller).available, "9000000");
});
test("Both parties can independently export a receipt, no third party, fake recipient or fake txid", () => {
  const { l, q, a, b, device } = fixture();
  const { id } = l.transfer(deviceRequest(a, "transfer", { to: "demo", amount: "1200000" }, device));
  const receipt = (who: typeof a) =>
    q.receipt(custodyRequest(who, "quantum-receipt", { id, amount: "90000000" }));
  assert.throws(() => receipt(user()));
  for (const who of [a, b]) {
    const r = receipt(who);
    assert.equal(r.body.recipient, "demo.strt");
    assert.equal(r.body.transaction, null);
    assert.equal(r.body.amount, "1200000");
    assert.ok(checkReceipt(r, pin).valid);
    assert.throws(() => checkReceipt(r, "unknown"));
    r.body.recipient = "changed";
    assert.equal(checkReceipt(r, pin).valid, false);
  }
});
test("A reserved withdrawal has no execution receipt", () => {
  const { l, q, a, b, device, payment } = fixture();
  const { id } = l.withdraw(deviceRequest(a, "withdraw", payment, device), () => {}, []);
  const request = custodyRequest(a, "quantum-receipt", { id });
  assert.throws(() => q.receipt(request));
  l.signed(l.pending()[0], { signature: "test-solana-id", wire: "", expiry: "" });
  l.finish(id, true);
  const receipt = q.receipt(request);
  assert.equal(receipt.body.amount, "1000000");
  assert.equal(receipt.body.transaction, "test-solana-id");
  assert.equal(receipt.body.recipient, b.controller);
  assert.ok(checkReceipt(receipt, pin).valid);
});
test("Hybrid report signature and commitment cover the same snapshot, no version downgrade", () => {
  const row = { ...tree("USDC", []).root, reserve: "0", height: 1, source: "fixture" };
  const r = signReport(
    {
      version: "omnibus-reserves-v2",
      mode: "live",
      at: 99,
      BTC: row,
      USDC: row,
      exclusions: "issuer balances, Lightning liquidity, project token",
    },
    issuer,
  );
  const hash = verifyReport(r, r.publicKey, "live", pin);
  assert.throws(() => verifyReport(r, r.publicKey, "live", "bad"));
  const forged = { ...r, mlSignature: undefined };
  assert.notEqual(commitment(forged).report, hash.report);
  assert.throws(() => verifyReport(forged, r.publicKey, "live", pin));
  assert.throws(() =>
    verifyReport({ ...forged, body: { ...r.body, version: "omnibus-reserves-v1" } }, r.publicKey, "live", pin),
  );
  assert.throws(() => verifyReport({ ...r, signature: "a".repeat(128) }, r.publicKey, "live", pin));
});
