import { Router } from 'express';
import pool from '../db';
import { activeProfile, legacyDraft, validProfile, validReview } from '../shared/riskProfile';

const router=Router();
const id = (s:unknown) => typeof s==='string' && /^[1-9]\d{0,9}$/.test(s) && +s<=2147483647 ? +s : null;

router.get('/accounts/:id/profile',async(req,res)=>{
  const account=id(req.params.id), attempt=id(req.query.attempt);
  if (!account || (req.query.attempt!==undefined && !attempt)) return res.sendStatus(400);
  try {
    const row=(await pool.query(`SELECT a.account_type,a.currency,a.timezone,a.day_boundary_hour,
      a.prop_starting_balance,a.prop_profit_target,a.prop_max_drawdown,a.prop_lock_floor,a.prop_lock_trigger,a.prop_lock_at_start,
      a.prop_daily_loss_limit,a.prop_dd_type,a.prop_consistency_pct,a.prop_min_trading_days,a.prop_preset,
      r.max_contracts,r.risk_profile AS base,p.risk_profile AS override,p.id AS attempt,
      m.data->>'startDate' AS start_date
      FROM accounts a LEFT JOIN account_rules r ON r.account_id=a.id
      LEFT JOIN account_attempts p ON p.account_id=a.id AND p.id=COALESCE($3::int,
        (SELECT CASE WHEN count(*)=1 THEN min(w.id) END FROM account_attempts w
         WHERE w.account_id=a.id AND w.status='active'))
      LEFT JOIN market_cache m ON m.key='lucid-settings:' || a.user_id || ':' || a.id
      WHERE a.id=$1 AND a.user_id=$2 AND ($3::int IS NULL OR p.id IS NOT NULL)`,
      [account,req.userId,attempt])).rows[0];
    if (!row) return res.sendStatus(404);
    res.json({base:row.base ?? legacyDraft(row), override:row.override,
      active:activeProfile(row.base,row.override),currency:row.currency,attempt:row.attempt});
  } catch { res.sendStatus(500); }
});

router.put('/accounts/:id/profile',async(req,res)=>{
  const account=id(req.params.id), attempt=id(req.query.attempt);
  if (!account || (req.query.attempt!==undefined && !attempt)) return res.sendStatus(400);
  const reset = attempt && req.body?.inherit===true && Object.keys(req.body).length===1;
  if (!reset && !validProfile(req.body)) return res.status(400).json({error:'Check profile inputs and confirmation.'});
  try {
    const values=[account,req.userId,reset ? null : JSON.stringify(req.body)];
    // Bind owner, account and optional attempt in the write itself. Keep prior personal limits.
    const result=attempt ? await pool.query(`UPDATE account_attempts p SET risk_profile=$3::jsonb FROM accounts a
      WHERE a.id=$1 AND a.user_id=$2 AND p.account_id=a.id AND p.id=$4`,[...values,attempt]) :
      await pool.query(`INSERT INTO account_rules(account_id,risk_profile)
        SELECT a.id,$3::jsonb FROM accounts a WHERE a.id=$1 AND a.user_id=$2
        ON CONFLICT (account_id) DO UPDATE SET risk_profile=excluded.risk_profile,updated_at=now()`,values);
    if (result.rowCount!==1) return res.sendStatus(404);
    res.json({saved:true});
  } catch { res.sendStatus(500); }
});

router.get('/accounts/:id/playbook',async(req,res)=>{
  const account=id(req.params.id), attempt=id(req.query.attempt);
  if (!account || !attempt) return res.sendStatus(400);
  try {
    const row=(await pool.query(`SELECT p.playbook_reviews FROM account_attempts p JOIN accounts a ON p.account_id=a.id
      WHERE a.id=$1 AND a.user_id=$2 AND p.id=$3`,[account,req.userId,attempt])).rows[0];
    if (!row) return res.sendStatus(404);
    res.json({reviews:row.playbook_reviews ?? {}});
  } catch { res.sendStatus(500); }
});
router.put('/accounts/:id/playbook',async(req,res)=>{
  const account=id(req.params.id), attempt=id(req.query.attempt);
  if (!account || !attempt || !validReview(req.body)) return res.sendStatus(400);
  try {
    const result=await pool.query(`UPDATE account_attempts p
      SET playbook_reviews=coalesce(playbook_reviews,'{}'::jsonb) || jsonb_build_object($4::text,$5::jsonb)
      FROM accounts a WHERE a.id=$1 AND a.user_id=$2 AND p.account_id=a.id AND p.id=$3`,
      [account,req.userId,attempt,req.body.day,JSON.stringify(req.body)]);
    if(result.rowCount!==1) return res.sendStatus(404);
    res.json({saved:true});
  } catch { res.sendStatus(500); }
});
export default router;
