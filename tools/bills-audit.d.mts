import type { DatabaseSync } from "node:sqlite";
export function inspectBillLedger(db: DatabaseSync): {
  reserve: bigint;
  netFunding: bigint;
  ok: boolean;
  series: number;
  held: number;
};
