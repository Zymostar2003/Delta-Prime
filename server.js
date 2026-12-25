'use strict';
/* card77 server v0.1: zero dependencies, TEST MONEY ONLY.
   Data lives in a JSON file. Move the wallet to PostgreSQL before real M-Pesa money. */
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const TEST_MODE = process.env.TEST_MODE !== 'false';
const LIVE = process.env.DARAJA_ENV === 'production';   // real M-Pesa money
const refuse = msg => { console.error('Refusing to start: ' + msg); process.exit(1); };
if (LIVE && TEST_MODE) refuse('set TEST_MODE=false with DARAJA_ENV=production.');
if (LIVE && !process.env.DATA_FILE) refuse('set DATA_FILE to a path on permanent storage. Balances kept in the app folder are lost on redeploy.');
/* The browser has to be told the winning card, so a script can win every Lexicon round.
   Real-money rounds therefore stay off unless the owner turns them on. */
const LEXICON_PAID = !LIVE || process.env.LEXICON_REAL_MONEY === 'true';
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
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {
  if (e.code !== 'ENOENT') refuse('could not read ' + DATA_FILE + ' (' + e.message + '). Fix or restore it first.');   // never overwrite a damaged file
}
function save() {
  const fd = fs.openSync(DATA_FILE + '.tmp', 'w');
  try { fs.writeFileSync(fd, JSON.stringify(db)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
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
    p = db.players[payload.sub] = { id: payload.sub, balance: 0, ledger: [], stats: { rounds: 0, wins: 0, fast: 0 }, flagged: false, phone: null };
    if (TEST_MODE) post(p, 'test_credit', CFG.startBalance, 'welcome');
    save();
  }
  p.contact = payload.email || payload.phone_number || p.contact || null;
  const tokPhone = normPhone(payload.phone_number);
  if (!p.phone && tokPhone && !phoneTaken(p, tokPhone)) { p.phone = tokPhone; save(); }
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
let lastStk = null;   // last M-Pesa result, shown on /api/health to help testing (no secrets)
/* kept in the data file so callbacks already on their way still arrive after a restart */
const CALLBACK_SECRET = process.env.CALLBACK_SECRET || db.callbackSecret || (db.callbackSecret = crypto.randomBytes(12).toString('hex'));
const DEP = { min: 10 * 100, max: 10000 * 100, pendingMs: 120000, queryAfterMs: Number(process.env.QUERY_AFTER_MS || 20000) };
db.deposits = db.deposits || {}; db.receipts = db.receipts || {}; db.withdrawals = db.withdrawals || {};

/* test and real money never share a data file */
const MODE = LIVE ? 'live' : 'test';
const hasTestCredit = Object.values(db.players).some(p => p.ledger.some(e => e.type === 'test_credit'));
if (db.mode ? db.mode !== MODE : LIVE && hasTestCredit) refuse(DATA_FILE + ' holds ' + (LIVE ? 'test' : 'real') + ' money. Point DATA_FILE at a different file for ' + MODE + ' mode.');
db.mode = MODE; save();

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
const hasPaidDeposit = p => Object.values(db.deposits).some(d => d.playerId === p.id && d.status === 'paid');
const phoneTaken = (p, phone) => Object.values(db.players).some(o => o.id !== p.id && o.phone === phone);
const localPhone = ph => ph ? '0' + ph.slice(3) : null;
const pendingWithdrawals = p => Object.values(db.withdrawals).filter(w => w.playerId === p.id && (w.status === 'pending' || w.status === 'review'));
function settleDeposit(dep, ok, receipt, desc) {
  /* duplicates are harmless; a confirmed payment still counts after an earlier "failed" */
  if (dep.status !== 'pending' && !(ok && dep.status === 'failed')) return;
  const p = db.players[dep.playerId];
  if (ok && receipt && db.receipts[receipt]) dep.status = 'duplicate';
  else if (ok) { post(p, 'deposit', dep.amount, receipt); db.receipts[receipt] = dep.id; dep.status = 'paid'; dep.receipt = receipt; }
  else dep.status = 'failed';
  dep.resultDesc = desc || null; save();
}
/* Only these codes mean the payment is over. Anything else (such as 4999, still processing) stays pending. */
const STK_FAILED = new Set(['1', '1001', '1019', '1025', '1032', '1037', '2001', '9999']);
async function queryDeposit(dep) {     // callback missing? ask Safaricom directly
  const now = Date.now(), age = now - dep.createdAt;
  if (dep.status !== 'pending' || age < DEP.queryAfterMs || now - (dep.lastQuery || 0) < Math.max(10000, age / 10)) return;
  dep.lastQuery = now; const ts = stamp();
  try {
    const j = await daraja('/mpesa/stkpushquery/v1/query', { BusinessShortCode: DARAJA.shortcode, Password: stkPassword(ts), Timestamp: ts, CheckoutRequestID: dep.id });
    const code = String(j.ResultCode);
    if (code === '0') settleDeposit(dep, true, 'Q-' + dep.id, j.ResultDesc);
    else if (STK_FAILED.has(code)) settleDeposit(dep, false, null, j.ResultDesc);
  } catch (e) { console.error('Deposit check failed, will retry:', dep.id, e.message); }
}
/* keeps checking for a day, even if the player closed the page */
let sweeping = false;
setInterval(async () => {
  if (sweeping || missingSettings().length) return;
  sweeping = true;
  try { for (const d of Object.values(db.deposits)) if (d.status === 'pending' && Date.now() - d.createdAt < 86400000) await queryDeposit(d); }
  finally { sweeping = false; }
}, Number(process.env.SWEEP_MS || 30000));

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
  'GET /api/health': async () => ({ ok: true, lastStk, missingMpesaSettings: missingSettings(), testMode: TEST_MODE, minStakeKES: CFG.minStake / 100, maxStakeKES: CFG.maxStake / 100 }),

  'GET /api/wallet': async (req) => {
    const p = (await auth(req));
    const wd = pendingWithdrawals(p);
    return { balanceKES: kes(p.balance), phone: localPhone(p.phone), withdrawPendingKES: wd.length ? kes(wd.reduce((a, w) => a + w.amount, 0)) : null, recent: p.ledger.slice(-20).reverse().map(e => ({ t: e.t, type: e.type, amountKES: kes(e.amount) })) };
  },

  'POST /api/profile': async (req) => {
    const p = await auth(req), phone = normPhone((await readBody(req)).phone);
    if (!phone) fail(400, 'Enter a valid Safaricom number, for example 0712345678.');
    if (p.phone && p.phone !== phone && hasPaidDeposit(p)) fail(403, 'Your number is locked after your first deposit. Contact support to change it.');
    if (phoneTaken(p, phone)) fail(409, 'That number is already registered to another account.');
    p.phone = phone; save();
    return { phone: localPhone(phone) };
  },

  'POST /api/withdraw/request': async (req) => {
    const p = await auth(req), amt = Math.round(Number((await readBody(req)).amountKES) * 100);
    if (!p.phone) fail(400, 'Make a deposit first so we know your M-Pesa number.');
    if (!Number.isFinite(amt) || amt % 100 !== 0 || amt < WD_MIN) fail(400, 'Minimum withdrawal is KES ' + WD_MIN / 100 + ', in whole shillings.');
    if (amt > p.balance) fail(400, 'Insufficient balance.');
    if (pendingWithdrawals(p).length >= 3) fail(429, 'You already have withdrawals being processed.');
    const id = crypto.randomUUID();
    post(p, 'withdraw_hold', -amt, id);
    db.withdrawals[id] = { id, playerId: p.id, amount: amt, phone: p.phone, status: p.flagged ? 'review' : 'pending', createdAt: Date.now() };
    save();
    return { message: 'Your withdrawal of KES ' + kes(amt) + ' is being processed.', balanceKES: kes(p.balance), withdrawPendingKES: kes(pendingWithdrawals(p).reduce((a, w) => a + w.amount, 0)) };
  },

  'GET /api/admin/withdrawals': async (req) => {
    if (!adminOk(req)) fail(404, 'Not found.');
    return { items: Object.values(db.withdrawals).filter(w => w.status === 'pending' || w.status === 'review').sort((a, b) => a.createdAt - b.createdAt)
      .map(w => ({ id: w.id, phone: localPhone(w.phone), amountKES: kes(w.amount), status: w.status, at: w.createdAt, test: !LIVE, flagged: !!(db.players[w.playerId] || {}).flagged })) };
  },
  'POST /api/admin/withdrawals/resolve': async (req) => {
    if (!adminOk(req)) fail(404, 'Not found.');
    const b = await readBody(req), w = db.withdrawals[b.id];
    if (!w || (w.status !== 'pending' && w.status !== 'review')) fail(400, 'Withdrawal not found.');
    if (b.action === 'paid') { w.status = 'paid'; w.receipt = String(b.receipt || '').slice(0, 40); }
    else if (b.action === 'reject') { post(db.players[w.playerId], 'withdraw_refund', w.amount, w.id); w.status = 'rejected'; }
    else fail(400, 'Unknown action.');
    w.resolvedAt = Date.now(); save();
    return { ok: true };
  },

  'POST /api/wallet/test-topup': async (req) => {
    if (!TEST_MODE) fail(403, 'Test top-ups are disabled.');
    const p = (await auth(req)), amt = Math.round(Number((await readBody(req)).amountKES) * 100);
    if (!Number.isFinite(amt) || amt <= 0 || amt > CFG.maxTopUp) fail(400, 'Enter an amount up to KES ' + CFG.maxTopUp / 100 + '.');
    post(p, 'test_credit', amt, 'topup'); save();
    return { balanceKES: kes(p.balance) };
  },

  'POST /api/deposit/start': async (req) => {
    const p = (await auth(req)), b = await readBody(req), phone = p.phone || normPhone(b.phoneNumber), amt = Math.round(Number(b.amountKES) * 100), now = Date.now();
    if (!phone) fail(400, 'Enter a valid Safaricom number, for example 0712345678.');
    if (!p.phone) { if (phoneTaken(p, phone)) fail(409, 'That number is already registered to another account.'); p.phone = phone; }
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
    const p = (await auth(req)), dep = db.deposits[(await readBody(req)).depositId];
    if (!dep || dep.playerId !== p.id) fail(404, 'Deposit not found.');
    await queryDeposit(dep);
    return { status: dep.status, reason: dep.resultDesc || null, balanceKES: kes(p.balance) };
  },

  ['POST /api/mpesa/callback/' + CALLBACK_SECRET]: async (req) => {
    const cb = ((await readBody(req)).Body || {}).stkCallback || {}, dep = db.deposits[cb.CheckoutRequestID];
    console.log('STK callback:', cb.CheckoutRequestID, 'code', cb.ResultCode, '-', cb.ResultDesc);
    lastStk = { at: new Date().toISOString(), stage: 'callback', code: cb.ResultCode, desc: cb.ResultDesc };
    if (dep && (dep.status === 'pending' || dep.status === 'failed')) {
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
    if (!LEXICON_PAID) fail(403, 'Real-money Lexicon rounds are not available yet.');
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
  if (req.method === 'GET' && req.url === '/admin') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(ADMIN_HTML); }
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    return fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(data);
    });
  }
  const handler = routes[req.method + ' ' + req.url.split('?')[0]];
  if (!handler) return send(res, 404, { error: 'Not found.' });
  try { send(res, 200, await handler(req)); }
  catch (e) {
    const known = e instanceof HttpError, poor = e.message === 'Insufficient balance.';
    if (!known) console.error(e);
    send(res, known ? e.code : poor ? 400 : 500, { error: known || poor ? e.message : 'Server error.' });
  }
}).listen(PORT, () => console.log('card77 server on :' + PORT + (TEST_MODE ? ' (TEST MODE)' : '') + (DARAJA.publicUrl ? '\nM-Pesa callback: ' + DARAJA.publicUrl + '/api/mpesa/callback/' + CALLBACK_SECRET : '')));

setInterval(() => { const now = Date.now(); for (const [id, r] of rounds) if (now > r.expiresAt + 60000) { rounds.delete(id); openRound.delete(r.playerId); } }, 60000);
