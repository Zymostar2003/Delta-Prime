'use strict';
/* card77 server v0.2. Wallets, deposits and withdrawals are in PostgreSQL (db.js). Rounds in play are in memory. */
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const TEST_MODE = process.env.TEST_MODE !== 'false';
const LIVE = process.env.DARAJA_ENV === 'production';   // real M-Pesa money
const refuse = msg => { console.error('Refusing to start: ' + msg); process.exit(1); };
if (LIVE && TEST_MODE) refuse('set TEST_MODE=false with DARAJA_ENV=production.');
if (!process.env.DATABASE_URL) refuse('set DATABASE_URL to your PostgreSQL connection string.');
/* Lexicon and Glider are games of chance. Real-money rounds stay off until the owner, licensed and ready, turns them on. */
const LEXICON_PAID = !LIVE || process.env.LEXICON_REAL_MONEY === 'true';
const GLIDER_PAID = !LIVE || process.env.GLIDER_REAL_MONEY === 'true';
const ORIGIN = process.env.ALLOW_ORIGIN || '*';

/* ---- game settings (money is stored in cents: KES 1 = 100) ---- */
const FLOAT = Number(process.env.HOUSE_FLOAT_KES || 5000) * 100;
const CFG = {
  lexPayout: 1.9, cards: 10, winners: 5,   // 50% to win at 1.9x: 95% goes back to players on average
  minStake: 10 * 100,
  maxStake: Math.floor(FLOAT * 0.02),   // worst-case loss per round stays at 2% of the float
  lexPickMs: 120000,
  startBalance: 1000 * 100, maxTopUp: 5000 * 100,
  flagAfterRounds: 50, flagWinRate: 0.75,
};

/* ---- memory only: rounds in play and rate limits ---- */
const rounds = new Map();     // roundId -> round (memory only)
const openRound = new Map();  // playerId -> roundId
const lastReq = new Map();    // playerId -> time of last request
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const kes = c => (c / 100).toFixed(2);

