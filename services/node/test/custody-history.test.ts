import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveKeys } from "../../../packages/sdk/src/keys.ts";
import { custodyRequest } from "../../../packages/sdk/src/custodial.ts";
import { CustodyLedger } from "../src/custody/ledger.ts";
const alice=deriveKeys(new Uint8Array(32).fill(81)),bob=deriveKeys(new Uint8Array(32).fill(82));
const req=(fields:Record<string,unknown>={},who=alice)=>custodyRequest(who,"history",fields,1000);
test("history reads only the signed owner, paginates beyond 100 without duplicates during new inserts, never mutates",()=>{
 const l=new CustodyLedger(":memory:",()=>1000);
 try {
  assert.deepEqual(l.history(req()).entries,[]);assert.equal(l.db.prepare("SELECT count(*) n FROM custody_accounts").get()!.n,0);
  l.ensure(alice.controller);l.ensure(bob.controller);
  for(let i=0;i<125;i++)l.entry(`operation-${i}`,alice.controller,"sent",-1234567n,"alex.strt");
  l.entry("foreign",bob.controller,"received",1n,"private.strt");
  const balances=l.liabilities(),requests=l.db.prepare("SELECT count(*) n FROM custody_requests").get()!.n;
  const a=l.history(l.authenticate(req(),"history"));assert.equal(a.entries.length,50);assert.equal(a.entries[0].id,"operation-124");
  l.entry("new-after-first-page",alice.controller,"sent",-1n,"alex.strt");
  const b=l.history(req({cursor:a.nextCursor})),c=l.history(req({cursor:b.nextCursor}));
  assert.equal(b.entries.length,50);assert.equal(c.entries.length,25);assert.equal(c.nextCursor,null);
  const ids=[...a.entries,...b.entries,...c.entries].map(e=>e.id);assert.equal(new Set(ids).size,125);assert.ok(!ids.includes("foreign"));assert.ok(!ids.includes("new-after-first-page"));
  assert.equal(l.liabilities(),balances);assert.equal(l.db.prepare("SELECT count(*) n FROM custody_requests").get()!.n,requests);
  assert.throws(()=>l.authenticate({...req(),key:bob.controller},"history"),/signature/);
  assert.throws(()=>l.authenticate(custodyRequest(alice,"account",{},1000),"history"),/signature/);
  assert.throws(()=>l.history(custodyRequest(alice,"history",{},1)),/expired/);
 }finally{l.db.close();}
});
test("history filters escape SQL-like input and return complete old withdrawal references and actual status",()=>{
 const l=new CustodyLedger(":memory:",()=>1000);
 try {
  l.ensure(alice.controller);l.change(alice.controller,5000000n,0n);
  const r=custodyRequest(alice,"withdraw",{amount:"2000000",recipient:bob.controller},1000),w=l.withdraw(r,()=>{},[]);
  l.db.prepare("UPDATE custody_withdrawals SET signature=? WHERE id=?").run("2".repeat(88),w.id);l.finish(w.id,true);
  for(let i=0;i<25;i++)l.db.prepare("INSERT INTO custody_withdrawals(id,owner,amount,recipient,at) VALUES (?,?,?,?,?)").run(`later-${i}`,alice.controller,"1000000",alice.controller,1000);
  const list=l.history(req({kind:"withdrawal",query:bob.controller,from:999,until:1001}));
  assert.equal(list.entries.length,2);
  for(const e of list.entries){assert.equal(e.operationAmount,"2000000");assert.equal(e.recipient,bob.controller);assert.equal(e.signature,"2".repeat(88));assert.equal(e.status,"completed");}
  assert.equal(list.entries[0].amount,"0");assert.equal(l.history(req({kind:"transfer"})).entries.length,0);
  assert.equal(l.history(req({query:"%"})).entries.length,0);assert.equal(l.history(req({query:"' OR 1=1 --"})).entries.length,0);
  assert.equal(l.history(req({until:1000})).entries.length,0);
  for(const fields of [{cursor:"0"},{cursor:"1; DROP TABLE custody_entries"},{cursor:"9999999999999999"},{from:1.2},{from:5,until:4},{query:"x".repeat(129)},{kind:"unknown"},{owner:bob.controller}])assert.throws(()=>l.history(req(fields)),/Invalid history/);
 }finally{l.db.close();}
});
