/* ============================================================================
   Glider — crash game (fixed)

   Exports a factory:  const glider = require('./glider')(deps)
   deps: { db, auth, readBody, fail, canPlay, origin, paid,
           minStake, maxStake, maxPay, maxRound }
     db.query(sql, params)        -> { rows }
     db.tx(fn)                      transaction: fn(client) -> value
     db.post(c, playerId, kind, amtMinor, ref)   ledger entry (c = tx client)
     auth(req, optional)          -> player (throws if not logged in)
     readBody(req)                -> parsed JSON body
     fail(status, message)        -> throws
     canPlay(player)              -> player (throws if blocked)
     paid                         -> true once real-money play is enabled

   Fixes applied:
     1. Removed the duplicated/corrupted second file paste and `'ĺproof = r.proof; }'.
     2. Fixed the null-dereference risk in run() by using s.startsAt / s.crashAt.
     3. Auto cash-out is no longer capped at 100x.
     4. Guard against stakes too large for maxPay producing auto100 < 101.
     5. Explicit Number() coercion for Postgres bigint columns (sum.most, counts, ids).
     6. history() returns the full hist object (including top-10).
     7. settle() invalidates the bets cache (seen.t = 0).
     8. Guarded SSE writes against closed/ended streams and detached run() timers.

   Schema (Postgres):
     CREATE TABLE card77.glider_rounds (
       n          bigint PRIMARY KEY,
       seed_hash  text NOT NULL,
       seed       text,               -- revealed at crash
       crash100   bigint,             -- hundredths, committed when betting closes
       starts_at  bigint NOT NULL,    -- epoch ms
       crash_at   bigint,             -- epoch ms
       t          bigint NOT NULL);
     CREATE TABLE card77.glider_bets (
       round_n   bigint NOT NULL REFERENCES card77.glider_rounds(n),
       player_id bigint NOT NULL,
       slot      smallint NOT NULL,
       stake     bigint NOT NULL,     -- minor units (cents)
       auto100   bigint NOT NULL,     -- auto cash-out in hundredths
       status    text NOT NULL DEFAULT 'open',   -- open | won | lost
       out100    bigint,
       paid      bigint,
       t         bigint NOT NULL,
       PRIMARY KEY (round_n, player_id, slot));
============================================================================ */
'use strict';
const crypto = require('crypto');

/* ---------------------------------------------------------------- tunables */
const BET_MS   = 8000;      // betting window per round (ms)
const PAUSE_MS = 3000;      // pause on the crash screen before the next round (ms)
const GROWTH   = 0.15;      // multiplier growth per second while flying
const HOUSE    = 0.03;      // house edge: ~3% of rounds crash instantly at 1.00x
const MAX_X    = 10000000;  // max multiplier in hundredths = 100,000.00x

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const kes = v => Math.round(Number(v) / 100) / 100;  // minor units -> KES
const xs  = v => Math.round(Number(v)) / 100;        // hundredths -> x.xx

/* ------------------------------------------- provably-fair flight mechanics */
function crashFrom(seed) {
  const h = parseInt(sha('crash:' + seed).slice(0, 13), 16);
  const p = h / 0x10000000000000;              // uniform in [0, 1)
  if (p < HOUSE) return 100;                   // instant crash at 1.00x
  return Math.min(MAX_X, Math.floor((100 * (1 - HOUSE)) / (1 - p)));
}
function multAt(ms) {
  if (ms <= 0) return 100;
  return Math.min(MAX_X, Math.floor(100 * Math.exp(GROWTH * ms / 1000)));
}
function flightMs(crash100) {
  return Math.max(1, Math.ceil(Math.log(Math.max(crash100, 100) / 100) / GROWTH * 1000 - 1e-9));
}

