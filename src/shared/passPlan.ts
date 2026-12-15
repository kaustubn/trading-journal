import { instrumentSpec } from './financialEngine';
import { Costs, fillCostUsd } from './sizeLab';

type PlanInput = {contract: 'NQ' | 'MNQ'; quantity: number; stop: number; target: number; costs: Costs};

export function passPlan({contract, quantity, stop, target, costs}: PlanInput) {
  const spec = instrumentSpec(contract);
  if (!spec || !Number.isSafeInteger(quantity) || quantity < 1 ||
      ![stop, target].every(p => Number.isFinite(p) && p > 0 && Number.isSafeInteger(p / spec.tickSize)) ||
      ![costs.commission, costs.slipEntry ?? costs.slipPts ?? 0, costs.slipExit ?? 0].every(v => Number.isFinite(v) && v >= 0)) return null;
  const planned = quantity * stop * spec.pointValue;
  const cost = fillCostUsd(contract, quantity, costs, false);
  const risk = planned + cost;
  const reward = quantity * target * spec.pointValue - fillCostUsd(contract, quantity, costs, true);
  if (![planned, cost, risk, reward].every(v => Number.isSafeInteger(Math.round(v * 100)))) return null;
  return {stopTicks: stop / spec.tickSize, targetTicks: target / spec.tickSize, planned, risk, reward,
    ratio: reward / risk, commission: quantity * costs.commission, slippage: cost - quantity * costs.commission};
}
