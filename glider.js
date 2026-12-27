'use strict';
/* Glider: a crash game with rounds shared by everyone. The multiplier climbs from 1.00x until the glider
   falls; cash out before that and the stake is paid times the multiplier. Rounds and bets live in PostgreSQL,
   so a restart, or two servers running side by side during a deploy, cannot lose or repeat a bet. */
const crypto = require('crypto');
const db = require('./db');

const RTP = 95;                  // percent of stakes that goes back to players on average, at any cash-out point
const GROWTH = 0.00006;          // per ms: 2x after about 12 s, 10x after 38 s
const MAX100 = 10000;            // multipliers are kept x100. Every flight ends at 100x and pays whoever is left.
const BET_MS = 7000, PAUSE_MS = 4000;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const xs = m100 => (m100 / 100).toFixed(2);

/* P(crash >= m) = 0.95 / m, so no cash-out point is better than another. The page repeats this sum to check a round. */
function crashFrom(proof) {
  const h = parseInt(sha('crash:' + proof).slice(0, 13), 16) / 2 ** 52;
  return Math.min(MAX100, Math.max(100, Math.floor(RTP / (1 - h))));
}
const multAt = ms => Math.min(MAX100, Math.floor(100 * Math.exp(GROWTH * Math.max(0, ms))));
const flightMs = crash100 => Math.ceil(Math.log(crash100 / 100) / GROWTH);

