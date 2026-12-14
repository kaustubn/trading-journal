// Predicates for the trades alias t. Only server-written identifiers and evidence classify origin.
export const replayOriginSql = `(left(COALESCE(t.broker_trade_id, ''), 7) = 'replay_'
  OR COALESCE(t.financial_evidence->>'source', '') = 'replay')`;

export const modeledOriginSql = `(${replayOriginSql}
  OR left(COALESCE(t.broker_trade_id, ''), 3) = 'bt_'
  OR COALESCE(t.financial_evidence->>'source', '') = 'backtest'
  OR COALESCE(t.financial_evidence->>'priceBasis', '') = 'reference')`;
