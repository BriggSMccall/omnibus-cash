// Synthetic provider responses exercise the adapter without sending requests to an issuer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Buvei, diagnosticOf, refused } from "../src/buvei.ts";
import { safeIssuerDetail } from "../src/issuer-diagnostic.ts";

const money = (amount: number) => ({ amount, currency: "USD" });
const ok = (result: unknown) => Response.json({ code: 200, success: true, result });
const PROGRAM = {
  providerId: "v_7a3483",
  currency: "USD",
  bankArea: "SG",
  support: "NO",
  supportPin: false,
  viewControl: "VIEWABLE",
  minAmount: money(500),
  feeConfig: { newCardFee: money(1000), topupFeeRate: 0.025 },
};

test("capacity reads the account, the program and a quote for the chosen opening balance", async () => {
  const seen: unknown[] = [];
  const buvei = new Buvei("Bearer fixture", async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.equal((init!.headers as Record<string, string>).authorization, "bearer fixture");
    if (path.endsWith("/price")) {
      seen.push(JSON.parse(init!.body as string));
      const opening = (seen.at(-1) as { amount: number }).amount;
      return ok({
        totalRecharge: money(opening),
        totalIssuingCardFee: money(1000),
        totalRechargeFee: money(Math.ceil(opening * 0.025)),
        totalDiscountAmount: money(0),
        totalCostMoney: money(opening + 1000 + Math.ceil(opening * 0.025)),
      });
    }
    if (path.endsWith("getAuth"))
      return ok({
        overview: {
          availableBalance: 8353,
          cardConfig: { remainCardCount: 13 },
          payCodeStatus: { status: "PASS" },
        },
      });
    return ok([PROGRAM]);
  });
  assert.deepEqual(await buvei.capacity("v_7a3483", 1000), {
    balanceCents: 8353,
    slots: 13,
    costCents: 2025,
    authorized: true,
    minCents: 500,
    topupFeeRate: 0.025,
  });
  assert.equal((await buvei.capacity("v_7a3483", 5000)).costCents, 6125);
  assert.deepEqual(seen[0], { number: 1, providerId: "v_7a3483", amount: 1000 });
  await assert.rejects(buvei.capacity("v_other", 1000), /unavailable/);
});

test("a program that starts asking for more, or a quote that does not add up, pauses cards", async () => {
  const reply = (program: object, cost: number) =>
    new Buvei("t", async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/price"))
        return ok({
          totalRecharge: money(1000),
          totalIssuingCardFee: money(1000),
          totalRechargeFee: money(25),
          totalDiscountAmount: money(0),
          totalCostMoney: money(cost),
        });
      if (path.endsWith("getAuth"))
        return ok({
          overview: {
            availableBalance: 8353,
            cardConfig: { remainCardCount: 13 },
            payCodeStatus: { status: "INIT" },
          },
        });
      return ok([program]);
    });
  await assert.rejects(
    reply({ ...PROGRAM, supportPin: true }, 2025).capacity("v_7a3483", 1000),
    /asks for more details/,
  );
  await assert.rejects(reply(PROGRAM, 1999).capacity("v_7a3483", 1000), /does not add up/);
  assert.equal((await reply(PROGRAM, 2025).capacity("v_7a3483", 1000)).authorized, false);
});

test("issuance is one POST with the order's tag and opening balance; a lost reply is not retried", async () => {
  let calls = 0;
  const buvei = new Buvei("fixture", async (url, init) => {
    calls++;
    assert.equal(String(url), "https://api.buvei.com/v1/b/card/issuing");
    assert.deepEqual(JSON.parse(init!.body as string), {
      number: 1,
      firstName: "Alex",
      lastName: "Smith",
      amount: 2500,
      providerId: "v_7a3483",
      tags: ["OMN0000000000000001"],
    });
    throw new Error("timeout");
  });
  const d = await buvei.issue("v_7a3483", "OMN0000000000000001", "Alex", "Smith", 2500);
  assert.equal(d.category, "transport");
  assert.equal(refused(d), false, "a lost reply is not a no");
  assert.equal(calls, 1);
});