module.exports = function glider(deps) {
  const {
    db, auth, readBody, fail, canPlay,
    origin = '*',
    paid = false,             // true once real-money Glider is enabled
    minStake = 1000,          //  10.00 KES minimum stake (minor units)
    maxStake = 500000000,     // 5,000,000.00 KES maximum stake
    maxPay   = 100000000,     // 1,000,000.00 KES maximum payout per bet
    maxRound = 500000000,     // maximum total potential payout accepted per round
  } = deps;

  /* ---- round state machine ---- */
  let cur = null;   // { n, seed, seed_hash, crash100, starts_at, crash_at }

  async function round() {
    const now = Date.now();
    if (cur && cur.crash_at != null && now >= cur.crash_at + PAUSE_MS) cur = null;
    if (!cur) {
      const last = (await db.query('SELECT n FROM card77.glider_rounds ORDER BY n DESC LIMIT 1')).rows[0];
      const n = (last ? Number(last.n) : 0) + 1;
      const seed = sha('glider-seed:' + n + ':' + crypto.randomBytes(16).toString('hex'));
      cur = {
        n, seed,
        seed_hash: sha('commit:' + seed),   // committed before betting closes
        crash100: null,                     // revealed when betting closes
        starts_at: now + BET_MS,
        crash_at: null,
      };
      await db.query(
        'INSERT INTO card77.glider_rounds (n, seed_hash, starts_at, t) VALUES ($1, $2, $3, $4) ON CONFLICT (n) DO NOTHING',
        [n, cur.seed_hash, cur.starts_at, now]);
    }
    // betting just closed: commit the crash point before take-off
    if (cur.crash100 == null && now >= cur.starts_at) {
      cur.crash100 = crashFrom(cur.seed);
      cur.crash_at = cur.starts_at + flightMs(cur.crash100);
      await db.query(
        'UPDATE card77.glider_rounds SET seed = $2, crash100 = $3, crash_at = $4 WHERE n = $1',
        [cur.n, cur.seed, cur.crash100, cur.crash_at]);
    }
    return cur;
  }

  async function state() {
    const r = await round();
    const now = Date.now();
    const phase = now < r.starts_at ? 'bet' : now < r.crash_at ? 'fly' : 'crash';
    return {
      n: r.n,
      phase,
      now,
      startsAt: r.starts_at,
      crashAt: r.crash_at,
      multiplier: phase === 'fly' ? xs(multAt(now - r.starts_at)) : null,
      crashX: phase === 'crash' ? xs(r.crash100) : null,
      seed: phase === 'crash' ? r.seed : null,     // provably-fair reveal
      seedHash: r.seed_hash,                        // committed before betting
      bets: await bets(r.n),
      history: await history(r, phase),
    };
  }

  /* ---- public views ---- */
  /* other players are shown by a short code, never by name, email or number */
  const mask = id => { const h = sha('mask:' + id); return h[0] + '***' + h[1]; };

  let seen = { n: 0, t: 0, value: null };
  async function bets(n) {
    if (seen.n === n && Date.now() - seen.t < 200) return seen.value;
    const rows = (await db.query(
      `SELECT player_id, stake, status, out100, paid,
              count(*) OVER () AS total,
              sum(paid) OVER ()::bigint AS won
         FROM card77.glider_bets
        WHERE round_n = $1
        ORDER BY stake DESC, t LIMIT 30`, [n])).rows;
    seen = {
      n, t: Date.now(),
      value: {
        betCount: rows.length ? Number(rows[0].total) : 0,
        wonKES: kes(rows.length ? rows[0].won : 0),
        bets: rows.map(b => ({
          who: mask(b.player_id),
          stakeKES: kes(b.stake),
          outX: b.out100 ? xs(b.out100) : null,
          paidKES: b.out100 ? kes(b.paid) : null,
        })),
      },
    };
    return seen.value;
  }

  let hist = { key: '', rows: [], top: [] };
  async function history(r, phase) {
    const upTo = phase === 'crash' ? r.n : r.n - 1;
    const key = String(upTo);
    if (hist.key !== key) {
      const [rows, top] = await Promise.all([
        db.query(
          'SELECT crash100 FROM card77.glider_rounds WHERE n <= $1 AND crash100 IS NOT NULL ORDER BY n DESC LIMIT 40',
          [upTo]),
        db.query(
          `SELECT player_id, stake, out100, paid FROM card77.glider_bets
            WHERE status = 'won' AND out100 IS NOT NULL
            ORDER BY out100 DESC LIMIT 10`),
      ]);
      hist = {
        key,
        rows: rows.rows.map(x => Number(x.crash100)),
        top: top.rows.map(b => ({
          who: mask(b.player_id),
          stakeKES: kes(b.stake),
          outX: xs(b.out100),
          paidKES: kes(b.paid),
        })),
      };
    }
    return hist;
  }

  /* ---- live feed ---- */
  const viewers = new Set();
  let running = false;
  let timer = null;

  function broadcast(line) {
    for (const res of viewers) {
      if (res.writableEnded || res.destroyed) {
        viewers.delete(res);
        continue;
      }
      try { res.write(line); } catch (_) { viewers.delete(res); }
    }
  }

  async function run() {
    if (!viewers.size) { running = false; timer = null; return; }
    let wait = 2000;
    try {
      const s = await state();
      const line = 'data: ' + JSON.stringify(s) + '\n\n';
      broadcast(line);
      const next = s.phase === 'bet' ? s.startsAt : s.phase === 'fly' ? s.crashAt : (s.crashAt || Date.now()) + PAUSE_MS;
      wait = Math.max(50, Math.min(5000, next - Date.now() + 1));
      if (s.phase === 'crash') settle();
    } catch (e) {
      console.error('Glider round failed, will retry:', e.message);
    }
    if (viewers.size) timer = setTimeout(run, wait);
    else { running = false; timer = null; }
  }

  /* a bet was placed or cashed out: show it to everyone, at most four times a second */
  let pushing = null;
  function push() {
    if (pushing || !viewers.size) return;
    pushing = setTimeout(async () => {
      pushing = null;
      seen.t = 0;
      try {
        const line = 'data: ' + JSON.stringify(await state()) + '\n\n';
        broadcast(line);
      } catch (_) { /* the next phase shows it */ }
    }, 250);
  }

  function live(req, res) {
    if (viewers.size >= 1000) { res.writeHead(503); return res.end(); }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': origin,
    });
    res.write('retry: 2000\n\n');
    viewers.add(res);
    const beat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(beat);
      try { res.write(':\n\n'); } catch (_) { clearInterval(beat); viewers.delete(res); }
    }, 20000);
    res.on('close', () => { viewers.delete(res); clearInterval(beat); });
    if (!running) {
      running = true;
      run();
    } else {
      state()
        .then(s => {
          if (!res.writableEnded && !res.destroyed) res.write('data: ' + JSON.stringify(s) + '\n\n');
        })
        .catch(() => {});
    }
  }

  /* ---- bets ---- */
  /* Decides one bet as of the time `at`. The row lock means it is paid once, whoever asks. */
  const resolve = (n, playerId, slot, at, manual) => db.tx(async c => {
    const b = (await c.query(
      `SELECT b.*, r.starts_at, r.crash_at, r.crash100
         FROM card77.glider_bets b
         JOIN card77.glider_rounds r ON r.n = b.round_n
        WHERE b.round_n = $1 AND b.player_id = $2 AND b.slot = $3
        FOR UPDATE OF b`, [n, playerId, slot])).rows[0];
    if (!b || b.status !== 'open' || at < Number(b.starts_at)) return b;
    const crashAt = Number(b.crash_at);
    const startsAt = Number(b.starts_at);
    const down = at >= crashAt;
    const reached = down ? Number(b.crash100) : multAt(at - startsAt);
    let out = null;
    if (Number(b.auto100) <= reached) out = Number(b.auto100);
    else if (!down && manual) out = reached;
    else if (!down) return b;
    b.status = out ? 'won' : 'lost';
    b.out100 = out;
    b.paid = out ? Math.min(maxPay, Math.floor(Number(b.stake) * out / 100)) : 0;
    if (out) await db.post(c, playerId, 'win', b.paid, 'glider:' + n);
    await c.query(
      'UPDATE card77.glider_bets SET status = $4, out100 = $5, paid = $6 WHERE round_n = $1 AND player_id = $2 AND slot = $3',
      [n, playerId, slot, b.status, out, b.paid]);
    push();
    return b;
  });

  /* finishes bets whose round is over, also after a restart or when nobody is watching */
  let settling = false;
  async function settle() {
    if (settling) return;
    settling = true;
    try {
      const now = Date.now();
      const open = (await db.query(
        `SELECT b.round_n, b.player_id, b.slot
           FROM card77.glider_bets b
           JOIN card77.glider_rounds r ON r.n = b.round_n
          WHERE b.status = 'open' AND r.crash_at <= $1`, [now])).rows;
      for (const b of open) await resolve(Number(b.round_n), Number(b.player_id), Number(b.slot), now, false);
      seen.t = 0;
    } catch (e) {
      console.error('Glider settlement failed, will retry:', e.message);
    } finally {
      settling = false;
    }
  }

  async function view(list, playerId) {
    const row = (await db.query('SELECT balance FROM card77.players WHERE id = $1', [playerId])).rows[0];
    return {
      balanceKES: kes(row ? row.balance : 0),
      bets: list.filter(Boolean).map(b => ({
        n: Number(b.round_n),
        slot: Number(b.slot),
        stakeKES: kes(b.stake),
        autoX: xs(b.auto100),
        status: b.status,
        outX: b.out100 ? xs(b.out100) : null,
        paidKES: b.paid != null ? kes(b.paid) : null,
      })),
    };
  }

  /* each player has two bet boxes per round */
  function slotOf(body) {
    const v = body.slot == null ? 1 : body.slot;
    if (v !== 1 && v !== 2) fail(400, 'Unknown bet box.');
    return v;
  }

  const routes = {
    'GET /api/glider/state': async () => state(),

    'GET /api/glider/me': async (req) => {
      const p = await auth(req, true);
      const last = (await db.query(
        `SELECT round_n, slot FROM card77.glider_bets
          WHERE player_id = $1
            AND round_n = (SELECT max(round_n) FROM card77.glider_bets WHERE player_id = $1)
          ORDER BY slot`,
        [p.id])).rows;
      const list = [];
      const now = Date.now();
      for (const b of last) list.push(await resolve(Number(b.round_n), p.id, Number(b.slot), now, false));
      return view(list, p.id);
    },

    'POST /api/glider/bet': async (req) => {
      if (!paid) fail(403, 'Real-money Glider rounds are not available yet.');
      const p = canPlay(await auth(req));
      const body = await readBody(req);
      const stake = Math.round(Number(body.stakeKES) * 100);
      if (!Number.isFinite(stake) || stake < minStake) fail(400, 'Minimum stake is KES ' + minStake / 100 + '.');
      if (stake > maxStake) fail(400, 'Maximum stake is KES ' + maxStake / 100 + '.');
      const slot = slotOf(body);
      const wanted = body.autoX == null ? MAX_X : Math.round(Number(body.autoX) * 100);
      if (!Number.isFinite(wanted) || wanted < 101) fail(400, 'Auto cash-out must be 1.01 or more.');
      if (wanted > MAX_X) fail(400, 'Auto cash-out cannot exceed ' + MAX_X / 100 + 'x.');
      const auto = Math.min(wanted, Math.floor((maxPay * 100) / stake));
      if (auto < 101) fail(400, 'That stake is too large for the payout limit. Lower the stake.');
      const most = Math.floor(stake * auto / 100);
      const r = await round();
      if (body.n !== r.n) fail(409, 'Betting for that round has closed.');
      const bet = await db.tx(async c => {
        await c.query('SELECT 1 FROM card77.glider_rounds WHERE n = $1 FOR UPDATE', [r.n]);
        const sum = (await c.query(
          `SELECT coalesce(sum(stake * auto100 / 100), 0)::bigint AS most,
                  count(*) FILTER (WHERE player_id = $2 AND slot = $3) AS mine
             FROM card77.glider_bets WHERE round_n = $1`, [r.n, p.id, slot])).rows[0];
        if (Date.now() >= r.starts_at) fail(409, 'Betting for that round has closed.');
        if (Number(sum.mine)) fail(409, 'You already placed this bet.');
        if (Number(sum.most) + most > maxRound) fail(409, 'This round is full. Try the next one.');
        await db.post(c, p.id, 'stake', -stake, 'glider:' + r.n);
        return (await c.query(
          `INSERT INTO card77.glider_bets (round_n, player_id, slot, stake, auto100, status, t)
           VALUES ($1, $2, $3, $4, $5, 'open', $6) RETURNING *`,
          [r.n, p.id, slot, stake, auto, Date.now()])).rows[0];
      });
      push();
      return view([bet], p.id);
    },

    /* until take-off a bet can be taken back. The bet is removed, so the box is free again; the ledger keeps both entries. */
    'POST /api/glider/cancel': async (req) => {
      const at = Date.now();
      const p = await auth(req, true);
      const body = await readBody(req);
      const n = body.n;
      const slot = slotOf(body);
      if (!Number.isSafeInteger(n)) fail(400, 'Bet not found.');
      const gone = await db.tx(async c => {
        const b = (await c.query(
          `DELETE FROM card77.glider_bets b USING card77.glider_rounds r
            WHERE r.n = b.round_n AND b.round_n = $1 AND b.player_id = $2 AND b.slot = $3
              AND b.status = 'open' AND r.starts_at > $4
            RETURNING b.stake`, [n, p.id, slot, at])).rows[0];
        if (b) await db.post(c, p.id, 'stake_back', Number(b.stake), 'glider:' + n);
        return b;
      });
      if (gone) push();
      const b = gone ? null : await resolve(n, p.id, slot, at, false);
      return view(b ? [b] : [], p.id);
    },

    'POST /api/glider/cashout': async (req) => {
      const at = Date.now();
      const p = await auth(req, true);
      const body = await readBody(req);
      const n = body.n;
      if (!Number.isSafeInteger(n)) fail(400, 'Bet not found.');
      const b = await resolve(n, p.id, slotOf(body), at, true);
      if (!b) fail(400, 'Bet not found.');
      return view([b], p.id);
    },
  };
  return { routes, live, settle };
};
Object.assign(module.exports, { crashFrom, multAt, flightMs });
