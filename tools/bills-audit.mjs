// Shared read-only reconciliation for the monitor and standalone audit. Works on pre-Bills DBs.
export function inspectBillLedger(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='custody_bill_series'").get())
    return { reserve: 0n, netFunding: 0n, ok: true, series: 0, held: 0 };
  const series = db.prepare("SELECT * FROM custody_bill_series").all();
  const positions = db.prepare("SELECT * FROM custody_bill_positions").all();
  const funding = db.prepare("SELECT * FROM custody_bill_funding").all();
  const entries = db
    .prepare(
      "SELECT id,owner,kind,amount,counterparty FROM custody_entries WHERE kind IN ('bill_purchase','bill_redemption')",
    )
    .all();
  const owners = new Set(
    db
      .prepare("SELECT key FROM custody_accounts")
      .all()
      .map((a) => a.key),
  );
  let reserve = 0n,
    netFunding = 0n,
    ok = true;
  for (const s of series) {
    const ps = positions.filter((p) => p.series === s.id),
      fs = funding.filter((f) => f.series === s.id);
    const face = ps.reduce((v, p) => v + BigInt(p.face), 0n),
      paid = ps.reduce((v, p) => v + BigInt(p.price), 0n);
    const redeemed = ps.filter((p) => p.status === "redeemed").reduce((v, p) => v + BigInt(p.face), 0n);
    const f = fs.filter((x) => x.kind === "fund"),
      r = fs.filter((x) => x.kind === "release");
    const budget = (BigInt(s.capFace) / 1000000n) * BigInt(s.discountPPM),
      unsoldReward = ((BigInt(s.capFace) - face) / 1000000n) * BigInt(s.discountPPM);
    const released = r.reduce((v, x) => v + BigInt(x.amount), 0n);
    const balance = BigInt(s.balance);
    reserve += balance;
    netFunding += budget - released;
    ok &&=
      [1, 4, 13, 26].includes(s.termWeeks) &&
      Number.isSafeInteger(s.discountPPM) &&
      s.discountPPM > 0 &&
      s.discountPPM < 1000000 &&
      BigInt(s.capFace) > 0n &&
      BigInt(s.capFace) % 1000000n === 0n &&
      BigInt(s.capFace) <= 1000000000000n;
    ok &&=
      s.maturesAt === s.closesAt + s.termWeeks * 604800 &&
      s.closesAt > s.opensAt &&
      s.closesAt - s.opensAt <= 604800;
    ok &&=
      f.length === 1 &&
      f[0].track === "treasury" &&
      BigInt(f[0].amount) === budget &&
      BigInt(s.budget) === budget;
    ok &&= fs.every(
      (x) => x.track === "treasury" && ["fund", "release"].includes(x.kind) && BigInt(x.amount) >= 0n,
    );
    ok &&=
      [0, 1].includes(s.released) &&
      r.length === s.released &&
      (!s.released || (released === unsoldReward && r[0].at >= s.closesAt));
    ok &&=
      face === BigInt(s.soldFace) &&
      face <= BigInt(s.capFace) &&
      balance >= 0n &&
      balance === budget + paid - redeemed - released;
    ok &&=
      balance ===
      ps.filter((p) => p.status === "held").reduce((v, p) => v + BigInt(p.face), 0n) +
        (s.released ? 0n : unsoldReward);
    for (const p of ps) {
      const pe = entries.filter((e) => e.id === p.id),
        buy = pe.filter((e) => e.kind === "bill_purchase"),
        redeem = pe.filter((e) => e.kind === "bill_redemption");
      ok &&=
        owners.has(p.owner) &&
        ["held", "redeemed"].includes(p.status) &&
        BigInt(p.face) > 0n &&
        BigInt(p.face) % 1000000n === 0n &&
        BigInt(p.price) === (BigInt(p.face) / 1000000n) * (1000000n - BigInt(s.discountPPM));
      ok &&=
        p.at >= s.opensAt &&
        p.at < s.closesAt &&
        buy.length === 1 &&
        buy[0].owner === p.owner &&
        buy[0].counterparty === s.id &&
        BigInt(buy[0].amount) === -BigInt(p.price);
      ok &&=
        redeem.length === (p.status === "redeemed" ? 1 : 0) &&
        (p.status !== "redeemed" ||
          (p.redeemedAt >= s.maturesAt &&
            redeem[0].owner === p.owner &&
            redeem[0].counterparty === s.id &&
            BigInt(redeem[0].amount) === BigInt(p.face)));
      ok &&= p.status !== "held" || p.redeemedAt === null;
    }
  }
  ok &&=
    positions.every((p) => series.some((s) => s.id === p.series)) &&
    funding.every((f) => series.some((s) => s.id === f.series)) &&
    entries.every((e) => positions.some((p) => p.id === e.id && p.owner === e.owner));
  return {
    reserve,
    netFunding,
    ok,
    series: series.length,
    held: positions.filter((p) => p.status === "held").length,
  };
}
