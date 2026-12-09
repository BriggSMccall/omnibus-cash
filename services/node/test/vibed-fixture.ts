import assert from "node:assert/strict";
import { VibedOnline } from "../src/custody/vibed.ts";
import type { CustodyLedger } from "../src/custody/ledger.ts";
export function fakeVibed(ledger: CustodyLedger) {
  const id = "card_test_online_fixture";
  const state = {
    ref: "",
    balance: 1000,
    issued: 0,
    loads: 0,
    active: false,
    frozen: false,
    pending: false,
    lostIssue: false,
    lostLoad: false,
    refused: false,
    failLoad: false,
    duplicate: false,
    wrongAmount: false,
    failed: false,
    refunded: false,
    wrongRef: false,
    wrongPrice: false,
    wrongMode: false,
    controls: 0,
    initial: 0,
    asOf: "",
    pendingLoad: false,
    oldTransaction: false,
    extraCent: false,
    wrongDebit: false,
    finalBalance: 10,
    topups: [] as Record<string, unknown>[],
    staleActivity: false,
  };
  const card = () => ({
    id,
    type: "online",
    client_ref: state.wrongRef ? "wrong" : state.ref,
    status: state.failed ? "failed" : state.frozen ? "frozen" : "active",
    frozen: state.frozen,
    last4: "4242",
    balance_usd: state.active
      ? state.wrongAmount
        ? 7
        : state.extraCent
          ? 10.01
          : state.finalBalance
      : state.initial,
    balance_as_of: state.asOf || undefined,
    activation_pending: state.pending,
  });
  const reply = (data: object, status = 200) =>
    Response.json({ ...data, livemode: state.wrongMode }, { status });
  const seen = new Set<string>();
  const transport: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.origin, "https://vibed.cards");
    assert.equal(init?.redirect, "error");
    const path = u.pathname.slice("/api/v1".length);
    const headers = new Headers(init?.headers);
    if (path === "/pricing") {
      assert.equal(headers.has("Authorization"), false);
      return Response.json({
        currency: "USD",
        online_card: {
          card_issue_usd: state.wrongPrice ? 10.55 : 10.05,
          topup_min_usd: 5,
          topup_fixed_fee_usd: 0.1,
          topup_fee_percent: 3.8,
        },
      });
    }
    assert.ok(headers.get("Authorization")?.startsWith("Bearer vbd_test_"));
    if (init?.method === "POST") {
      const op = headers.get("Idempotency-Key");
      assert.ok(op && !seen.has(op));
      seen.add(op);
      const body = JSON.parse(String(init.body));
      if (path === "/cards") {
        state.issued++;
        state.ref = body.client_ref;
        assert.deepEqual(body, { type: "online", client_ref: state.ref });
        if (state.refused) return reply({ error: "ISSUE_FAILED" }, 502);
        if (state.lostIssue) throw Error("Lost response");
        return reply({ card: card(), charged_usd: 10.05 }, 201);
      }
      if (path === "/cards/" + id + "/topup") {
        state.loads++;
        assert.deepEqual(body, { amount: 10 });
        if (state.failLoad) return reply({ error: "TOPUP_FAILED" }, 502);
        state.active = true;
        if (state.lostLoad) throw Error("Lost response");
        return reply({ status: "processing", charged_usd: 10.48, card_id: id, amount_usd: 10 }, 202);
      }
      if (path === "/cards/" + id + "/freeze" || path === "/cards/" + id + "/unfreeze") {
        state.controls++;
        state.frozen = path.endsWith("/freeze");
        return reply(card());
      }
    } else {
      if (path === "/balance") return reply({ balance_usd: state.balance });
      if (path === "/cards") {
        assert.equal(u.searchParams.get("client_ref"), state.ref);
        return reply({ data: state.duplicate ? [card(), card()] : [card()] });
      }
      if (path === "/ledger") {
        const item = { card_id: id, client_ref: state.ref, status: "done" };
        const data = [{ ...item, type: "card_issue", amount_usd: -10.05 }];
        if (state.active || state.pendingLoad)
          data.push({
            ...item,
            type: "card_topup",
            amount_usd: state.wrongDebit ? -10.49 : -10.48,
            status: state.pendingLoad ? "processing" : "done",
          });
        if (state.refunded) data.push({ ...item, type: "refund", amount_usd: state.active ? 20.53 : 10.05 });
        return reply({ data });
      }
      if (path === "/cards/" + id)
        return reply(
          u.searchParams.get("reveal") === "true"
            ? { ...card(), expiry: "12/30", number: "4242424242424242", cvv: "123" }
            : card(),
        );
      if (path === "/cards/" + id + "/codes")
        return reply({
          codes: [
            { kind: "payment_3ds", code: "565656", received_at: new Date(ledger.now() * 1000).toISOString() },
            {
              kind: "payment_3ds",
              code: "989898",
              received_at: new Date((ledger.now() - 1900) * 1000).toISOString(),
            },
          ],
        });
      if (path === "/cards/" + id + "/transactions")
        return reply({
          data: state.active ? state.topups : state.oldTransaction ? [{ type: "payment" }] : [],
          stale: state.staleActivity,
        });
    }
    throw Error("Unexpected endpoint");
  };
  const connect = () => new VibedOnline(ledger, "vbd_test_" + "x".repeat(32), "test", transport);
  return { state, connect };
}