module.exports = function glider({ auth, canPlay, readBody, fail, kes, minStake, maxStake, float, paid, origin }) {
  const maxPay = Math.floor(float * 0.10);       // most one bet can pay; it cashes out by itself there
  const maxRound = Math.floor(float * 0.50);     // most all bets of one round can pay together

  /* ---- rounds: the next one is made when somebody needs it, so an empty site does no work ---- */
  let cur = null, making = null;
  const over = (r, now) => now >= r.crash_at + PAUSE_MS;
  async function round() {
    if (cur && !over(cur, Date.now())) return cur;
    making = making || makeRound().finally(() => { making = null; });
    return making;
  }
  async function makeRound() {
    const latest = async () => (await db.query('SELECT * FROM card77.glider_rounds ORDER BY n DESC LIMIT 1')).rows[0];
    let r = await latest();
    if (!r || over(r, Date.now())) {
      /* the crash point is fixed here, before betting opens. Only the seal leaves the server until the crash. */
      const n = r ? Number(r.n) + 1 : 1;
      const proof = n + ':' + crypto.randomBytes(32).toString('hex');
      const crash = crashFrom(proof);
      const opens = Date.now();
      const starts = opens + BET_MS;
      await db.query(
        'INSERT INTO card77.glider_rounds (n, opens_at, starts_at, crash_at, crash100, seal, proof) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (n) DO NOTHING',
        [n, opens, starts, starts + flightMs(crash), crash, sha(proof), proof]
      );
      r = await latest();
    }
    cur = r;
    return cur;
  }
  const phaseOf = (r, now) => now < r.starts_at ? 'bet' : now < r.crash_at ? 'fly' : 'crash';
  async function state() {
    const now = Date.now();
    const r = await round();
    const phase = phaseOf(r, now);
    const [board, past] = await Promise.all([bets(r.n), history(r, phase)]);
    const s = {
      now,
      n: Number(r.n),
      phase,
      seal: r.seal,
      opensAt: Number(r.opens_at),
      startsAt: Number(r.starts_at),
      past: past.map(xs),
      top: hist.top,
      ...board,
      watching: viewers.size,
      paid,
      minStakeKES: minStake / 100,
      maxStakeKES: maxStake / 100,
      maxPayKES: maxPay / 100,
    };
    if (phase === 'crash') {
      s.crash = xs(r.crash100);
      s.proof = r.proof;
    }
    return s;
  }
  /* other players are shown by a short code, never by name, email or number */
  const mask = id => { const h = sha('mask:' + String(id)); return h[0] + '***' + h[1]; };
  let seen = { n: 0, t: 0, value: null };
  async function bets(n) {
    if (seen.n === n && Date.now() - seen.t < 200) return seen.value;
    const t = Date.now();
    const rows = (await db.query(
      'SELECT player_id, stake, status, out100, paid, count(*) OVER () AS total, sum(paid) OVER ()::bigint AS won FROM card77.glider_bets WHERE round_n = $1 ORDER BY stake DESC, t LIMIT 30',
      [n]
    )).rows;
    seen = {
      n,
      t,
      value: {
        betCount: rows.length ? Number(rows[0].total) : 0,
        wonKES: kes(rows.length ? Number(rows[0].won || 0) : 0),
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
    const upTo = phase === 'crash' ? Number(r.n) : Number(r.n) - 1;
    const key = String(upTo);
    if (hist.key !== key) {
      const [rows, top] = await Promise.all([
        db.query('SELECT crash100 FROM card77.glider_rounds WHERE n <= $1 ORDER BY n DESC LIMIT 40', [upTo]),
        db.query("SELECT player_id, stake, out100, paid FROM card77.glider_bets WHERE status = 'won' ORDER BY out100 DESC LIMIT 10"),
      ]);
      hist = {
        key,
        rows: rows.rows.map(x => x.crash100),
        top: top.rows.map(b => ({
          who: mask(b.player_id),
          stakeKES: kes(b.stake),
          outX: xs(b.out100),
          paidKES: kes(b.paid),
        })),
      };
    }
    return hist.rows;
  }

  /* ---- live feed ---- */
  const viewers = new Set();
  let running = false, timer = null;
  async function run() {
    if (!viewers.size) { running = false; timer = null; return; }
    let wait = 2000;
    try {
      const s = await state(), line = 'data: ' + JSON.stringify(s) + '\n\n';
      for (const res of viewers) res.write(line);
      const next = s.phase === 'bet' ? Number(cur.starts_at) : s.phase === 'fly' ? Number(cur.crash_at) : Number(cur.crash_at) + PAUSE_MS;
      wait = Math.max(0, next - Date.now()) + 1;
      if (s.phase === 'crash') void settle();
    } catch (e) { console.error('Glider round failed, will retry:', e.message); }
    timer = setTimeout(run, wait);
  }
  /* a bet was placed or cashed out: show it to everyone, at most four times a second */
  let pushing = null;
  function push() {
    if (pushing || !viewers.size) return;
    pushing = setTimeout(async () => {
      pushing = null; seen.t = 0;
      try {
        const line = 'data: ' + JSON.stringify(await state()) + '\n\n';
        for (const res of viewers) res.write(line);
      } catch (e) { /* the next phase shows it */ }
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
    const beat = setInterval(() => res.write(':\n\n'), 20000);
    res.on('close', () => {
      viewers.delete(res);
      clearInterval(beat);
      if (!viewers.size && timer) { clearTimeout(timer); timer = null; running = false; }
    });
    if (!running) { running = true; run(); }
    else state().then(s => res.write('data: ' + JSON.stringify(s) + '\n\n')).catch(() => {});
  }

  /* ---- bets ---- */
  /* Decides one bet as of the time `at`. The row lock means it is paid once, whoever asks. */
  const resolve = (n, playerId, slot, at, manual) => db.tx(async c => {
    const uid = String(playerId);
    const b = (await c.query(
      'SELECT b.*, r.starts_at, r.crash_at, r.crash100 FROM card77.glider_bets b JOIN card77.glider_rounds r ON r.n = b.round_n WHERE b.round_n = $1 AND b.player_id = $2 AND b.slot = $3 FOR UPDATE OF b',
      [n, uid, slot]
    )).rows[0];
    if (!b || b.status !== 'open' || at < Number(b.starts_at)) return b;
    const down = at >= Number(b.crash_at);
    const reached = down ? b.crash100 : multAt(at - Number(b.starts_at));
    let out = null;
    if (b.auto100 <= reached) out = b.auto100;
    else if (!down && manual) out = reached;
    else if (!down) return b;
    b.status = out ? 'won' : 'lost';
    b.out100 = out;
    b.paid = out ? Math.floor(b.stake * out / 100) : 0;
    if (out) await db.post(c, uid, 'win', b.paid, 'glider:' + n);
    await c.query(
      'UPDATE card77.glider_bets SET status = $4, out100 = $5, paid = $6 WHERE round_n = $1 AND player_id = $2 AND slot = $3',
      [n, uid, slot, b.status, out, b.paid]
    );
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
        "SELECT b.round_n, b.player_id, b.slot FROM card77.glider_bets b JOIN card77.glider_rounds r ON r.n = b.round_n WHERE b.status = 'open' AND r.crash_at <= $1",
        [now]
      )).rows;
      for (const b of open) await resolve(Number(b.round_n), String(b.player_id), Number(b.slot), now, false);
    } catch (e) { console.error('Glider settlement failed, will retry:', e.message); }
    finally { settling = false; }
  }
  async function view(list, playerId) {
    const uid = String(playerId);
    const rows = (await db.query('SELECT balance FROM card77.players WHERE id = $1', [uid])).rows;
    const balance = rows.length ? Number(rows[0].balance) : 0;
    return {
      balanceKES: kes(balance),
      bets: list.map(b => ({
        n: Number(b.round_n),
        slot: Number(b.slot),
        stakeKES: kes(b.stake),
        autoX: xs(b.auto100),
        status: b.status,
        outX: b.out100 ? xs(b.out100) : null,
        paidKES: kes(b.paid),
      })),
    };
  }

  /* each player has two bet boxes per round */
  function slotOf(body) {
    const v = body.slot == null ? 1 : Number(body.slot);
    if (v !== 1 && v !== 2) fail(400, 'Unknown bet box.');
    return v;
  }

  const routes = {
    'GET /api/glider/state': async () => state(),

    'GET /api/glider/me': async (req) => {
      const p = await auth(req, true);
      const last = (await db.query(
        'SELECT round_n, slot FROM card77.glider_bets WHERE player_id = $1 AND round_n = (SELECT max(round_n) FROM card77.glider_bets WHERE player_id = $1) ORDER BY slot',
        [p.id]
      )).rows;
      const now = Date.now();
      const list = [];
      for (const b of last) list.push(await resolve(Number(b.round_n), p.id, Number(b.slot), now, false));
      return view(list, p.id);
    },

    'POST /api/glider/bet': async (req) => {
      if (!paid) fail(403, 'Real-money Glider rounds are not available yet.');
      const p = canPlay(await auth(req)), body = await readBody(req);
      const stake = Math.round(Number(body.stakeKES) * 100);
      if (!Number.isFinite(stake) || stake < minStake) fail(400, 'Minimum stake is KES ' + minStake / 100 + '.');
      if (stake > maxStake) fail(400, 'Maximum stake is KES ' + maxStake / 100 + '.');
      const slot = slotOf(body);
      const wanted = body.autoX == null ? MAX100 : Math.round(Number(body.autoX) * 100);
      if (!Number.isFinite(wanted) || wanted < 101) fail(400, 'Auto cash-out must be 1.01 or more.');
      const auto = Math.min(wanted, MAX100, Math.floor(maxPay * 100 / stake));
      const most = Math.floor(stake * auto / 100);
      const r = await round();
      const reqRound = Number(body.n);
      if (!Number.isSafeInteger(reqRound) || reqRound !== Number(r.n)) fail(409, 'Betting for that round has closed.');
      const bet = await db.tx(async c => {
        await c.query('SELECT 1 FROM card77.glider_rounds WHERE n = $1 FOR UPDATE', [r.n]);
        const sum = (await c.query(
          'SELECT coalesce(sum(stake * auto100 / 100), 0)::bigint AS most, count(*) FILTER (WHERE player_id = $2 AND slot = $3) AS mine FROM card77.glider_bets WHERE round_n = $1',
          [r.n, p.id, slot]
        )).rows[0];
        if (Date.now() >= Number(r.starts_at)) fail(409, 'Betting for that round has closed.');
        if (Number(sum.mine)) fail(409, 'You already placed this bet.');
        if (Number(sum.most) + most > maxRound) fail(409, 'This round is full. Try the next one.');
        await db.post(c, p.id, 'stake', -stake, 'glider:' + r.n);
        return (await c.query(
          "INSERT INTO card77.glider_bets (round_n, player_id, slot, stake, auto100, status, t) VALUES ($1, $2, $3, $4, $5, 'open', $6) RETURNING *",
          [r.n, p.id, slot, stake, auto, Date.now()]
        )).rows[0];
      });
      push();
      return view([bet], p.id);
    },

    /* until take-off a bet can be taken back. The bet is removed, so the box is free again; the ledger keeps both entries. */
    'POST /api/glider/cancel': async (req) => {
      const at = Date.now();
      const p = await auth(req, true), body = await readBody(req), n = Number(body.n), slot = slotOf(body);
      if (!Number.isSafeInteger(n)) fail(400, 'Bet not found.');
      const gone = await db.tx(async c => {
        const b = (await c.query(
          `DELETE FROM card77.glider_bets b USING card77.glider_rounds r
           WHERE r.n = b.round_n AND b.round_n = $1 AND b.player_id = $2 AND b.slot = $3 AND b.status = 'open' AND r.starts_at > $4
           RETURNING b.stake`,
          [n, p.id, slot, at]
        )).rows[0];
        if (b) await db.post(c, p.id, 'stake_back', b.stake, 'glider:' + n);
        return b;
      });
      if (gone) push();
      const b = gone ? null : await resolve(n, p.id, slot, at, false);
      return view(b ? [b] : [], p.id);
    },

    'POST /api/glider/cashout': async (req) => {
      const at = Date.now();
      const p = await auth(req, true), body = await readBody(req), n = Number(body.n);
      if (!Number.isSafeInteger(n)) fail(400, 'Bet not found.');
      const b = await resolve(n, p.id, slotOf(body), at, true);
      if (!b) fail(400, 'Bet not found.');
      return view([b], p.id);
    },
  };
  return { routes, live, settle };
};
Object.assign(module.exports, { crashFrom, multAt, flightMs });