test("what an issuer reply says is kept as bounded metadata, never the reply", () => {
  for (const body of [
    { success: true, result: null },
    { success: true, code: "200", result: true },
    { result: true },
    { code: 200, success: true, result: true },
  ]) {
    assert.equal(diagnosticOf(200, JSON.stringify(body)).category, "accepted");
  }
  const cases = [
    [200, { success: false, code: 400, message: "Bad parameter" }, "provider_rejected", null],
    [200, { success: false, code: 403, message: "Forbidden" }, "provider_rejected", "authorization"],
    [200, { success: true, result: false, extra: { status: "INIT" } }, "provider_rejected", "authorization"],
    [403, { message: "Forbidden" }, "http_rejected", "authorization"],
    [200, {}, "unexpected_reply", null],
  ] as const;
  for (const [status, body, category, hint] of cases) {
    const d = diagnosticOf(
      status,
      JSON.stringify({ ...body, number: "4242424242424242", cvv: "123", token: "secret-token" }),
    );
    assert.equal(d.category, category);
    assert.equal(d.hint, hint);
    assert.doesNotMatch(JSON.stringify(d), /4242424242424242|123|secret-token/);
  }
});

test("issuer errors use fixed labels, never free text, contact data or arbitrary codes", () => {
  const detail = safeIssuerDetail(
    diagnosticOf(
      200,
      JSON.stringify({
        success: false,
        code: 401,
        message: "Payment authorization expired",
        extra: { status: "INIT", contact: "DO_NOT_SAVE" },
      }),
    ),
  );
  assert.equal(detail.hint, "authorization");
  assert.ok(detail.signals.includes("verification"));
  assert.ok(
    safeIssuerDetail(
      diagnosticOf(200, JSON.stringify({ success: false, code: 400, errors: { firstName: "Too long" } })),
    ).signals.includes("length"),
  );
  assert.deepEqual(
    safeIssuerDetail({
      httpStatus: 200,
      code: "SECRETVALUE",
      hint: "sensitive",
      signals: ["mobile", "123456", "PAYMENT_TOKEN"],
    }),
    { http: 200, code: null, hint: null, signals: ["mobile"] },
  );
  assert.deepEqual(
    safeIssuerDetail(diagnosticOf(200, '{"success":false,"code":5401000000001000,"message":"unknown"}'))
      .signals,
    [],
  );
  assert.equal(safeIssuerDetail(diagnosticOf(200, '{"success":false,"code":5401000000001000}')).code, null);
  assert.ok(!JSON.stringify(detail).includes("DO_NOT_SAVE"));
});
test("the card list keeps no card number, CVV or contact", async () => {
  const buvei = new Buvei("session-token", async (url) => {
    assert.equal(String(url), "https://api.buvei.com/v1/b/card/page?current=1&size=100");
    return ok({
      current: 1,
      size: 100,
      total: 1,
      data: [
        {
          cardId: "card_1",
          status: "ENABLE",
          balance: 1000,
          last4: "1234",
          tags: ["OMN1"],
          number: "never-export-pan",
          cvv: "never-export-cvv",
          email: "private",
        },
      ],
    });
  });
  const cards = await buvei.cards();
  assert.deepEqual(cards, [
    { id: "card_1", status: "ENABLE", balanceCents: 1000, last4: "1234", tags: ["OMN1"] },
  ]);
  assert.doesNotMatch(JSON.stringify(cards), /never-export|private|session-token/);
});

