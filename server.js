'use strict';
/* card77 server v0.1: zero dependencies, TEST MONEY ONLY.
   Data lives in a JSON file. Move the wallet to PostgreSQL before real M-Pesa money. */
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const TEST_MODE = process.env.TEST_MODE !== 'false';
const ORIGIN = process.env.ALLOW_ORIGIN || '*';

/* ---- game settings (money is stored in cents: KES 1 = 100) ---- */
const FLOAT = Number(process.env.HOUSE_FLOAT_KES || 5000) * 100;
const CFG = {
  lexPayout: 1.9,
  minStake: 10 * 100,
  maxStake: Math.floor(FLOAT * 0.02),   // worst-case loss per round stays at 2% of the float
  cards: 10, lexTimeMs: 8000, glitchMs: 1800, graceMs: 1500,
  startBalance: 1000 * 100, maxTopUp: 5000 * 100,
  fastMs: 300, flagAfterRounds: 50, flagWinRate: 0.75,
};

/* ---- storage ---- */
let db = { players: {}, tokens: {} };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { /* first run */ }
function save() {
  fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
}
const rounds = new Map();     // roundId -> round (memory only)
const openRound = new Map();  // playerId -> roundId
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const kes = c => (c / 100).toFixed(2);

/* ---- wallet: every change is a ledger entry ---- */
function post(p, type, amount, ref) {
  if (p.balance + amount < 0) throw new Error('Insufficient balance.');
  p.balance += amount;
  p.ledger.push({ t: Date.now(), type, amount, balance: p.balance, ref: ref || null });
}

