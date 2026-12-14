import { executionDay, exchangeDay, instantMs } from './executionAttribution';
import { tradeEvidence, type TradeFill, type TradeSide } from './tradeEvidence';

interface Exit extends TradeFill { instantUtc?: string; commissionCents?: number; exchangeFeeCents?: number }
export interface Realization { instant: number; day: string; grossCents:number; netCents:number|null }

/** A calculated partial close needs dated entries from a supported trading session. */
export function verifiedPartialEntries(contract: string | null, entries: unknown): boolean {
  return Array.isArray(entries) && entries.length > 0 && entries.every(fill => {
    const at = instantMs(fill?.instantUtc);
    return at !== null && executionDay(contract, fill.contract === undefined ? contract : fill.contract, at) !== null;
  });
}

// No pro-rata fee allocation. Only itemized execution costs or verified zero whole-trade
// costs can establish daily net. Entry lots stay FIFO, in the order used by tradeEvidence.
export function partialRealizations(contract:string,side:TradeSide,entries:TradeFill[],exits:Exit[],
    finalClose:number,commission:number|null,exchangeFee:number|null,reportedGross:unknown,reportedNet:unknown):Realization[]|null {
  if (!Array.isArray(entries) || !entries.length || !Array.isArray(exits) || exits.length < 2 ||
      !['long','short'].includes(side) || ![...entries,...exits].every(f=>f && Number.isSafeInteger(f.quantity) && f.quantity>0)) return null;
  const observed = entries.map(fill => ({fill, at:instantMs(fill.instantUtc)}));
  if (!verifiedPartialEntries(contract, entries)) return null;
  observed.sort((a,b) => a.at! - b.at!);
  // Different prices at the same instant have no provable FIFO order.
  if (observed.some((entry,i) => i > 0 && entry.at === observed[i-1].at &&
      entry.fill.price !== observed[i-1].fill.price)) return null;
  entries = observed.map(entry => entry.fill);
  const cost = (key:'commissionCents'|'exchangeFeeCents', total:number|null) => {
    if (total === 0 && exits.every(f=>f[key] == null || f[key]===0)) return exits.map(()=>0);
    if (total == null || !Number.isSafeInteger(total) || total < 0 || !exits.every(f=>Number.isSafeInteger(f[key]) && f[key]!>=0)) return null;
    return exits.reduce((n,f)=>n+BigInt(f[key]!),0n)===BigInt(total) ? exits.map(f=>f[key]!) : null;
  };
  const fees=cost('commissionCents',commission),exchange=cost('exchangeFeeCents',exchangeFee);
  let i=0,remaining=entries[0].quantity,last=-Infinity;
  const result:Realization[]=[];
  for (const [j,exit] of exits.entries()) {
    const instant=instantMs(exit.instantUtc);
    if (instant===null || instant < last || instant>finalClose) return null;
    const day=exchangeDay(contract,instant);
    if (!day) return null;
    const lots:TradeFill[]=[];
    let left=exit.quantity;
    while (left>0 && i<entries.length) {
      if (observed[i].at! > instant) return null;
      const take=Math.min(left,remaining);
      lots.push({...entries[i],quantity:take});left-=take;remaining-=take;
      if (!remaining) remaining=entries[++i]?.quantity ?? 0;
    }
    if (left) return null;
    const e=tradeEvidence(contract,side,lots,[exit],[],fees?.[j],exchange?.[j]);
    if (e.grossCents===null) return null;
    result.push({instant,day,grossCents:e.grossCents,netCents:e.netCents});last=instant;
  }
  if (i!==entries.length || last!==finalClose || !Number.isSafeInteger(reportedGross) ||
      result.reduce((n,x)=>n+BigInt(x.grossCents),0n)!==BigInt(reportedGross as number)) return null;
  if (result.every(x=>x.netCents!==null) && (!Number.isSafeInteger(reportedNet) ||
      result.reduce((n,x)=>n+BigInt(x.netCents!),0n)!==BigInt(reportedNet as number))) return null;
  return result;
}
