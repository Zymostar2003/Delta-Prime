'use strict';
/* PostgreSQL storage. Everything lives in the "card77" schema. Money is in cents, times are in ms. */
const pg = require('pg');
pg.types.setTypeParser(20, Number);   // bigint: safe, amounts stay far below 2^53

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX || 10),
  connectionTimeoutMillis: 10000,
});
pool.on('error', e => console.error('Database connection lost:', e.message));   // the pool reconnects by itself

const SCHEMA = `
CREATE SCHEMA IF NOT EXISTS card77;
CREATE TABLE IF NOT EXISTS card77.meta (key text PRIMARY KEY, value text NOT NULL);
CREATE TABLE IF NOT EXISTS card77.players (
  id text PRIMARY KEY,
  balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  phone text UNIQUE,
  contact text,
  rounds integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  fast integer NOT NULL DEFAULT 0,
  flagged boolean NOT NULL DEFAULT false
);
/* a player can lock themselves out of deposits and money bets until this time */
ALTER TABLE card77.players ADD COLUMN IF NOT EXISTS break_until bigint NOT NULL DEFAULT 0;
/* the email address the player proved is theirs */
ALTER TABLE card77.players ADD COLUMN IF NOT EXISTS email_ok text;
CREATE TABLE IF NOT EXISTS card77.ledger (
  id bigserial PRIMARY KEY,
  player_id text NOT NULL REFERENCES card77.players(id),
  t bigint NOT NULL,
  type text NOT NULL,
  amount bigint NOT NULL,
  balance bigint NOT NULL,
  ref text
);
CREATE INDEX IF NOT EXISTS ledger_player ON card77.ledger (player_id, id);
CREATE TABLE IF NOT EXISTS card77.deposits (
  id text PRIMARY KEY,
  player_id text NOT NULL REFERENCES card77.players(id),
  amount bigint NOT NULL CHECK (amount > 0),
  phone text NOT NULL,
  status text NOT NULL,
  receipt text UNIQUE,
  result_desc text,
  created_at bigint NOT NULL,
  last_query bigint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS deposits_player ON card77.deposits (player_id);
CREATE INDEX IF NOT EXISTS deposits_pending ON card77.deposits (created_at) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS card77.withdrawals (
  id text PRIMARY KEY,
  player_id text NOT NULL REFERENCES card77.players(id),
  amount bigint NOT NULL CHECK (amount > 0),
  phone text NOT NULL,
  status text NOT NULL,
  receipt text,
  created_at bigint NOT NULL,
  resolved_at bigint
);
CREATE TABLE IF NOT EXISTS card77.lexicon_rounds (
  id text PRIMARY KEY,
  player_id text NOT NULL REFERENCES card77.players(id),
  stake bigint NOT NULL,
  paid bigint NOT NULL,
  pick integer NOT NULL,
  seal text NOT NULL,
  proof text NOT NULL,
  t bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS lexicon_rounds_player ON card77.lexicon_rounds (player_id, t);
CREATE TABLE IF NOT EXISTS card77.glider_rounds (
  n bigint PRIMARY KEY,
  opens_at bigint NOT NULL,
  starts_at bigint NOT NULL,
  crash_at bigint NOT NULL,
  crash100 integer NOT NULL,
  seal text NOT NULL,
  proof text NOT NULL
);
CREATE TABLE IF NOT EXISTS card77.glider_bets (
  round_n bigint NOT NULL REFERENCES card77.glider_rounds(n),
  player_id text NOT NULL REFERENCES card77.players(id),
  slot smallint NOT NULL DEFAULT 1,
  stake bigint NOT NULL CHECK (stake > 0),
  auto100 integer NOT NULL,
  status text NOT NULL,
  out100 integer,
  paid bigint NOT NULL DEFAULT 0,
  t bigint NOT NULL,
  PRIMARY KEY (round_n, player_id, slot)
);
/* tables made before there were two bets per round */
ALTER TABLE card77.glider_bets ADD COLUMN IF NOT EXISTS slot smallint NOT NULL DEFAULT 1;
DO $$
DECLARE pk_name text;
BEGIN
  SELECT con.conname INTO pk_name
  FROM pg_constraint con
  WHERE con.conrelid = 'card77.glider_bets'::regclass
    AND con.contype = 'p'
    AND array_length(con.conkey, 1) = 2;
  IF pk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE card77.glider_bets DROP CONSTRAINT %I', pk_name);
    ALTER TABLE card77.glider_bets ADD PRIMARY KEY (round_n, player_id, slot);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS glider_bets_player ON card77.glider_bets (player_id, round_n);
CREATE INDEX IF NOT EXISTS glider_bets_top ON card77.glider_bets (out100 DESC) WHERE status = 'won';
CREATE INDEX IF NOT EXISTS glider_bets_open ON card77.glider_bets (round_n) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS withdrawals_player ON card77.withdrawals (player_id);
CREATE INDEX IF NOT EXISTS withdrawals_open ON card77.withdrawals (created_at) WHERE status IN ('pending', 'review');
`;

const query = (text, params) => pool.query(text, params);

/* runs fn in one transaction: either all of its changes are saved or none are */
async function tx(fn) {
  const c = await pool.connect();
  let broken;
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (x) { broken = x; }
    throw e;
  } finally { c.release(broken); }
}

/* the lock stops two servers starting together from creating the tables twice */
const init = () => tx(async c => {
  await c.query('SELECT pg_advisory_xact_lock(770077)');
  await c.query(SCHEMA);
});

/* stores the value the first time, then always returns the stored one */
async function metaOnce(c, key, value) {
  await c.query(
    'INSERT INTO card77.meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [key, value]
  );
  const r = await c.query('SELECT value FROM card77.meta WHERE key = $1', [key]);
  if (!r.rows.length) throw new Error(`Missing meta key: ${key}`);
  return r.rows[0].value;
}

/* wallet: every balance change goes through here and is a ledger entry. c must be inside tx(). */
async function post(c, playerId, type, amount, ref) {
  const uid = String(playerId);
  const r = await c.query(
    'UPDATE card77.players SET balance = balance + $2 WHERE id = $1 AND balance + $2 >= 0 RETURNING balance',
    [uid, amount]
  );
  if (!r.rows.length) {
    const exists = await c.query('SELECT 1 FROM card77.players WHERE id = $1', [uid]);
    if (!exists.rows.length) throw new Error(`Player not found: ${uid}`);
    throw new Error('Insufficient balance.');
  }
  const balance = r.rows[0].balance;
  await c.query(
    'INSERT INTO card77.ledger (player_id, t, type, amount, balance, ref) VALUES ($1, $2, $3, $4, $5, $6)',
    [uid, Date.now(), type, amount, balance, ref || null]
  );
  return balance;
}

module.exports = { pool, query, tx, init, metaOnce, post };
