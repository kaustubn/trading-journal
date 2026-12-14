// Versioned, run-once schema changes. initializeDB() calls runMigrations() after the base schema.
// Rules: never edit or reorder an entry that has shipped; add a new one with the next id.
// Each migration runs in its own transaction and is recorded in schema_migrations.
import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { catalogSQL } from './catalog';

export interface Migration { id: string; sql: string }

export const MIGRATIONS: Migration[] = [
  {
    // users.role was only part of CREATE TABLE, so databases created before it existed lacked the column
    // and /api/auth/me failed (found 2026-11-19 on an older local database).
    id: '001_users_role',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'user';`,
  },
  {
    // Backtest Session Tracker (practice time on Market Chart replay / S1 Practice)
    id: '002_backtest_sessions',
    sql: `
      CREATE TABLE IF NOT EXISTS bt_sessions (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        page VARCHAR(30) NOT NULL DEFAULT 'marketchart',
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at TIMESTAMPTZ,
        status VARCHAR(10) NOT NULL DEFAULT 'running',
        active_sec INT NOT NULL DEFAULT 0,
        idle_sec INT NOT NULL DEFAULT 0,
        pause_sec INT NOT NULL DEFAULT 0,
        setup_tag VARCHAR(100),
        instrument VARCHAR(20),
        timeframe VARCHAR(10),
        hist_from DATE,
        hist_to DATE,
        trades_logged INT NOT NULL DEFAULT 0,
        last_seq INT NOT NULL DEFAULT 0,
        last_beat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        lock_tab VARCHAR(64),
        lock_until TIMESTAMPTZ,
        edited BOOLEAN NOT NULL DEFAULT false,
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bt_sessions_user ON bt_sessions(user_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS bt_session_minutes (
        session_id INT NOT NULL REFERENCES bt_sessions(id) ON DELETE CASCADE,
        minute_utc TIMESTAMPTZ NOT NULL,
        active_sec INT NOT NULL,
        PRIMARY KEY (session_id, minute_utc)
      );
      CREATE TABLE IF NOT EXISTS bt_session_days (
        session_id INT NOT NULL REFERENCES bt_sessions(id) ON DELETE CASCADE,
        hist_date DATE NOT NULL,
        PRIMARY KEY (session_id, hist_date)
      );
      CREATE TABLE IF NOT EXISTS bt_coverage_tags (
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        hist_date DATE NOT NULL,
        tag VARCHAR(10) NOT NULL,
        PRIMARY KEY (user_id, hist_date)
      );
      CREATE TABLE IF NOT EXISTS bt_setup_targets (
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        setup_tag VARCHAR(100) NOT NULL,
        target INT NOT NULL DEFAULT 100,
        PRIMARY KEY (user_id, setup_tag)
      );
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS bt_session_id INT REFERENCES bt_sessions(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_trades_bt_session ON trades(bt_session_id) WHERE bt_session_id IS NOT NULL;
    `,
  },
  {
    // News Event Analyzer: imported consensus forecasts (and upcoming release dates) + prop-firm news blackout per account
    id: '003_news_analyzer',
    sql: `
      CREATE TABLE IF NOT EXISTS econ_forecasts (
        event VARCHAR(10) NOT NULL,
        release_date DATE NOT NULL,
        release_time VARCHAR(5),
        forecast NUMERIC,
        source VARCHAR(100),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (event, release_date)
      );
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS news_blackout_before_min INT;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS news_blackout_after_min INT;
    `,
  },
  {
    // Prop rules: drawdown type (eod / intraday / static), lock at the starting balance, chosen firm preset.
    // Existing accounts keep today's behaviour: trailing = follows every closed trade (intraday), not trailing = static.
    id: '004_prop_drawdown_types',
    sql: `
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS prop_dd_type VARCHAR(10);
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS prop_lock_at_start BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS prop_preset VARCHAR(40);
      UPDATE accounts SET prop_dd_type = CASE WHEN prop_trailing = false THEN 'static' ELSE 'intraday' END WHERE prop_dd_type IS NULL;
    `,
  },
  {
    // Economic calendar (any release, imported from ForexFactory files), big-tech earnings dates, a small cache for
    // market snapshots, personal risk rules, post-trade debriefs, and Telegram alert settings + sent log (2026-11-20).
    id: '005_calendar_discipline_alerts',
    sql: `
      CREATE TABLE IF NOT EXISTS econ_events (
        id SERIAL PRIMARY KEY,
        release_utc TIMESTAMPTZ NOT NULL,
        title VARCHAR(160) NOT NULL,
        currency VARCHAR(8) NOT NULL DEFAULT 'USD',
        impact VARCHAR(10) NOT NULL DEFAULT 'high',
        actual VARCHAR(40), forecast VARCHAR(40), previous VARCHAR(40),
        source VARCHAR(40),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (release_utc, title, currency)
      );
      CREATE INDEX IF NOT EXISTS idx_econ_events_time ON econ_events(release_utc);
      CREATE TABLE IF NOT EXISTS earnings_events (
        symbol VARCHAR(12) NOT NULL,
        report_date DATE NOT NULL,
        timing VARCHAR(20),
        eps_forecast VARCHAR(20),
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (symbol, report_date)
      );
      CREATE TABLE IF NOT EXISTS market_cache (
        key VARCHAR(80) PRIMARY KEY,
        data JSONB NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS account_rules (
        account_id INT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        max_trades_day INT, max_losses_day INT, max_contracts INT,
        max_daily_loss NUMERIC(12, 2),
        start_time VARCHAR(5), end_time VARCHAR(5),
        respect_news BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS trade_debriefs (
        trade_id INT PRIMARY KEY REFERENCES trades(id) ON DELETE CASCADE,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        followed_plan BOOLEAN, emotion VARCHAR(20), retake BOOLEAN, quality SMALLINT,
        lesson TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_trade_debriefs_user ON trade_debriefs(user_id);
      CREATE TABLE IF NOT EXISTS alert_settings (
        user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        telegram_token TEXT, telegram_chat VARCHAR(40),
        enabled BOOLEAN NOT NULL DEFAULT false,
        account_id INT REFERENCES accounts(id) ON DELETE SET NULL,
        news BOOLEAN NOT NULL DEFAULT true, earnings BOOLEAN NOT NULL DEFAULT true,
        rules BOOLEAN NOT NULL DEFAULT true, prop BOOLEAN NOT NULL DEFAULT true, brief BOOLEAN NOT NULL DEFAULT true,
        lead_min INT NOT NULL DEFAULT 15,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS alert_log (
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key VARCHAR(200) NOT NULL,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, key)
      );
    `,
  },
  {
    // News page + app notifications (2026-11-23): server key pair store, one row per device that turned
    // notifications on, and which news alerts a user wants (Telegram keeps using alert_settings.enabled).
    id: '006_news_push',
    sql: `
      CREATE TABLE IF NOT EXISTS app_kv (
        key VARCHAR(40) PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_subs (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh VARCHAR(200) NOT NULL, auth VARCHAR(60) NOT NULL,
        label VARCHAR(80) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subs(user_id);
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS push_enabled BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS headlines BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS bigmove BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS bigmove_pct NUMERIC(4, 2) NOT NULL DEFAULT 0.6;
    `,
  },
  {
    // Practice Log (2026-11-23): which market sessions (Asia / London / NY AM ...) the replayed candles were in.
    id: '007_bt_market_sessions',
    sql: `ALTER TABLE bt_sessions ADD COLUMN IF NOT EXISTS mkt_sessions VARCHAR(80);`,
  },
  {
    // Goals page (2026-11-23): "make X by date D" with the chosen plan; progress comes from the account's trades.
    id: '008_goals',
    sql: `
      CREATE TABLE IF NOT EXISTS goals (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id INT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        title VARCHAR(100),
        amount NUMERIC(14, 2) NOT NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        plan JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_goals_user ON goals(user_id, account_id);
    `,
  },
  {
    // News v2 (2026-11-23): market headlines from the USA, India and Canada kept for the chart's history, and the
    // short AI briefs (what happened / why / now / next).
    id: '009_news_items',
    sql: `
      CREATE TABLE IF NOT EXISTS news_items (
        id SERIAL PRIMARY KEY,
        key VARCHAR(40) NOT NULL UNIQUE,
        ts TIMESTAMPTZ NOT NULL,
        title TEXT NOT NULL,
        link TEXT,
        source VARCHAR(80),
        region VARCHAR(2) NOT NULL DEFAULT 'US',
        topic VARCHAR(40),
        score INT NOT NULL,
        feeds INT NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_news_items_ts ON news_items(ts);
      CREATE TABLE IF NOT EXISTS news_briefs (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        engine VARCHAR(30) NOT NULL,
        body JSONB NOT NULL
      );
    `,
  },
  {
    // News calendar (2026-11-23): economy stories are kept too, next to the market headlines.
    id: '010_news_items_kind',
    sql: `
      ALTER TABLE news_items ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'market';
      CREATE INDEX IF NOT EXISTS idx_news_items_kind_ts ON news_items(kind, ts);
      CREATE INDEX IF NOT EXISTS idx_news_briefs_created ON news_briefs(created_at);
    `,
  },
  {
    // Eval Guard (2026-11-28): broker end-of-day closing balances are the source of truth for a prop
    // evaluation; plus the floor lock (e.g. Lucid: locks at 25,100 once a close reaches 26,100) and a
    // personal daily stop. Additive only.
    id: '011_eval_guard',
    sql: `
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS prop_lock_trigger DECIMAL(14,2);
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS prop_lock_floor DECIMAL(14,2);
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS prop_daily_stop DECIMAL(14,2);
      CREATE TABLE IF NOT EXISTS eval_closes (
        account_id INT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        day DATE NOT NULL,
        balance DECIMAL(14,2) NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (account_id, day)
      );
    `,
  },
  {
    // Quiet hours (2026-11-28): no market news pings at night. On by default, 22:00-05:00 BC (fixed UTC-7).
    // Rule-break and prop warnings still go out (they come from the user's own trading). Additive only.
    id: '012_alert_quiet_hours',
    sql: `
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS quiet_on BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS quiet_from CHAR(5) NOT NULL DEFAULT '22:00';
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS quiet_to CHAR(5) NOT NULL DEFAULT '05:00';
      ALTER TABLE alert_settings ADD COLUMN IF NOT EXISTS quiet_tz VARCHAR(40) NOT NULL DEFAULT 'BC';
    `,
  },
  {
    id: '013_runtime_tables',
    sql: `
-- 013_runtime_tables  (idempotent; additive; no drop/recreate)
CREATE TABLE IF NOT EXISTS footprint_days (sym SMALLINT NOT NULL, day DATE NOT NULL, contract TEXT NOT NULL,
  cost_usd NUMERIC(10,4) NOT NULL DEFAULT 0, trades INTEGER NOT NULL DEFAULT 0, data JSONB NOT NULL,
  fake BOOLEAN NOT NULL DEFAULT FALSE, fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (sym, day));
CREATE TABLE IF NOT EXISTS footprint_spend (id SERIAL PRIMARY KEY, day DATE NOT NULL, cost_usd NUMERIC(10,4) NOT NULL,
  ok BOOLEAN NOT NULL DEFAULT FALSE, at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS edge_runs (id SERIAL PRIMARY KEY, run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), result JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS ai_playbooks (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
  attempt_id INTEGER, source TEXT NOT NULL, rule_key TEXT NOT NULL, name TEXT NOT NULL, rule TEXT NOT NULL,
  status TEXT NOT NULL, stats JSONB NOT NULL, gate JSONB NOT NULL, created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(), UNIQUE (user_id, rule_key));
CREATE TABLE IF NOT EXISTS ai_playbook_trades (id SERIAL PRIMARY KEY,
  playbook_id INTEGER NOT NULL REFERENCES ai_playbooks(id) ON DELETE CASCADE, trade_id INTEGER, seq INTEGER NOT NULL,
  date DATE NOT NULL, detail JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS ai_playbook_trades_pb ON ai_playbook_trades (playbook_id, seq);
-- Shape assertion: existing tables must match exactly; otherwise STOP (no auto-alter)
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(format('%s.%s', table_name, column_name), ',') INTO bad
  FROM (VALUES
    ('footprint_days','sym','smallint','NO'),('footprint_days','day','date','NO'),('footprint_days','contract','text','NO'),
    ('footprint_days','cost_usd','numeric','NO'),('footprint_days','trades','integer','NO'),('footprint_days','data','jsonb','NO'),
    ('footprint_days','fake','boolean','NO'),('footprint_days','fetched_at','timestamp with time zone','NO'),
    ('footprint_spend','id','integer','NO'),('footprint_spend','day','date','NO'),('footprint_spend','cost_usd','numeric','NO'),
    ('footprint_spend','ok','boolean','NO'),('footprint_spend','at','timestamp with time zone','NO'),
    ('edge_runs','id','integer','NO'),('edge_runs','run_at','timestamp with time zone','NO'),('edge_runs','result','jsonb','NO'),
    ('ai_playbooks','user_id','integer','NO'),('ai_playbooks','account_id','integer','NO'),('ai_playbooks','rule_key','text','NO'),
    ('ai_playbooks','stats','jsonb','NO'),('ai_playbooks','gate','jsonb','NO'),
    ('ai_playbook_trades','playbook_id','integer','NO'),('ai_playbook_trades','seq','integer','NO'),('ai_playbook_trades','detail','jsonb','NO')
  ) AS e(table_name,column_name,data_type,is_nullable)
  WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
     AND c.table_name=e.table_name AND c.column_name=e.column_name AND c.data_type=e.data_type AND c.is_nullable=e.is_nullable);
  IF bad IS NOT NULL THEN RAISE EXCEPTION '013 shape mismatch: %', bad; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.ai_playbooks'::regclass AND contype='u') THEN
    RAISE EXCEPTION '013: ai_playbooks unique(user_id,rule_key) missing'; END IF;
END $$;
    `,
  },
  {
    id: '014_trade_valuation_evidence',
    sql: 'ALTER TABLE trades ADD COLUMN financial_evidence JSONB;',
  },
  {
    id: '020_alert_delivery',
    sql: `-- Disposable qualification only. Drain dispatchers before changing application versions.
-- An old reservation is evidence of a possible send. It is never implicitly retryable.
ALTER TABLE alert_log
  ADD COLUMN delivery_outcome text NOT NULL DEFAULT 'held',
  ADD COLUMN attempt_count smallint NOT NULL DEFAULT 0,
  ADD COLUMN retry_after timestamptz,
  ADD CONSTRAINT alert_delivery_state CHECK (
    delivery_outcome IN ('held','accepted','retryable','rejected','partial','suppressed')
    AND attempt_count BETWEEN 0 AND 3
    AND ((delivery_outcome = 'retryable') = (retry_after IS NOT NULL))
    AND (delivery_outcome <> 'retryable' OR attempt_count BETWEEN 1 AND 2)
  );`,
  },
];

export async function runMigrations(client: PoolClient, list: Migration[] = MIGRATIONS): Promise<string[]> {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  const done = new Set((await client.query('SELECT id FROM schema_migrations')).rows.map(r => r.id as string));
  const applied: string[] = [];
  for (const m of list) {
    if (done.has(m.id)) continue;
    try {
      await client.query('BEGIN');
      await client.query(m.sql);
      if (m.id === '013_runtime_tables') {
        // Reference generated from the original request-time DDL on clean PostgreSQL 18.
        const relations = ["ai_playbook_trades", "ai_playbook_trades_id_seq", "ai_playbooks", "ai_playbooks_id_seq", "edge_runs", "edge_runs_id_seq", "footprint_days", "footprint_spend", "footprint_spend_id_seq"];
        const structure = await client.query(
          `SELECT kind, rel, item, definition FROM (${catalogSQL}) s WHERE rel = ANY($1::text[])
           ORDER BY kind COLLATE "C", rel COLLATE "C", item COLLATE "C"`, [relations]);
        const signature = createHash('sha256').update(JSON.stringify(structure.rows)).digest('hex');
        if (signature !== '327e6f1ef7b56dc24718ae3dd23b78253ff790dfb72e9350dd712dba1fca3815') throw new Error('013 runtime table definition mismatch');
      }
      await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
      await client.query('COMMIT');
      applied.push(m.id);
      console.log('[migrations] applied', m.id);
    } catch (e) {
      await client.query('ROLLBACK');
      console.error('[migrations] FAILED', m.id, (e as Error).message);
      throw e;
    }
  }
  return applied;
}
