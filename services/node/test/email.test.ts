import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { EmailAccess } from "../src/email.ts";
import { localFetch } from "../src/http.ts";

const config = {
  apiKey: "test",
  from: "Omnibus <login@example.test>",
  secret: "test-secret-with-at-least-32-characters",
};
function fixture() {
  const db = new DatabaseSync(":memory:");
  let now = 1_000_000;
  let code = "",
    sent = 0;
  const service = new EmailAccess(
    db,
    config,
    async (_email, value) => {
      code = value;
      sent++;
    },
    () => now,
  );
  const f = localFetch(service.routes());
  const post = async (path: string, body: unknown) => {
    const res = await f(`http://node/auth/email/${path}`, { method: "POST", body: JSON.stringify(body) });
    return {
      status: res.status,
      body: (await res.json()) as { challenge: string; token: string | null; envelope: unknown; code?: string },
    };
  };
  return {
    db,
    service,
    post,
    code: () => code,
    sent: () => sent,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("codes are single-use, expire, and stop after five wrong guesses", async () => {
  const t = fixture();
  try {
    const first = await t.post("start", { email: "a@example.test" });
    const correct = t.code();
    const wrong = correct === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++)
      assert.equal((await t.post("verify", { challenge: first.body.challenge, code: wrong })).status, 401);
    assert.equal((await t.post("verify", { challenge: first.body.challenge, code: correct })).status, 401);
    t.advance(60_001);
    const second = await t.post("start", { email: "a@example.test" });
    const b = { challenge: second.body.challenge, code: t.code() };
    assert.equal((await t.post("verify", b)).status, 200);
    assert.equal((await t.post("verify", b)).status, 401);
    t.advance(60_001);
    const third = await t.post("start", { email: "a@example.test" });
    t.advance(600_001);
    assert.equal((await t.post("verify", { challenge: third.body.challenge, code: t.code() })).status, 401);
  } finally {
    t.db.close();
  }
});

test("email throttles survive service restart; disabled email never claims to send", async () => {
  const t = fixture();
  try {
    await t.post("start", { email: "a@example.test" });
    const restarted = new EmailAccess(
      t.db,
      config,
      async () => assert.fail("must not send"),
      () => 1_000_000,
    );
    await assert.rejects(restarted.begin({ email: "A@example.test" }, "another-client"), /Too many/);
    assert.equal(t.sent(), 1);
    const disabled = new EmailAccess(t.db);
    await assert.rejects(disabled.begin({ email: "a@example.test" }, "ip"), /not available/);
    assert.throws(() => disabled.verify({}, "ip"), /not available/);
  } finally {
    t.db.close();
  }
});
