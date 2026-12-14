import pool from '../db';
import { executionReport, executionStatistics } from './executionReports';

export interface StrategyRule {
  id?: string;
  type: 'entry' | 'exit' | 'stop';
  condition: 'price_above' | 'price_below' | 'rsi_above' | 'rsi_below' | 'macd_cross' | 'ema_cross';
  value: number;
  timeframe?: string;
}

export interface Strategy {
  id?: number;
  user_id: number;
  name: string;
  description: string;
  rules: StrategyRule[];
  account_id: number;
  enabled: boolean;
  backtestResults?: any;
  createdAt?: string;
}

export function decodeRules(value: StrategyRule[] | string): StrategyRule[] {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export class StrategyService {
  async createStrategy(userId: number, strategy: Strategy) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const result = await client.query(
        `INSERT INTO strategies (user_id, account_id, name, description, rules, enabled)
         SELECT $1, a.id, $3, $4, $5, $6 FROM accounts a
         WHERE a.id = $2 AND a.user_id = $1 FOR SHARE OF a
         RETURNING *`,
        [
          userId,
          strategy.account_id,
          strategy.name,
          strategy.description,
          JSON.stringify(strategy.rules),
          strategy.enabled || true
        ]
      );

      await client.query('COMMIT');
      return result.rows[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateStrategy(userId: number, strategyId: number, strategy: Strategy) {
    const result = await pool.query(
      `UPDATE strategies s SET name = $1, description = $2, rules = $3, enabled = $4, updated_at = NOW()
       FROM accounts a WHERE s.id = $5 AND s.user_id = $6
         AND a.id = s.account_id AND a.user_id = s.user_id
       RETURNING s.*`,
      [strategy.name, strategy.description, JSON.stringify(strategy.rules), strategy.enabled, strategyId, userId]
    );
    return result.rows[0] ?? null;
  }

  async deleteStrategy(userId: number, strategyId: number) {
    const result = await pool.query(
      `DELETE FROM strategies s USING accounts a
       WHERE s.id = $1 AND s.user_id = $2 AND a.id = s.account_id AND a.user_id = s.user_id
       RETURNING s.id`,
      [strategyId, userId]
    );

    return result.rows.length > 0;
  }

  async getStrategies(userId: number) {
    const result = await pool.query(
      `SELECT s.* FROM strategies s JOIN accounts a ON a.id = s.account_id AND a.user_id = s.user_id
       WHERE s.user_id = $1
       ORDER BY s.created_at DESC`,
      [userId]
    );

    return result.rows.map(row => ({
      ...row,
      rules: decodeRules(row.rules)
    }));
  }

  private evaluateRules(trade: any, rules: StrategyRule[]): boolean {
    // Entry rules must be met
    const entryRules = rules.filter(r => r.type === 'entry');
    if (entryRules.length === 0) return true;

    return entryRules.every(rule => this.evaluateCondition(trade, rule));
  }

  private evaluateCondition(trade: any, rule: StrategyRule): boolean {
    switch (rule.condition) {
      case 'price_above':
        return trade.entry_price > rule.value;
      case 'price_below':
        return trade.entry_price < rule.value;
      case 'rsi_above':
        // Would need RSI calculation
        return true;
      case 'rsi_below':
        return true;
      case 'macd_cross':
        return true;
      case 'ema_cross':
        return true;
      default:
        return true;
    }
  }

  async backtestStrategy(userId: number, strategyId: number, accountId: number, fromDate: string, toDate: string) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      // The selected evaluation account can differ from the strategy's home account.
      // Pin both owners and the rules until the snapshot has been persisted.
      const authorization = await client.query(
        `SELECT s.rules FROM strategies s
         JOIN accounts home ON home.id = s.account_id AND home.user_id = s.user_id
         JOIN accounts target ON target.id = $3 AND target.user_id = s.user_id
         WHERE s.id = $1 AND s.user_id = $2
         FOR SHARE OF s, home, target`,
        [strategyId, userId, accountId]
      );
      if (!authorization.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const rules = decodeRules(authorization.rows[0].rules);
      const report = await executionReport(userId, accountId, null, client);
      const dated = report.dated.filter(row => row.trade_date >= fromDate && row.trade_date <= toDate);
      // Undated executions may belong to the window. Apply the same strategy filter,
      // then withhold totals when any matching trade cannot be assigned.
      const ids = [...new Set([...dated, ...report.unallocated].map(row => row.id))];
      const trades = await client.query(
        `SELECT t.* FROM trades t JOIN accounts a ON a.id = t.account_id
         WHERE a.id = $1 AND a.user_id = $2 AND t.id = ANY($3::int[])
         ORDER BY t.entry_time, t.id`, [accountId, userId, ids]
      );
      const matchedTrades = trades.rows.filter(trade => this.evaluateRules(trade, rules));
      const matched = new Set(matchedTrades.map(row => row.id));
      const stats = executionStatistics(dated.filter(row => matched.has(row.id)),
        new Set(report.unallocated.filter(row => matched.has(row.id)).map(row => row.id)).size);
      const result = {
        account_id: accountId,
        strategy_id: strategyId,
        from_date: fromDate,
        to_date: toDate,
        basis: 'filtered-realized-close',
        currency: stats.currency,
        complete: stats.complete,
        unallocated: stats.unallocated,
        total_trades: matchedTrades.length,
        wins: stats.wins,
        losses: stats.losses,
        win_rate: stats.win_rate === null ? null : Number.parseFloat(stats.win_rate),
        total_pnl: stats.total_pnl === null ? null : Number(stats.total_pnl),
        matched_trades: matchedTrades
      };
      await client.query(
        `INSERT INTO strategy_backtests (strategy_id, from_date, to_date, result)
         VALUES ($1, $2, $3, $4)`,
        [strategyId, fromDate, toDate, JSON.stringify(result)]
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getBacktests(userId: number, strategyId: number) {
    // Old snapshots have no evaluation account field. Release only snapshots whose
    // embedded account IDs can still be attributed to this owner. Never rewrite history.
    const history = await pool.query(
      `SELECT b.* FROM strategy_backtests b
       JOIN strategies s ON s.id = b.strategy_id
       JOIN accounts home ON home.id = s.account_id AND home.user_id = s.user_id
       WHERE s.id = $1 AND s.user_id = $2
         AND jsonb_typeof(b.result->'matched_trades') = 'array'
         AND (CASE WHEN b.result ? 'account_id' THEN EXISTS (
                SELECT 1 FROM accounts a WHERE a.user_id = $2 AND to_jsonb(a.id) = b.result->'account_id'
              ) ELSE (b.result->'matched_trades') <> '[]'::jsonb END)
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(b.result->'matched_trades') = 'array'
                  THEN b.result->'matched_trades' ELSE '[]'::jsonb END
           ) AS item(trade)
           WHERE item.trade->'account_id' IS DISTINCT FROM
                 COALESCE(b.result->'account_id', b.result->'matched_trades'->0->'account_id')
              OR NOT EXISTS (
             SELECT 1 FROM accounts a WHERE a.user_id = $2 AND to_jsonb(a.id) = item.trade->'account_id'
           )
         )
       ORDER BY b.created_at DESC, b.id DESC LIMIT 10`,
      [strategyId, userId]
    );
    return history.rows;
  }
}
