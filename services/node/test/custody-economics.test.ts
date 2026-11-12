import assert from "node:assert/strict";
import { test } from "node:test";
import { splitRevenue,lockWeight,billPrice,offeredTerm,MAX_LOCK_SECONDS } from "../src/custody/economics.ts";
test("seven revenue tracks preserve the original split and never distribute more than received",()=>{
  assert.deepEqual(splitRevenue(1000000n),{tracks:{veOMNI:350000n,depth:200000n,rail:100000n,insurance:100000n,relayers:80000n,settlers:70000n,treasury:100000n},remainder:0n});
  for(const value of [0n,1n,7n,9999n,999999999999999999999n]) {
    const r=splitRevenue(value);assert.equal(Object.values(r.tracks).reduce((a,b)=>a+b,0n)+r.remainder,value);
    assert.ok(r.remainder>=0n && r.remainder<7n);
  }
  assert.throws(()=>splitRevenue(-1n));
});
test("OMNI weight follows original lock duration, with no weight above four years",()=>{
  assert.equal(lockWeight(4000000n,1000n+MAX_LOCK_SECONDS,1000n),4000000n);
  assert.equal(lockWeight(4000000n,1000n+MAX_LOCK_SECONDS/4n,1000n),1000000n);
  assert.throws(()=>lockWeight(1n,1000n,1000n));
  assert.throws(()=>lockWeight(1n,1001n+MAX_LOCK_SECONDS,1000n));
});
test("bill terms retain the original weekly cadence and discount cannot change face",()=>{
  assert.equal(billPrice(1000000n,20000n),980000n);
  assert.throws(()=>billPrice(1n,20000n));
  assert.equal(billPrice(1000000n,0n),1000000n);
  assert.throws(()=>billPrice(1000000n,1000000n));
  assert.equal(offeredTerm(13,3n),false);assert.equal(offeredTerm(13,4n),true);
  assert.equal(offeredTerm(26,4n),false);assert.equal(offeredTerm(26,8n),true);
  assert.equal(offeredTerm(4,3n),true);assert.equal(offeredTerm(2,8n),false);
});