test("history pages through, keeps only the card's own rows, and shows pending holds", async () => {
  let pages = 0;
  const buvei = new Buvei("t", async (url) => {
    const current = Number(new URL(String(url)).searchParams.get("current"));
    pages++;
    return ok({
      current,
      size: 1,
      total: 3,
      data: [
        current === 1
          ? {
              cardId: "another",
              transactionId: "x",
              status: "COMPLETE",
              settleAmount: 1,
              settleTime: 1,
              fee: 0,
            }
          : current === 2
            ? {
                cardId: "card_1",
                transactionId: "p2",
                status: "COMPLETE",
                settleAmount: 668,
                settleCurrency: "USD",
                settleTime: 1790000000000,
                fee: 25,
                desc: "Shop",
              }
            : {
                cardId: "card_1",
                transactionId: "p3",
                status: "PENDING",
                settleAmount: null,
                settleCurrency: null,
                settleTime: null,
                authAmount: 1223,
                authCurrency: "USD",
                authTime: 1790681708000,
                merchantName: "Telegram",
                fee: 25,
              },
      ],
    });
  });
  const rows = await buvei.purchases("card_1");
  assert.equal(pages, 3);
  assert.deepEqual(rows, [
    {
      id: "p2",
      cardId: "card_1",
      status: "COMPLETE",
      merchant: "Shop",
      amountCents: 668,
      currency: "USD",
      feeCents: 25,
      at: 1790000000000,
    },
    {
      id: "p3",
      cardId: "card_1",
      status: "PENDING",
      merchant: "Telegram",
      amountCents: 1223,
      currency: "USD",
      feeCents: 25,
      at: 1790681708000,
    },
  ]);
});

test("details must belong to the card; freezing is the dashboard's own call", async () => {
  const sent: { url: string; body: unknown }[] = [];
  const buvei = new Buvei("t", async (url, init) => {
    if (init?.method === "POST") {
      sent.push({ url: String(url), body: JSON.parse(init.body as string) });
      return Response.json({ code: 200, success: true, result: true });
    }
    return ok({ number: "4242 4242 4242 4242", cvv: "123", expMonth: 11, expYear: 2030 });
  });
  assert.deepEqual(await buvei.details("card_1", "4242"), {
    number: "4242424242424242",
    cvv: "123",
    month: "11",
    year: "2030",
  });
  await assert.rejects(buvei.details("card_1", "0000"), /unavailable/);
  await buvei.lock("card_1", true);
  await buvei.lock("card_1", false);
  assert.deepEqual(sent, [
    { url: "https://api.buvei.com/v1/b/card/lock", body: { cardId: "card_1" } },
    { url: "https://api.buvei.com/v1/b/card/unlock", body: { cardId: "card_1" } },
  ]);
});

test("an expired session fails closed and never echoes the token", async () => {
  const token = "private-test-token";
  const buvei = new Buvei(token, async () => new Response(JSON.stringify({ message: token }), { status: 401 }));
  await assert.rejects(
    buvei.ping(),
    (err: Error) => /card service connection has expired/.test(err.message) && !err.message.includes(token),
  );
  assert.equal(new Buvei("").configured, false);
});

test("expired dashboard sessions have a specific unavailable state, including HTTP 200 with code 401", async () => {
  for (const response of [
    () => new Response("", { status: 401 }),
    () => Response.json({ success: false, code: 401, result: null }),
    () => Response.json({ success: false, code: "401", result: null }),
  ]) {
    const issuer = new Buvei("fixture", async () => response());
    await assert.rejects(issuer.ping(), /card service connection has expired/);
  }
});

