// Integer arithmetic ported from protocol.rs, staking.rs and bills.rs.
// These functions do not recognize revenue, mint tokens or create account credits.
export const REVENUE_TRACKS = ["veOMNI","depth","rail","insurance","relayers","settlers","treasury"] as const;
export const REVENUE_SHARES_BPS = [3500n,2000n,1000n,1000n,800n,700n,1000n] as const;
export const MAX_LOCK_SECONDS = 4n * 365n * 86400n;
export const BILL_TERMS_WEEKS = [1,4,13,26] as const;
function nonnegative(n: bigint) { if (n < 0n) throw new RangeError("Negative monetary value"); }
/** Only call with received protocol revenue, excluding customer principal and provider costs. */
export function splitRevenue(received: bigint) {
  nonnegative(received);
  const amounts = REVENUE_SHARES_BPS.map(share=>received*share/10000n);
  return { tracks: Object.fromEntries(REVENUE_TRACKS.map((track,i)=>[track,amounts[i]])) as Record<typeof REVENUE_TRACKS[number],bigint>,
    remainder: received - amounts.reduce((a,b)=>a+b,0n) };
}
/** The original model sets weight when the lock changes; it is not a promised APR. */
export function lockWeight(shares: bigint, unlock: bigint, now: bigint) {
  nonnegative(shares);
  const duration=unlock-now;
  if(duration<=0n || duration>MAX_LOCK_SECONDS) throw new RangeError("Lock duration must be positive and at most four years");
  return shares*duration/MAX_LOCK_SECONDS;
}
export function billPrice(face: bigint, discountPPM: bigint) {
  if (face<=0n || face%1000000n!==0n) throw new RangeError("Bill face must be a positive whole USDC amount");
  if (discountPPM<0n || discountPPM>=1000000n) throw new RangeError("Invalid bill discount");
  return face/1000000n*(1000000n-discountPPM);
}
export function offeredTerm(weeks: number, epoch: bigint) {
  if(epoch<0n) throw new RangeError("Negative epoch");
  return weeks===1 || weeks===4 || (weeks===13 && epoch%4n===0n) || (weeks===26 && epoch%8n===0n);
}
