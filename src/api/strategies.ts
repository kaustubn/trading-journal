import { Router, Request, Response } from 'express';
import pool from '../db';
import { toId } from '../security/ownership';
import { decodeRules, StrategyService } from '../services/strategyService';

const router = Router();
const strategyService = new StrategyService();

// PostgreSQL SERIAL keys are positive signed 32-bit integers.
function databaseId(value: unknown) {
  const id = toId(value);
  return id !== null && id <= 2147483647 ? id : null;
}

router.param('id', (_req, res, next, value) => {
  if (databaseId(value) === null) return res.status(400).json({ error: 'Invalid strategy id' });
  next();
});

// Create strategy
router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.userId || 0;
    const { name, description, rules } = req.body ?? {};
    const account_id = databaseId(req.body?.account_id);
    if (account_id === null) return res.status(400).json({ error: 'Invalid account id' });

    const strategy = await strategyService.createStrategy(userId, {
      user_id: userId,
      name,
      description,
      rules,
      account_id,
      enabled: true
    });

    if (!strategy) return res.status(403).json({ error: 'Access denied' });
    res.json({ data: strategy });
  } catch (error) {
    console.error('Error creating strategy:', error);
    res.status(500).json({ error: 'Failed to create strategy' });
  }
});

// Get all strategies for user
router.get('/', async (req: Request, res: Response) => {
  try {
    const userId = req.userId || 0;
    const strategies = await strategyService.getStrategies(userId);

    res.json({ data: strategies });
  } catch (error) {
    console.error('Error fetching strategies:', error);
    res.status(500).json({ error: 'Failed to fetch strategies' });
  }
});

// Get single strategy
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.userId;
    const { id } = req.params;

    const result = await pool.query(
      'SELECT s.* FROM strategies s JOIN accounts a ON a.id = s.account_id AND a.user_id = s.user_id WHERE s.id = $1 AND s.user_id = $2',
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Strategy not found' });
    }

    const strategy = result.rows[0];
    res.json({
      data: {
        ...strategy,
        rules: decodeRules(strategy.rules)
      }
    });
  } catch (error) {
    console.error('Error fetching strategy:', error);
    res.status(500).json({ error: 'Failed to fetch strategy' });
  }
});

// Update strategy
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.userId || 0;
    const id = String(req.params.id);
    const { name, description, rules, enabled } = req.body;

    const strategy = await strategyService.updateStrategy(userId, parseInt(id), {
      user_id: userId,
      name,
      description,
      rules,
      enabled,
      account_id: 0
    });

    if (!strategy) return res.status(404).json({ error: 'Strategy not found' });
    res.json({ data: strategy });
  } catch (error: any) {
    console.error('Error updating strategy:', error);
    console.error('[strategies]', error);
    res.status(500).json({ error: 'Failed to update strategy' });
  }
});

// Delete strategy
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const userId = req.userId || 0;
    const id = String(req.params.id);

    const success = await strategyService.deleteStrategy(userId, parseInt(id));

    if (!success) {
      return res.status(404).json({ error: 'Strategy not found' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting strategy:', error);
    res.status(500).json({ error: 'Failed to delete strategy' });
  }
});

// Backtest strategy
router.post('/:id/backtest', async (req: Request, res: Response) => {
  try {
    const userId = req.userId || 0;
    const id = String(req.params.id);
    const accountId = databaseId(req.body?.account_id);
    if (accountId === null) return res.status(400).json({ error: 'Invalid account id' });
    const { from_date, to_date } = req.body;

    const result = await strategyService.backtestStrategy(userId, Number(id), accountId, from_date, to_date);
    if (!result) return res.status(403).json({ error: 'Access denied' });
    res.json({ data: result });
  } catch (error) {
    console.error('Error backtesting strategy:', error);
    res.status(500).json({ error: 'Failed to backtest strategy' });
  }
});

// Get backtest results for strategy
router.get('/:id/backtests', async (req: Request, res: Response) => {
  try {
    const userId = req.userId || 0;
    const id = String(req.params.id);

    // Verify user owns strategy
    const strategyCheck = await pool.query(
      'SELECT s.id FROM strategies s JOIN accounts a ON a.id = s.account_id AND a.user_id = s.user_id WHERE s.id = $1 AND s.user_id = $2',
      [id, userId]
    );

    if (strategyCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    res.json({ data: await strategyService.getBacktests(userId, Number(id)) });
  } catch (error) {
    console.error('Error fetching backtests:', error);
    res.status(500).json({ error: 'Failed to fetch backtests' });
  }
});

export default router;