// Sanitized shapes verified against the live dashboard on 2026-11-26. No card purchase.
const gbpMoney = (amount: number) => ({ amount, currency: "GBP" });
const GBP_PROGRAM = {
  providerId: "v_33afb0",
  currency: "GBP",
  bankArea: "GB",
  support: "PHONE_3DS",
  supportPin: false,
  addressRequired: false,
  fixHolderName: false,
  viewControl: "VIEWABLE",
  minAmount: gbpMoney(1000),
  feeConfig: { newCardFee: gbpMoney(800), topupFeeRate: 0.025 },
};
function gbpIssuer(overrides: { overview?: object; quote?: object; program?: object; fx?: object } = {}) {
  const paths: string[] = [];
  const issuer = new Buvei("private-test-session", async (url, init) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (path.endsWith("/exchange/quote")) {
      assert.deepEqual(JSON.parse(String(init!.body)), {
        sellCurrency: "USD",
        buyCurrency: "GBP",
        buyAmount: 1825,
      });
      return ok({
        sellCurrency: "USD",
        buyCurrency: "GBP",
        sellAmount: 2404,
        buyAmount: 1825,
        rate: 0.75932779,
        expireAt: Date.now() + 60000,
        ...overrides.fx,
      });
    }
    if (path.endsWith("/price")) {
      assert.deepEqual(JSON.parse(String(init!.body)), { number: 1, providerId: "v_33afb0", amount: 1000 });
      return ok({
        totalRecharge: gbpMoney(1000),
        totalIssuingCardFee: gbpMoney(800),
        totalRechargeFee: gbpMoney(25),
        totalDiscountAmount: gbpMoney(0),
        totalCostMoney: gbpMoney(1825),
        ...overrides.quote,
      });
    }
    if (path.endsWith("getAuth"))
      return ok({
        overview: {
          availableBalance: 4869,
          gbpAvailableBalance: 0,
          wallets: [
            { currency: "USD", availableBalance: 4869 },
            { currency: "GBP", availableBalance: 0 },
          ],
          cardConfig: { remainCardCount: 10 },
          payCodeStatus: { status: "PASS" },
          ...overrides.overview,
        },
      });
    assert.ok(path.endsWith("/provider/list"), "Only observed, read-only endpoints are allowed");
    return ok([{ ...GBP_PROGRAM, ...overrides.program }]);
  });
  return { issuer, paths };
}
test("GBP quote uses its own wallet and never treats pounds as a USDC price", async () => {
  const { issuer, paths } = gbpIssuer();
  assert.deepEqual(await issuer.nativeQuote("v_33afb0", 1000), {
    provider: "v_33afb0",
    currency: "GBP",
    bankArea: "GB",
    phone3ds: true,
    balanceCents: 0,
    slots: 10,
    authorized: true,
    minCents: 1000,
    openingCents: 1000,
    issuanceCents: 800,
    fundingCents: 25,
    discountCents: 0,
    costCents: 1825,
    topupFeeRate: 0.025,
  });
  const c = await issuer.capacity("v_33afb0", 1000);
  assert.equal(c.costCents, 2404);
  assert.equal(c.nativeCostCents, 1825);
  assert.equal(c.cardCurrency, "GBP");
  assert.equal(c.balanceCents, 0);
  assert.ok(
    paths.every((p) => !p.endsWith("/issuing")),
    "A quote must never issue a card",
  );
});
test("GBP mixed currencies, missing wallet, inconsistent balances and quote arithmetic fail closed", async () => {
  for (const overrides of [
    { quote: { totalCostMoney: money(1825) } },
    { quote: { totalCostMoney: gbpMoney(1800) } },
    { quote: { totalRechargeFee: gbpMoney(Number.MAX_SAFE_INTEGER) } },
    { overview: { gbpAvailableBalance: undefined } },
    { overview: { gbpAvailableBalance: 1825 } },
    { overview: { wallets: [{ currency: "USD", availableBalance: 4869 }] } },
    { program: { minAmount: money(1000) } },
    { program: { feeConfig: { newCardFee: money(800), topupFeeRate: 0.025 } } },
    { program: { feeConfig: { newCardFee: gbpMoney(800), topupFeeRate: NaN } } },
    { program: { addressRequired: true } },
    { program: { requireKycCardholder: true } },
    { program: { fixHolderName: true } },
  ])
    await assert.rejects(gbpIssuer(overrides).issuer.nativeQuote("v_33afb0", 1000));
});
test("a funded GBP wallet is still not permission to charge USDC without an FX quote", async () => {
  const { issuer } = gbpIssuer({
    overview: {
      gbpAvailableBalance: 2000,
      wallets: [
        { currency: "USD", availableBalance: 4869 },
        { currency: "GBP", availableBalance: 2000 },
      ],
    },
  });
  assert.equal((await issuer.nativeQuote("v_33afb0", 1000)).balanceCents, 2000);
  assert.equal((await issuer.capacity("v_33afb0", 1000)).costCents, 2404);
  await assert.rejects(
    gbpIssuer({ fx: { sellAmount: 1825 } }).issuer.capacity("v_33afb0", 1000),
    /does not add up/,
  );
});