/* ---- helpers ---- */
const rnd = n => crypto.randomInt(n);
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fail = (code, msg) => { throw new HttpError(code, msg); };
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 10000) { reject(new HttpError(413, 'Body too large.')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(new HttpError(400, 'Invalid JSON.')); } });
  });
}
/* ---- sign-in: verify Firebase ID tokens ---- */
const FB_PROJECT = (process.env.FIREBASE_PROJECT_ID || 'syntheticindexchart-cbc29').trim();
const FB_CERTS_URL = process.env.FIREBASE_CERTS_URL || 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certCache = { keys: {}, exp: 0 };
async function firebaseKeys() {
  if (Date.now() < certCache.exp && Object.keys(certCache.keys).length) return certCache.keys;
  const r = await fetch(FB_CERTS_URL, { signal: AbortSignal.timeout(10000) });
  const keys = await r.json(), m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  certCache = { keys, exp: Date.now() + (m ? Number(m[1]) : 3600) * 1000 };
  return keys;
}
async function verifyFirebaseToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) fail(401, 'Not signed in.');
  let header, payload;
  try { header = JSON.parse(Buffer.from(parts[0], 'base64url')); payload = JSON.parse(Buffer.from(parts[1], 'base64url')); }
  catch (e) { fail(401, 'Not signed in.'); }
  if (header.alg !== 'RS256' || !header.kid) fail(401, 'Not signed in.');
  let keys;
  try { keys = await firebaseKeys(); } catch (e) { console.error('Could not fetch Google sign-in keys:', e.message); fail(503, 'Sign-in check unavailable. Try again.'); }
  const pem = keys[header.kid];
  if (!pem) fail(401, 'Not signed in.');
  let ok = false;
  try { ok = crypto.createVerify('RSA-SHA256').update(parts[0] + '.' + parts[1]).verify(new crypto.X509Certificate(pem).publicKey, Buffer.from(parts[2], 'base64url')); } catch (e) {}
  const now = Math.floor(Date.now() / 1000);
  if (!ok || payload.aud !== FB_PROJECT || payload.iss !== 'https://securetoken.google.com/' + FB_PROJECT
      || !payload.sub || String(payload.sub).length > 128 || !(payload.exp > now) || payload.iat > now + 60) fail(401, 'Not signed in.');
  return payload;
}
/* urgent: skips the request limit, for a cash-out that must not be turned away */
async function auth(req, urgent) {
  const payload = await verifyFirebaseToken((req.headers.authorization || '').replace('Bearer ', ''));
  const id = payload.sub, now = Date.now();
  if (!urgent) {
    if (now - (lastReq.get(id) || 0) < 250) fail(429, 'Too many requests.');
    lastReq.set(id, now);
  }
  const contact = payload.email || payload.phone_number || null, tokPhone = normPhone(payload.phone_number);
  let p = await getPlayer(id);
  if (!p) {
    await db.tx(async c => {
      const made = await c.query('INSERT INTO card77.players (id, contact) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, contact]);
      if (made.rowCount && TEST_MODE) await db.post(c, id, 'test_credit', CFG.startBalance, 'welcome');
    });
    p = await getPlayer(id);
  }
  if (contact && contact !== p.contact) await db.query('UPDATE card77.players SET contact = $2 WHERE id = $1', [id, contact]);
  p.email = payload.email || null;
  p.emailOk = !MAIL.on || !payload.email || payload.email_verified === true || p.email_ok === payload.email;
  if (!p.phone && tokPhone && await claimPhone(id, tokPhone)) p.phone = tokPhone;
  return p;
}
const getPlayer = async id => (await db.query('SELECT * FROM card77.players WHERE id = $1', [id])).rows[0];
/* saves the number only if the player has none yet; false if another account has it */
async function claimPhone(id, phone) {
  try { await db.query('UPDATE card77.players SET phone = $2 WHERE id = $1 AND phone IS NULL', [id, phone]); return true; }
  catch (e) { if (e.code === '23505') return false; throw e; }
}

/* ---- email codes (sent by Brevo). Without these settings, no code is asked for. ---- */
const MAIL = { base: process.env.BREVO_BASE || 'https://api.brevo.com', key: (process.env.BREVO_API_KEY || '').trim(), from: (process.env.EMAIL_FROM || '').trim(),
  liveMs: 600000, againMs: 60000, tries: 5, perPlayer: 5, perDay: Number(process.env.EMAIL_DAILY_LIMIT || 280) };
MAIL.on = !!(MAIL.key && MAIL.from);
async function sendCode(email, code) {
  const r = await fetch(MAIL.base + '/v3/smtp/email', { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'api-key': MAIL.key, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ sender: { name: 'Bingbet', email: MAIL.from }, to: [{ email }], subject: code + ' is your Bingbet code',
      textContent: 'Your Bingbet code is ' + code + '. It works for 10 minutes.\n\nNever share this code. If you did not ask for it, ignore this email.',
      htmlContent: '<div style="font-family:sans-serif;max-width:420px;margin:auto;padding:24px;color:#10231b"><h2 style="margin:0 0 12px">Bingbet</h2><p>Your code is</p><p style="font-size:34px;font-weight:bold;letter-spacing:6px;margin:12px 0">' + code + '</p><p>It works for 10 minutes.</p><p style="color:#5b6b63">Never share this code. If you did not ask for it, ignore this email.</p></div>' }) });
  if (!r.ok) throw new Error('email service answered ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

/* ---- signing in with a phone number: Firebase checks the password of the email account that owns it ---- */
const FB_API = process.env.FIREBASE_AUTH_BASE || 'https://identitytoolkit.googleapis.com';
const FB_WEB_KEY = process.env.FIREBASE_WEB_KEY || 'AIzaSyC3EsZVnlWkZY85kE9wMnt-zC1qE7NcaEM';   // public, the same as in index.html
async function firebase(action, body) {
  try {
    const r = await fetch(FB_API + '/v1/accounts:' + action + '?key=' + FB_WEB_KEY, { method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    return r.ok ? j : { error: String(j.error && j.error.message || r.status) };
  } catch (e) { return { error: e.message }; }
}
const phoneTries = new Map();     // number -> { n, until }: 8 tries in 15 minutes, right or wrong
function limitPhone(phone) {
  const now = Date.now(), t = phoneTries.get(phone);
  if (!t || now > t.until) phoneTries.set(phone, { n: 1, until: now + 900000 });
  else if (++t.n > 8) fail(429, 'Too many tries with this number. Wait 15 minutes, or sign in with your email.');
}
const emailOwner = async phone => (await db.query("SELECT id, contact FROM card77.players WHERE phone = $1 AND contact LIKE '%@%'", [phone])).rows[0];

/* ---- taking a break: chosen by the player, and it cannot be shortened ---- */
const BREAK_DAYS = [1, 7, 30, 180];
function canPlay(p) {     // deposits and money bets
  if (!p.emailOk) fail(403, 'Confirm your email first. Reload the page to get your code.');
  if (p.break_until > Date.now()) fail(403, 'You are taking a break until ' + new Date(p.break_until).toLocaleString('en-GB', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + '.');
  return p;
}

/* ---- M-Pesa (Daraja STK Push) ---- */
const DARAJA = {
  base: process.env.DARAJA_BASE || (process.env.DARAJA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke'),
  key: (process.env.DARAJA_CONSUMER_KEY || '').trim(), secret: (process.env.DARAJA_CONSUMER_SECRET || '').trim(),
  shortcode: (process.env.DARAJA_SHORTCODE || '').trim(), passkey: (process.env.DARAJA_PASSKEY || '').trim(),
  txnType: process.env.DARAJA_TXN_TYPE || 'CustomerPayBillOnline',        // till numbers: CustomerBuyGoodsOnline
  partyB: (process.env.DARAJA_PARTYB || process.env.DARAJA_SHORTCODE || '').trim(),      // for a till, this is the till number
  publicUrl: (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/$/, ''),
};
let lastStk = null;   // last M-Pesa result, shown on /api/health to help testing (no secrets)
let CALLBACK_SECRET = process.env.CALLBACK_SECRET;   // if not set, start() makes one and keeps it in the database
const DEP = { min: 10 * 100, max: 10000 * 100, pendingMs: 120000, queryAfterMs: Number(process.env.QUERY_AFTER_MS || 20000) };
let tokenCache = { value: null, exp: 0 };
const stamp = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14);   // Nairobi time
const stkPassword = ts => Buffer.from(DARAJA.shortcode + DARAJA.passkey + ts).toString('base64');
function normPhone(v) {
  const d = String(v || '').replace(/\D/g, ''), n = d.length >= 9 ? '254' + d.slice(-9) : '';
  return /^254[17]\d{8}$/.test(n) ? n : null;
}
function missingSettings() {
  return [['DARAJA_CONSUMER_KEY', DARAJA.key], ['DARAJA_CONSUMER_SECRET', DARAJA.secret], ['DARAJA_SHORTCODE', DARAJA.shortcode],
          ['DARAJA_PASSKEY', DARAJA.passkey], ['PUBLIC_URL', DARAJA.publicUrl]].filter(x => !x[1]).map(x => x[0]);
}
async function darajaToken() {
  if (tokenCache.value && Date.now() < tokenCache.exp) return tokenCache.value;
  const r = await fetch(DARAJA.base + '/oauth/v1/generate?grant_type=client_credentials', {
    headers: { Authorization: 'Basic ' + Buffer.from(DARAJA.key + ':' + DARAJA.secret).toString('base64') }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) { console.error('Daraja auth failed, status', r.status); fail(502, 'M-Pesa is unavailable. Try again shortly.'); }
  tokenCache = { value: j.access_token, exp: Date.now() + (Number(j.expires_in || 3600) - 60) * 1000 };
  return tokenCache.value;
}
async function daraja(pathname, body) {
  const missing = missingSettings();
  if (missing.length) { console.error('M-Pesa settings missing:', missing.join(', ')); fail(503, 'M-Pesa is not configured yet.' + (TEST_MODE ? ' Missing: ' + missing.join(', ') : '')); }
  try {
    const r = await fetch(DARAJA.base + pathname, { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + await darajaToken(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return await r.json().catch(() => ({}));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    console.error('Daraja network error:', e.message); fail(502, 'M-Pesa is unavailable. Try again shortly.');
  }
}
const localPhone = ph => ph ? '0' + ph.slice(3) : null;
const pendingWithdrawals = async (c, id) => (await c.query("SELECT count(*) AS n, coalesce(sum(amount), 0)::bigint AS total FROM card77.withdrawals WHERE player_id = $1 AND status IN ('pending', 'review')", [id])).rows[0];
const lockDeposit = async (c, id) => (await c.query('SELECT * FROM card77.deposits WHERE id = $1 FOR UPDATE', [id])).rows[0];
/* the row lock means a callback and a status check arriving together can only credit once */
const settleDeposit = (id, ok, receipt, desc) => db.tx(async c => {
  const dep = await lockDeposit(c, id);
  /* duplicates are harmless; a confirmed payment still counts after an earlier "failed" */
  if (!dep || (dep.status !== 'pending' && !(ok && dep.status === 'failed'))) return;
  let status = 'failed';
  if (ok) {
    const used = await c.query('SELECT 1 FROM card77.deposits WHERE receipt = $1', [receipt]);
    status = used.rows.length ? 'duplicate' : 'paid';
    if (status === 'paid') await db.post(c, dep.player_id, 'deposit', dep.amount, receipt);
  }
  await c.query('UPDATE card77.deposits SET status = $2, receipt = $3, result_desc = $4 WHERE id = $1', [id, status, status === 'paid' ? receipt : null, desc || null]);
});
/* Only these codes mean the payment is over. Anything else (such as 4999, still processing) stays pending. */
const STK_FAILED = new Set(['1', '1001', '1019', '1025', '1032', '1037', '2001', '9999']);
async function queryDeposit(dep) {     // callback missing? ask Safaricom directly
  const now = Date.now(), age = now - dep.created_at, ts = stamp();
  if (dep.status !== 'pending' || age < DEP.queryAfterMs) return;
  try {
    const mine = await db.query('UPDATE card77.deposits SET last_query = $2 WHERE id = $1 AND last_query <= $3', [dep.id, now, now - Math.max(10000, Math.floor(age / 10))]);
    if (!mine.rowCount) return;     // checked a moment ago
    const j = await daraja('/mpesa/stkpushquery/v1/query', { BusinessShortCode: DARAJA.shortcode, Password: stkPassword(ts), Timestamp: ts, CheckoutRequestID: dep.id });
    const code = String(j.ResultCode);
    if (code === '0') await settleDeposit(dep.id, true, 'Q-' + dep.id, j.ResultDesc);
    else if (STK_FAILED.has(code)) await settleDeposit(dep.id, false, null, j.ResultDesc);
  } catch (e) { console.error('Deposit check failed, will retry:', dep.id, e.message); }
}
/* keeps checking for a day, even if the player closed the page */
let sweeping = false;
async function sweep() {
  if (sweeping || missingSettings().length) return;
  sweeping = true;
  try { for (const d of (await db.query("SELECT * FROM card77.deposits WHERE status = 'pending' AND created_at > $1 ORDER BY created_at", [Date.now() - 86400000])).rows) await queryDeposit(d); }
  catch (e) { console.error('Deposit sweep failed, will retry:', e.message); }
  finally { sweeping = false; }
}

/* ---- withdrawals are requested by players and paid by the owner from the admin page ---- */
const WD_MIN = Number(process.env.WITHDRAW_MIN_KES || 50) * 100;
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
function adminOk(req) {
  const a = Buffer.from(String(req.headers['x-admin-key'] || '')), b = Buffer.from(ADMIN_KEY);
  return ADMIN_KEY.length >= 12 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
const ADMIN_HTML = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Withdrawals</title>
<body style="font:16px system-ui;background:#0f1511;color:#fff;padding:16px;max-width:520px;margin:auto">
<h3>Withdrawals waiting</h3><input id=k type=password placeholder="Admin key" style="width:100%;padding:12px;margin-bottom:8px;box-sizing:border-box">
<button onclick=load() style="padding:12px;width:100%">Load</button><div id=o></div>
<script>
const K=()=>document.getElementById('k').value;
async function call(p,b){const r=await fetch(p,{method:b?'POST':'GET',headers:{'x-admin-key':K(),'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});return r.ok?r.json():Promise.reject(r.status);}
async function load(){const o=document.getElementById('o');o.textContent='';let d;try{d=await call('/api/admin/withdrawals');}catch(e){o.textContent='Wrong key or not enabled.';return;}
if(!d.items.length)o.textContent='Nothing waiting.';
d.items.forEach(w=>{const c=document.createElement('div');c.style.cssText='border:1px solid #25362b;border-radius:8px;padding:12px;margin:10px 0';
c.textContent=(w.test?'[TEST MONEY - do not pay] ':'')+'KES '+w.amountKES+' to '+w.phone+(w.flagged?'  [FLAGGED - check first]':'');
const a=document.createElement('button'),r=document.createElement('button');a.textContent='Mark paid';r.textContent='Reject and refund';a.style.cssText=r.style.cssText='display:block;width:100%;padding:10px;margin-top:8px';
a.onclick=async()=>{const x=prompt('M-Pesa receipt code you sent (optional)')||'';await call('/api/admin/withdrawals/resolve',{id:w.id,action:'paid',receipt:x});load();};
r.onclick=async()=>{if(confirm('Refund this to the player wallet?')){await call('/api/admin/withdrawals/resolve',{id:w.id,action:'reject'});load();}};
c.append(a,r);o.append(c);});}
</script>`;

/* ---- routes ---- */
const routes = {
  'GET /api/health': async () => ({ ok: true, lastStk, missingMpesaSettings: missingSettings(), testMode: TEST_MODE, lexiconPaid: LEXICON_PAID, gliderPaid: GLIDER_PAID, minStakeKES: CFG.minStake / 100, maxStakeKES: CFG.maxStake / 100 }),

  'GET /api/wallet': async (req) => {
    const p = (await auth(req));
    const wd = await pendingWithdrawals(db, p.id);
    const recent = (await db.query('SELECT t, type, amount FROM card77.ledger WHERE player_id = $1 ORDER BY id DESC LIMIT 20', [p.id])).rows;
    return { balanceKES: kes(p.balance), phone: localPhone(p.phone), email: p.email, needCode: !p.emailOk, withdrawPendingKES: wd.n ? kes(wd.total) : null, breakUntil: p.break_until > Date.now() ? p.break_until : null, recent: recent.map(e => ({ t: e.t, type: e.type, amountKES: kes(e.amount) })) };
  },

  'GET /api/history': async (req) => {
    const p = await auth(req);
    const [bets, moves] = await Promise.all([
      db.query(`SELECT * FROM (
          (SELECT 'Glider' AS game, t, stake, status, out100, paid FROM card77.glider_bets WHERE player_id = $1 ORDER BY round_n DESC LIMIT 50)
          UNION ALL
          (SELECT 'Lexicon', t, stake, CASE WHEN paid > 0 THEN 'won' ELSE 'lost' END, NULL, paid FROM card77.lexicon_rounds WHERE player_id = $1 ORDER BY t DESC LIMIT 50)
        ) b ORDER BY t DESC LIMIT 50`, [p.id]),
      db.query(`SELECT * FROM (
          (SELECT l.t, l.type, l.amount, coalesce(w.status, 'done') AS status FROM card77.ledger l LEFT JOIN card77.withdrawals w ON w.id = l.ref AND l.type = 'withdraw_hold'
            WHERE l.player_id = $1 AND l.type NOT IN ('stake', 'win') ORDER BY l.id DESC LIMIT 50)
          UNION ALL
          (SELECT created_at, 'deposit', amount, status FROM card77.deposits WHERE player_id = $1 AND status <> 'paid' ORDER BY created_at DESC LIMIT 20)
        ) m ORDER BY t DESC LIMIT 50`, [p.id])]);
    return { bets: bets.rows.map(b => ({ game: b.game, t: b.t, stakeKES: kes(b.stake), status: b.status, outX: b.out100 ? kes(b.out100) : null, paidKES: kes(b.paid) })),
      moves: moves.rows.map(m => ({ t: m.t, type: m.type, amountKES: kes(m.amount), status: m.status })) };
  },

  'POST /api/break': async (req) => {
    const p = await auth(req), days = (await readBody(req)).days;
    if (!BREAK_DAYS.includes(days)) fail(400, 'Choose how long your break should be.');
    const r = await db.query('UPDATE card77.players SET break_until = GREATEST(break_until, $2) WHERE id = $1 RETURNING break_until', [p.id, Date.now() + days * 86400000]);
    return { breakUntil: r.rows[0].break_until };
  },

  'POST /api/profile': async (req) => {
    const p = await auth(req, true), phone = normPhone((await readBody(req)).phone);
    if (!phone) fail(400, 'Enter a valid Safaricom number, for example 0712345678.');
    try {
      await db.tx(async c => {
        const cur = (await c.query('SELECT phone FROM card77.players WHERE id = $1 FOR UPDATE', [p.id])).rows[0];
        if (cur.phone && cur.phone !== phone && (await c.query("SELECT 1 FROM card77.deposits WHERE player_id = $1 AND status = 'paid' LIMIT 1", [p.id])).rows.length)
          fail(403, 'Your number is locked after your first deposit. Contact support to change it.');
        /* an account that never confirmed its email and never held money cannot keep someone else's number */
        if (MAIL.on) await c.query(`UPDATE card77.players o SET phone = NULL WHERE o.phone = $2 AND o.id <> $1 AND o.contact LIKE '%@%' AND o.email_ok IS DISTINCT FROM o.contact
          AND NOT EXISTS (SELECT 1 FROM card77.ledger l WHERE l.player_id = o.id AND l.type <> 'test_credit')
          AND NOT EXISTS (SELECT 1 FROM card77.deposits d WHERE d.player_id = o.id AND d.status IN ('pending', 'paid'))`, [p.id, phone]);
        await c.query('UPDATE card77.players SET phone = $2 WHERE id = $1', [p.id, phone]);
      });
    } catch (e) { if (e.code === '23505') fail(409, 'That number is already registered to another account.'); throw e; }
    return { phone: localPhone(phone) };
  },

  'POST /api/email/send': async (req) => {
    const p = await auth(req, true), now = Date.now(), day = Math.floor(now / 86400000);
    if (p.emailOk) return { done: true };
    const old = (await db.query('SELECT * FROM card77.email_codes WHERE player_id = $1', [p.id])).rows[0];
    if (old && old.email === p.email && now - old.sent_at < MAIL.againMs) return { waitMs: MAIL.againMs - (now - old.sent_at) };     // it is on its way
    if (old && old.day === day && old.sent >= MAIL.perPlayer) fail(429, 'You have asked for too many codes today. Try again tomorrow.');
    if ((await db.query('SELECT coalesce(sum(sent), 0)::int AS n FROM card77.email_codes WHERE day = $1', [day])).rows[0].n >= MAIL.perDay) { console.error('Email limit for today reached.'); fail(503, 'We cannot send more codes today. Try again tomorrow.'); }
    const code = String(crypto.randomInt(1000000)).padStart(6, '0');
    const mine = await db.query(`INSERT INTO card77.email_codes AS e (player_id, email, hash, sent_at, day) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (player_id) DO UPDATE SET email = $2, hash = $3, tries = 0, sent_at = $4, day = $5, sent = CASE WHEN e.day = $5 THEN e.sent + 1 ELSE 1 END
      WHERE e.sent_at = $6`, [p.id, p.email, sha(p.id + ':' + code), now, day, old ? old.sent_at : -1]);
    if (!mine.rowCount) return { waitMs: MAIL.againMs };     // two requests at once: one email
    try { await sendCode(p.email, code); }
    catch (e) {
      console.error('Could not send a code:', e.message);
      await db.query('UPDATE card77.email_codes SET sent_at = 0, hash = $2 WHERE player_id = $1', [p.id, '']);
      fail(503, 'We could not send the code. Try again in a few minutes.');
    }
    return { sent: true, waitMs: MAIL.againMs };
  },

  'POST /api/email/confirm': async (req) => {
    const p = await auth(req, true), code = String((await readBody(req)).code || '').replace(/\D/g, '');
    if (p.emailOk) return { done: true };
    if (code.length !== 6) fail(400, 'Type the 6-digit code from the email.');
    /* counted before it is compared, so guesses sent together cannot pass the limit */
    const r = (await db.query('UPDATE card77.email_codes SET tries = tries + 1 WHERE player_id = $1 AND email = $2 AND tries < $3 AND sent_at > $4 RETURNING hash', [p.id, p.email, MAIL.tries, Date.now() - MAIL.liveMs])).rows[0];
    if (!r) fail(400, 'That code is no longer valid. Send a new one.');
    if (r.hash !== sha(p.id + ':' + code)) fail(400, 'That code is wrong. Check the newest email.');
    await db.query('UPDATE card77.players SET email_ok = $2 WHERE id = $1', [p.id, p.email]);
    await db.query('UPDATE card77.email_codes SET hash = $2 WHERE player_id = $1', [p.id, '']);
    return { done: true };
  },

  /* gives back the email only after Firebase accepts the password, then the page signs in with it */
  'POST /api/login': async (req) => {
    const b = await readBody(req), phone = normPhone(b.phone), wrong = 'Wrong phone number or password.';
    if (!phone || typeof b.password !== 'string' || !b.password) fail(400, wrong);
    limitPhone(phone);
    const who = await emailOwner(phone);
    if (!who) fail(400, wrong);
    const r = await firebase('signInWithPassword', { email: who.contact, password: b.password, returnSecureToken: true });
    if (r.localId === who.id) return { email: who.contact };
    if (/^(INVALID_|EMAIL_NOT_FOUND|MISSING_PASSWORD)/.test(r.error || '') || r.localId) fail(400, wrong);
    if (/^TOO_MANY/.test(r.error)) fail(429, 'Too many tries. Wait a few minutes, or sign in with your email.');
    console.error('Phone sign-in failed:', r.error); fail(503, 'Phone sign-in is not available right now. Sign in with your email.');
  },

  /* the same answer whether or not the number is known */
  'POST /api/forgot': async (req) => {
    const phone = normPhone((await readBody(req)).phone);
    if (!phone) fail(400, 'Enter a Kenyan number, like 0712345678.');
    limitPhone(phone);
    const who = await emailOwner(phone);
    if (who) firebase('sendOobCode', { requestType: 'PASSWORD_RESET', email: who.contact }).then(r => { if (r.error) console.error('Password email failed:', r.error); });
    return { ok: true };
  },

  'POST /api/withdraw/request': async (req) => {
    const p = await auth(req), amt = Math.round(Number((await readBody(req)).amountKES) * 100);
    if (!p.phone) fail(400, 'Make a deposit first so we know your M-Pesa number.');
    if (!Number.isFinite(amt) || amt % 100 !== 0 || amt < WD_MIN) fail(400, 'Minimum withdrawal is KES ' + WD_MIN / 100 + ', in whole shillings.');
    const out = await db.tx(async c => {
      const cur = (await c.query('SELECT * FROM card77.players WHERE id = $1 FOR UPDATE', [p.id])).rows[0];
      if ((await pendingWithdrawals(c, p.id)).n >= 3) fail(429, 'You already have withdrawals being processed.');
      const id = crypto.randomUUID(), balance = await db.post(c, p.id, 'withdraw_hold', -amt, id);
      await c.query('INSERT INTO card77.withdrawals (id, player_id, amount, phone, status, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [id, p.id, amt, cur.phone, cur.flagged ? 'review' : 'pending', Date.now()]);
      return { balance, pending: (await pendingWithdrawals(c, p.id)).total };
    });
    return { message: 'Your withdrawal of KES ' + kes(amt) + ' is being processed.', balanceKES: kes(out.balance), withdrawPendingKES: kes(out.pending) };
  },

  'GET /api/admin/withdrawals': async (req) => {
    if (!adminOk(req)) fail(404, 'Not found.');
    const open = (await db.query("SELECT w.*, p.flagged FROM card77.withdrawals w JOIN card77.players p ON p.id = w.player_id WHERE w.status IN ('pending', 'review') ORDER BY w.created_at")).rows;
    return { items: open.map(w => ({ id: w.id, phone: localPhone(w.phone), amountKES: kes(w.amount), status: w.status, at: w.created_at, test: !LIVE, flagged: w.flagged })) };
  },
  'POST /api/admin/withdrawals/resolve': async (req) => {
    if (!adminOk(req)) fail(404, 'Not found.');
    const b = await readBody(req);
    if (b.action !== 'paid' && b.action !== 'reject') fail(400, 'Unknown action.');
    await db.tx(async c => {
      const w = (await c.query('SELECT * FROM card77.withdrawals WHERE id = $1 FOR UPDATE', [String(b.id)])).rows[0];
      if (!w || (w.status !== 'pending' && w.status !== 'review')) fail(400, 'Withdrawal not found.');
      if (b.action === 'reject') await db.post(c, w.player_id, 'withdraw_refund', w.amount, w.id);
      await c.query('UPDATE card77.withdrawals SET status = $2, receipt = $3, resolved_at = $4 WHERE id = $1',
        [w.id, b.action === 'paid' ? 'paid' : 'rejected', b.action === 'paid' ? String(b.receipt || '').slice(0, 40) : null, Date.now()]);
    });
    return { ok: true };
  },

  'POST /api/wallet/test-topup': async (req) => {
    if (!TEST_MODE) fail(403, 'Test top-ups are disabled.');
    const p = (await auth(req)), amt = Math.round(Number((await readBody(req)).amountKES) * 100);
    if (!Number.isFinite(amt) || amt <= 0 || amt > CFG.maxTopUp) fail(400, 'Enter an amount up to KES ' + CFG.maxTopUp / 100 + '.');
    return { balanceKES: kes(await db.tx(c => db.post(c, p.id, 'test_credit', amt, 'topup'))) };
  },

  'POST /api/deposit/start': async (req) => {
    const p = canPlay(await auth(req)), b = await readBody(req), phone = p.phone || normPhone(b.phoneNumber), amt = Math.round(Number(b.amountKES) * 100), now = Date.now();
    if (!phone) fail(400, 'Enter a valid Safaricom number, for example 0712345678.');
    if (!Number.isFinite(amt) || amt % 100 !== 0 || amt < DEP.min || amt > DEP.max) fail(400, 'Deposit between KES ' + DEP.min / 100 + ' and KES ' + DEP.max / 100 + ', in whole shillings.');
    if (!p.phone && !await claimPhone(p.id, phone)) fail(409, 'That number is already registered to another account.');
    if ((await db.query("SELECT 1 FROM card77.deposits WHERE player_id = $1 AND status = 'pending' AND created_at > $2 LIMIT 1", [p.id, now - DEP.pendingMs])).rows.length) fail(429, 'Finish the M-Pesa prompt on your phone, or wait 2 minutes.');
    const ts = stamp();
    const j = await daraja('/mpesa/stkpush/v1/processrequest', {
      BusinessShortCode: DARAJA.shortcode, Password: stkPassword(ts), Timestamp: ts, TransactionType: DARAJA.txnType,
      Amount: amt / 100, PartyA: phone, PartyB: DARAJA.partyB, PhoneNumber: phone,
      CallBackURL: DARAJA.publicUrl + '/api/mpesa/callback/' + CALLBACK_SECRET, AccountReference: 'BINGBET', TransactionDesc: 'Wallet top-up' });
    if (String(j.ResponseCode) !== '0' || !j.CheckoutRequestID) {
      console.error('STK push rejected:', j.errorCode || j.ResponseCode, j.errorMessage || j.ResponseDescription);
      lastStk = { at: new Date().toISOString(), stage: 'push', code: j.errorCode || j.ResponseCode, desc: j.errorMessage || j.ResponseDescription };
      fail(502, "Couldn't send the M-Pesa prompt. Check the number and try again.");
    }
    try { await db.query("INSERT INTO card77.deposits (id, player_id, amount, phone, status, created_at) VALUES ($1, $2, $3, $4, 'pending', $5)", [j.CheckoutRequestID, p.id, amt, phone, now]); }
    catch (e) { console.error('DEPOSIT NOT SAVED, credit by hand if it was paid:', j.CheckoutRequestID, 'player', p.id, 'KES', kes(amt)); throw e; }
    return { depositId: j.CheckoutRequestID, message: 'Check your phone and enter your M-Pesa PIN.' };
  },

  'POST /api/deposit/status': async (req) => {
    const p = (await auth(req)), id = String((await readBody(req)).depositId);
    const load = async () => (await db.query('SELECT * FROM card77.deposits WHERE id = $1 AND player_id = $2', [id, p.id])).rows[0];
    let dep = await load();
    if (!dep) fail(404, 'Deposit not found.');
    if (dep.status === 'pending') { await queryDeposit(dep); dep = await load(); }
    return { status: dep.status, reason: dep.result_desc || null, balanceKES: kes((await getPlayer(p.id)).balance) };
  },

  'POST /api/mpesa/callback': async (req) => {     // only reached with the secret in the address
    const cb = ((await readBody(req)).Body || {}).stkCallback || {}, id = String(cb.CheckoutRequestID);
    console.log('STK callback:', id, 'code', cb.ResultCode, '-', cb.ResultDesc);
    lastStk = { at: new Date().toISOString(), stage: 'callback', code: cb.ResultCode, desc: cb.ResultDesc };
    const dep = (await db.query('SELECT * FROM card77.deposits WHERE id = $1', [id])).rows[0];
    if (!dep) console.error('Callback for an unknown deposit:', id);
    else if (Number(cb.ResultCode) === 0) {
      const items = (cb.CallbackMetadata && cb.CallbackMetadata.Item) || [], get = n => (items.find(i => i.Name === n) || {}).Value;
      const paid = Math.round(Number(get('Amount')) * 100), receipt = String(get('MpesaReceiptNumber') || '');
      if (receipt && paid === dep.amount) await settleDeposit(id, true, receipt, cb.ResultDesc);
      else {
        const held = await db.query("UPDATE card77.deposits SET status = 'review', result_desc = 'Amount or receipt mismatch' WHERE id = $1 AND status IN ('pending', 'failed')", [id]);
        if (held.rowCount) console.error('Deposit needs manual review:', id);
      }
    } else await settleDeposit(id, false, null, cb.ResultDesc);
    return { ResultCode: 0, ResultDesc: 'Accepted' };   // acknowledge so Safaricom stops retrying
  },

  'POST /api/lexicon/start': async (req) => {
    if (!LEXICON_PAID) fail(403, 'Real-money Lexicon rounds are not available yet.');
    const p = canPlay(await auth(req)), stake = Math.round(Number((await readBody(req)).stakeKES) * 100);
    if (!Number.isFinite(stake) || stake < CFG.minStake) fail(400, 'Minimum stake is KES ' + CFG.minStake / 100 + '.');
    if (stake > CFG.maxStake) fail(400, 'Maximum stake is KES ' + CFG.maxStake / 100 + '.');
    if (stake > p.balance) fail(400, 'Insufficient balance.');
    const old = openRound.get(p.id); if (old) rounds.delete(old);   // an unplayed round is dropped, nothing charged
    /* The winners are fixed here, before the pick. The player gets only the seal (a hash) now and the
       proof after picking, so they can check that nothing was changed. Never send or log the proof earlier. */
    const spots = Array.from({ length: CFG.cards }, (_, i) => i < CFG.winners ? '1' : '0');
    for (let i = spots.length - 1; i > 0; i--) { const j = rnd(i + 1); [spots[i], spots[j]] = [spots[j], spots[i]]; }
    const id = crypto.randomUUID(), layout = spots.join(''), now = Date.now();
    const proof = id + ':' + layout + ':' + crypto.randomBytes(32).toString('hex'), seal = sha(proof);
    rounds.set(id, { id, playerId: p.id, stake, layout, proof, seal, expiresAt: now + CFG.lexPickMs });
    openRound.set(p.id, id);
    return { roundId: id, seal, cards: CFG.cards, winners: CFG.winners, payout: CFG.lexPayout, stakeKES: kes(stake), pickWithinMs: CFG.lexPickMs };
  },

  'POST /api/lexicon/pick': async (req) => {
    const p = (await auth(req)), body = await readBody(req), r = rounds.get(body.roundId), now = Date.now();
    if (!r || r.playerId !== p.id) fail(400, 'Round not found. Nothing was charged.');
    const idx = body.index;
    if (!Number.isInteger(idx) || idx < 0 || idx >= CFG.cards) fail(400, 'Invalid card.');
    rounds.delete(r.id); openRound.delete(p.id);     // before any waiting, so a round is played once
    if (now > r.expiresAt) return { result: 'expired', chargedKES: '0.00', balanceKES: kes(p.balance) };  // too late, no charge
    const won = r.layout[idx] === '1', prize = won ? Math.round(r.stake * CFG.lexPayout) : 0;
    const balance = await db.tx(async c => {
      let bal = await db.post(c, p.id, 'stake', -r.stake, r.id);
      if (won) bal = await db.post(c, p.id, 'win', prize, r.id);
      await c.query('INSERT INTO card77.lexicon_rounds (id, player_id, stake, paid, pick, seal, proof, t) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [r.id, p.id, r.stake, prize, idx, r.seal, r.proof, now]);
      const s = (await c.query('UPDATE card77.players SET rounds = rounds + 1, wins = wins + $2 WHERE id = $1 RETURNING rounds, wins, flagged', [p.id, won ? 1 : 0])).rows[0];
      if (!s.flagged && s.rounds >= CFG.flagAfterRounds && s.wins / s.rounds > CFG.flagWinRate) {
        await c.query('UPDATE card77.players SET flagged = true WHERE id = $1', [p.id]);
        console.warn('FLAGGED player', p.id, JSON.stringify(s));   // withdrawals then wait for review
      }
      return bal;
    });
    return { result: won ? 'win' : 'loss', layout: r.layout, proof: r.proof, chargedKES: kes(r.stake), paidKES: kes(prize), balanceKES: kes(balance) };
  },
};

const glider = require('./glider')({ auth, canPlay, readBody, fail, kes, minStake: CFG.minStake, maxStake: CFG.maxStake, float: FLOAT, paid: GLIDER_PAID, origin: ORIGIN });
Object.assign(routes, glider.routes);

/* ---- server ---- */
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && req.url === '/admin') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(ADMIN_HTML); }
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    return fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(data);
    });
  }
  if (req.method === 'GET' && req.url === '/api/glider/live') return glider.live(req, res);
  let route = req.method + ' ' + req.url.split('?')[0];
  if (route === 'POST /api/mpesa/callback') route = '';     // the bare address, without the secret, does not exist
  if (route === 'POST /api/mpesa/callback/' + CALLBACK_SECRET) route = 'POST /api/mpesa/callback';
  const handler = routes[route];
  if (!handler) return send(res, 404, { error: 'Not found.' });
  try { send(res, 200, await handler(req)); }
  catch (e) {
    const known = e instanceof HttpError, poor = e.message === 'Insufficient balance.';
    if (!known && !poor) console.error(e);
    send(res, known ? e.code : poor ? 400 : 500, { error: known || poor ? e.message : 'Server error.' });
  }
});

async function start() {
  await db.init();
  /* test and real money never share a database */
  const mode = LIVE ? 'live' : 'test';
  await db.tx(async c => {
    const stored = await db.metaOnce(c, 'mode', mode);
    if (stored !== mode) throw new Error('this database holds ' + stored + ' money. Use a different DATABASE_URL for ' + mode + ' mode.');
    /* kept, so callbacks already on their way still arrive after a restart */
    if (!CALLBACK_SECRET) CALLBACK_SECRET = await db.metaOnce(c, 'callbackSecret', crypto.randomBytes(12).toString('hex'));
  });
  /* do not open with empty wallets while the old balances still sit in a file */
  const old = process.env.DATA_FILE || path.join(__dirname, 'data.json');
  if (fs.existsSync(old) && !(await db.query('SELECT 1 FROM card77.players LIMIT 1')).rows.length)
    throw new Error('the database is empty but ' + old + ' exists. Run "node import-json.js ' + old + '", or move the file away to start fresh.');
  glider.settle(); setInterval(glider.settle, 30000);
  setInterval(sweep, Number(process.env.SWEEP_MS || 30000));
  setInterval(() => {
    const now = Date.now();
    for (const [id, r] of rounds) if (now > r.expiresAt + 60000) { rounds.delete(id); if (openRound.get(r.playerId) === id) openRound.delete(r.playerId); }
    for (const [k, t] of phoneTries) if (now > t.until) phoneTries.delete(k);
    for (const [id, t] of lastReq) if (now - t > 60000) lastReq.delete(id);
  }, 60000);
  server.listen(PORT, () => console.log('card77 server on :' + PORT + (TEST_MODE ? ' (TEST MODE)' : '') + (DARAJA.publicUrl ? '\nM-Pesa callback: ' + DARAJA.publicUrl + '/api/mpesa/callback/' + CALLBACK_SECRET : '')));
}
start().catch(e => refuse(e.message || e.code));
