import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import type { CustodyLedger } from "./ledger.ts";

/** Preserve existing encrypted email recovery. Never import private-pool balances as custodial money. */
export function importRecovery(ledger:CustodyLedger,path:string|undefined) {
  if(!path || ledger.db.prepare("SELECT 1 FROM custody_meta WHERE key='email-recovery-import'").get())return;
  if(!existsSync(path))throw Error("Configured legacy recovery database is missing");
  const legacy=new DatabaseSync(path,{readOnly:true});
  try {
    if(legacy.prepare("PRAGMA integrity_check").get()!.integrity_check!=="ok")throw Error("Legacy database integrity check failed");
    const rows=legacy.prepare("SELECT email,envelope,created FROM email_vaults").all();
    ledger.atomic(()=>{
      for(const r of rows){
        const previous=ledger.db.prepare("SELECT envelope FROM email_vaults WHERE email=?").get(String(r.email));
        if(previous && previous.envelope!==r.envelope)throw Error("Conflicting email recovery envelope");
        ledger.db.prepare("INSERT OR IGNORE INTO email_vaults VALUES (?,?,?)").run(String(r.email),String(r.envelope),Number(r.created));
      }
      ledger.db.prepare("INSERT INTO custody_meta VALUES ('email-recovery-import',?)").run(JSON.stringify({count:rows.length,at:new Date().toISOString()}));
    });
  }finally{legacy.close();}
}