test("GBP dashboard issuance combines prefix and mobile in one field and never retries", async () => {
  let calls = 0;
  const issuer = new Buvei("fixture", async (url, init) => {
    calls++;
    assert.ok(String(url).endsWith("/card/issuing"));
    assert.deepEqual(JSON.parse(String(init!.body)), {
      number: 1,
      firstName: "Alex",
      lastName: "Smith",
      amount: 1000,
      providerId: "v_33afb0",
      tags: ["tag"],
      mobile: "+447700900123",
    });
    throw Error("Lost response");
  });
  assert.throws(() => issuer.issue("v_33afb0", "tag", "Alex", "Smith", 1000), /mobile/);
  assert.throws(
    () =>
      issuer.issue("v_33afb0", "tag", "Alex", "Smith", 1000, { mobilePrefix: "+86", mobile: "12345678901" }),
    /not supported/,
  );
  assert.equal(calls, 0);
  assert.equal(
    (
      await issuer.issue("v_33afb0", "tag", "Alex", "Smith", 1000, {
        mobilePrefix: "+44",
        mobile: "7700900123",
      })
    ).category,
    "transport",
  );
  assert.equal(calls, 1);
});
test("FX quotes must match direction, exact receive amount, integer cost, rate and freshness", async () => {
  for (const fx of [
    { sellCurrency: "GBP" },
    { buyCurrency: "USD" },
    { buyAmount: 1824 },
    { sellAmount: 2403 },
    { sellAmount: 2405 },
    { sellAmount: 0 },
    { sellAmount: 2404.5 },
    { rate: 0 },
    { rate: "invalid" },
    { rate: Infinity },
    { expireAt: Date.now() - 1 },
    { expireAt: Date.now() + 3600000 },
  ]) {
    await assert.rejects(gbpIssuer({ fx }).issuer.capacity("v_33afb0", 1000));
  }
  const { issuer, paths } = gbpIssuer({ fx: { rate: "0.75932779" } });
  const c = await issuer.capacity("v_33afb0", 1000);
  assert.ok(c.quoteExpires! > Date.now() / 1000 && c.quoteExpires! <= Date.now() / 1000 + 60);
  assert.ok(paths.includes("/v1/b/exchange/quote"));
  assert.ok(!paths.some((p) => p.endsWith("/execute")));
});

test("GBP page preserves observed profile fields but no contact or full card details", async () => {
  const b = new Buvei("fixture", async () =>
    ok({
      current: 1,
      size: 100,
      total: 1,
      data: [
        {
          cardId: "gbp1",
          currency: "GBP",
          bankArea: "GB",
          support: "PHONE_3DS",
          brand: "VISA",
          status: "ENABLE",
          last4: "4242",
          balance: 1000,
          tags: ["tag"],
          mobile: "private-phone",
          number: "private-pan",
          cvv: "private-cvv",
        },
      ],
    }),
  );
  assert.deepEqual(await b.cards(), [
    {
      id: "gbp1",
      currency: "GBP",
      bankArea: "GB",
      support: "PHONE_3DS",
      brand: "VISA",
      status: "ENABLE",
      last4: "4242",
      balanceCents: 1000,
      tags: ["tag"],
    },
  ]);
});