/* ---- helpers ---- */
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rnd = n => crypto.randomInt(n);
const randStr = n => Array.from({ length: n }, () => CHARS[rnd(CHARS.length)]).join('');
function distort(base) {
  const a = base.split(''), i = rnd(a.length); let c;
  do { c = CHARS[rnd(CHARS.length)]; } while (c === a[i]);
  a[i] = c; return a.join('');
}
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
async function auth(req) {
  const payload = await verifyFirebaseToken((req.headers.authorization || '').replace('Bearer ', ''));
  let p = db.players[payload.sub];
  if (!p) {
    p = db.players[payload.sub] = { id: payload.sub, balance: 0, ledger: [], stats: { rounds: 0, wins: 0, fast: 0 }, flagged: false };
    if (TEST_MODE) post(p, 'test_credit', CFG.startBalance, 'welcome');
    save();
  }
  p.contact = payload.email || payload.phone_number || p.contact || null;
  const now = Date.now();
  if (now - (p.lastReq || 0) < 250) fail(429, 'Too many requests.');
  p.lastReq = now;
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
const ALLOWED_PHONES = (process.env.ALLOWED_PHONES || '').split(',').map(x => normPhone(x)).filter(Boolean);   // private testing: only these numbers may deposit
let lastStk = null;   // last M-Pesa result, shown on /api/health to help testing (no secrets)
const CALLBACK_SECRET = process.env.CALLBACK_SECRET || crypto.randomBytes(12).toString('hex');
const DEP = { min: 10 * 100, max: 10000 * 100, pendingMs: 120000, queryAfterMs: Number(process.env.QUERY_AFTER_MS || 20000) };
db.deposits = db.deposits || {}; db.receipts = db.receipts || {};
if (process.env.DARAJA_ENV === 'production' && TEST_MODE) { console.error('Refusing to start: set TEST_MODE=false with DARAJA_ENV=production.'); process.exit(1); }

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
function settleDeposit(dep, ok, receipt, desc) {
  if (dep.status !== 'pending') return;                       // makes duplicate callbacks harmless
  const p = db.players[dep.playerId];
  if (ok && receipt && db.receipts[receipt]) dep.status = 'duplicate';
  else if (ok) { post(p, 'deposit', dep.amount, receipt); db.receipts[receipt] = dep.id; dep.status = 'paid'; dep.receipt = receipt; }
  else dep.status = 'failed';
  dep.resultDesc = desc || null; save();
}

/* ---- routes ---- */
const routes = {
  'GET /api/health': async () => ({ ok: true, lastStk, missingMpesaSettings: missingSettings(), testMode: TEST_MODE, minStakeKES: CFG.minStake / 100, maxStakeKES: CFG.maxStake / 100 }),

  'GET /api/wallet': async (req) => {
    const p = (await auth(req));
    return { balanceKES: kes(p.balance), recent: p.ledger.slice(-20).reverse().map(e => ({ t: e.t, type: e.type, amountKES: kes(e.amount) })) };
  },

  'POST /api/wallet/test-topup': async (req) => {
    if (!TEST_MODE) fail(403, 'Test top-ups are disabled.');
    const p = (await auth(req)), amt = Math.round(Number((await readBody(req)).amountKES) * 100);
    if (!Number.isFinite(amt) || amt <= 0 || amt > CFG.maxTopUp) fail(400, 'Enter an amount up to KES ' + CFG.maxTopUp / 100 + '.');
    post(p, 'test_credit', amt, 'topup'); save();
    return { balanceKES: kes(p.balance) };
  },

  'POST /api/deposit/start': async (req) => {
    const p = (await auth(req)), b = await readBody(req), phone = normPhone(b.phoneNumber), amt = Math.round(Number(b.amountKES) * 100), now = Date.now();
    if (!phone) fail(400, 'Enter a valid Safaricom number, for example 0712345678.');
    if (ALLOWED_PHONES.length && !ALLOWED_PHONES.includes(phone)) fail(403, 'Deposits are limited to approved testers for now.');
    if (!Number.isFinite(amt) || amt % 100 !== 0 || amt < DEP.min || amt > DEP.max) fail(400, 'Deposit between KES ' + DEP.min / 100 + ' and KES ' + DEP.max / 100 + ', in whole shillings.');
    if (Object.values(db.deposits).some(d => d.playerId === p.id && d.status === 'pending' && now - d.createdAt < DEP.pendingMs)) fail(429, 'Finish the M-Pesa prompt on your phone, or wait 2 minutes.');
    const ts = stamp();
    const j = await daraja('/mpesa/stkpush/v1/processrequest', {
      BusinessShortCode: DARAJA.shortcode, Password: stkPassword(ts), Timestamp: ts, TransactionType: DARAJA.txnType,
      Amount: amt / 100, PartyA: phone, PartyB: DARAJA.partyB, PhoneNumber: phone,
      CallBackURL: DARAJA.publicUrl + '/api/mpesa/callback/' + CALLBACK_SECRET, AccountReference: 'CARD77', TransactionDesc: 'Wallet top-up' });
    if (String(j.ResponseCode) !== '0' || !j.CheckoutRequestID) {
      console.error('STK push rejected:', j.errorCode || j.ResponseCode, j.errorMessage || j.ResponseDescription);
      lastStk = { at: new Date().toISOString(), stage: 'push', code: j.errorCode || j.ResponseCode, desc: j.errorMessage || j.ResponseDescription };
      fail(502, "Couldn't send the M-Pesa prompt. Check the number and try again.");
    }
    db.deposits[j.CheckoutRequestID] = { id: j.CheckoutRequestID, playerId: p.id, amount: amt, phone, status: 'pending', createdAt: now };
    save();
    return { depositId: j.CheckoutRequestID, message: 'Check your phone and enter your M-Pesa PIN.' };
  },

  'POST /api/deposit/status': async (req) => {
    const p = (await auth(req)), dep = db.deposits[(await readBody(req)).depositId], now = Date.now();
    if (!dep || dep.playerId !== p.id) fail(404, 'Deposit not found.');
    if (dep.status === 'pending' && now - dep.createdAt > DEP.queryAfterMs && now - (dep.lastQuery || 0) > 10000) {
      dep.lastQuery = now; const ts = stamp();     // callback missing? ask Safaricom directly
      try {
        const j = await daraja('/mpesa/stkpushquery/v1/query', { BusinessShortCode: DARAJA.shortcode, Password: stkPassword(ts), Timestamp: ts, CheckoutRequestID: dep.id });
        if (j.ResultCode !== undefined) { const ok = String(j.ResultCode) === '0'; settleDeposit(dep, ok, ok ? 'Q-' + dep.id : null, j.ResultDesc); }
      } catch (e) { /* still pending; try again later */ }
    }
    return { status: dep.status, reason: dep.resultDesc || null, balanceKES: kes(p.balance) };
  },

  ['POST /api/mpesa/callback/' + CALLBACK_SECRET]: async (req) => {
    const cb = ((await readBody(req)).Body || {}).stkCallback || {}, dep = db.deposits[cb.CheckoutRequestID];
    console.log('STK callback:', cb.CheckoutRequestID, 'code', cb.ResultCode, '-', cb.ResultDesc);
    lastStk = { at: new Date().toISOString(), stage: 'callback', code: cb.ResultCode, desc: cb.ResultDesc };
    if (dep && dep.status === 'pending') {
      const items = (cb.CallbackMetadata && cb.CallbackMetadata.Item) || [], get = n => (items.find(i => i.Name === n) || {}).Value;
      if (Number(cb.ResultCode) === 0) {
        const paid = Math.round(Number(get('Amount')) * 100), receipt = String(get('MpesaReceiptNumber') || '');
        if (!receipt || paid !== dep.amount) { dep.status = 'review'; dep.resultDesc = 'Amount or receipt mismatch'; save(); console.error('Deposit needs manual review:', dep.id); }
        else settleDeposit(dep, true, receipt, cb.ResultDesc);
      } else settleDeposit(dep, false, null, cb.ResultDesc);
    }
    return { ResultCode: 0, ResultDesc: 'Accepted' };   // always acknowledge so Safaricom stops retrying
  },

  'POST /api/lexicon/start': async (req) => {
    const p = (await auth(req)), stake = Math.round(Number((await readBody(req)).stakeKES) * 100);
    if (!Number.isFinite(stake) || stake < CFG.minStake) fail(400, 'Minimum stake is KES ' + CFG.minStake / 100 + '.');
    if (stake > CFG.maxStake) fail(400, 'Maximum stake is KES ' + CFG.maxStake / 100 + '.');
    if (stake > p.balance) fail(400, 'Insufficient balance.');
    const old = openRound.get(p.id); if (old) rounds.delete(old);   // an unplayed round is dropped, nothing charged
    const target = randStr(8), win = rnd(CFG.cards), now = Date.now();
    const cards = Array.from({ length: CFG.cards }, (_, i) => i === win ? target : distort(target));
    const id = crypto.randomUUID();
    rounds.set(id, { id, playerId: p.id, stake, win, liveAt: now + CFG.glitchMs,
      expiresAt: now + CFG.glitchMs + CFG.lexTimeMs + CFG.graceMs, settled: false });
    openRound.set(p.id, id);
    return { roundId: id, target, cards, pulseIndex: win, liveInMs: CFG.glitchMs, durationMs: CFG.lexTimeMs, payout: CFG.lexPayout };
  },

  'POST /api/lexicon/pick': async (req) => {
    const p = (await auth(req)), body = await readBody(req), r = rounds.get(body.roundId), now = Date.now();
    if (!r || r.playerId !== p.id || r.settled) fail(400, 'Round not found.');
    if (now < r.liveAt) fail(400, 'Round has not started yet.');
    r.settled = true; rounds.delete(r.id); openRound.delete(p.id);
    if (now > r.expiresAt) return { result: 'expired', chargedKES: '0.00', balanceKES: kes(p.balance) };  // no pick in time, no charge
    const idx = body.index;
    if (!Number.isInteger(idx) || idx < 0 || idx >= CFG.cards) fail(400, 'Invalid card.');
    if (r.stake > p.balance) fail(400, 'Insufficient balance.');
    post(p, 'stake', -r.stake, r.id);
    const won = idx === r.win;
    if (won) post(p, 'win', Math.round(r.stake * CFG.lexPayout), r.id);
    const s = p.stats; s.rounds++; if (won) s.wins++; if (now - r.liveAt < CFG.fastMs) s.fast++;
    if (!p.flagged && s.rounds >= CFG.flagAfterRounds && (s.wins / s.rounds > CFG.flagWinRate || s.fast / s.rounds > 0.5)) {
      p.flagged = true; console.warn('FLAGGED player', p.id, JSON.stringify(s));   // later: hold withdrawals for review
    }
    save();
    return { result: won ? 'win' : 'loss', correctIndex: r.win, chargedKES: kes(r.stake), paidKES: kes(won ? Math.round(r.stake * CFG.lexPayout) : 0), balanceKES: kes(p.balance) };
  },
};

/* ---- server ---- */
http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    return fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(data);
    });
  }
  const handler = routes[req.method + ' ' + req.url.split('?')[0]];
  if (!handler) return send(res, 404, { error: 'Not found.' });
  try { send(res, 200, await handler(req)); }
  catch (e) { send(res, e.code || 400, { error: e instanceof HttpError || e.message === 'Insufficient balance.' ? e.message : 'Server error.' }); if (!(e instanceof HttpError)) console.error(e); }
}).listen(PORT, () => console.log('card77 server on :' + PORT + (TEST_MODE ? ' (TEST MODE)' : '') + (DARAJA.publicUrl ? '\nM-Pesa callback: ' + DARAJA.publicUrl + '/api/mpesa/callback/' + CALLBACK_SECRET : '')));

setInterval(() => { const now = Date.now(); for (const [id, r] of rounds) if (now > r.expiresAt + 60000) { rounds.delete(id); openRound.delete(r.playerId); } }, 60000);
