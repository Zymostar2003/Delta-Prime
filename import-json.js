'use strict';
/* One-time move of an old data.json into PostgreSQL. Stop the server first, then:
     DATABASE_URL=... node import-json.js data.json [test|live]
   All or nothing: if anything is wrong, the database is left as it was. The file is never changed. */
const fs = require('fs');
const db = require('./db');

async function main() {
  const [file, given] = process.argv.slice(2);
  if (!file || !process.env.DATABASE_URL || (given && given !== 'test' && given !== 'live')) throw new Error('Usage: DATABASE_URL=... node import-json.js data.json [test|live]');
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const players = Object.values(d.players || {}), deposits = Object.values(d.deposits || {}), withdrawals = Object.values(d.withdrawals || {});
  const known = d.mode || (players.some(p => p.ledger.some(e => e.type === 'test_credit')) ? 'test' : null);
  if (known && given && known !== given) throw new Error('This file holds ' + known + ' money, not ' + given + '.');
  const mode = known || given;
  if (!mode) throw new Error('The file does not say if it holds test or real money. Add "test" or "live" to the end of the command.');
  for (const p of players) {
    const sum = p.ledger.reduce((a, e) => a + e.amount, 0);
    if (sum !== p.balance) throw new Error('Player ' + p.id + ': balance ' + p.balance + ' does not match the ledger total ' + sum + '.');
  }
  await db.init();
  await db.tx(async c => {
    await c.query('LOCK TABLE card77.players IN EXCLUSIVE MODE');
    if ((await c.query('SELECT 1 FROM card77.players LIMIT 1')).rows.length) throw new Error('The database already has players. Import only into an empty one.');
    const stored = await db.metaOnce(c, 'mode', mode);
    if (stored !== mode) throw new Error('The database is set up for ' + stored + ' money, but the file holds ' + mode + ' money.');
    if (d.callbackSecret) await c.query("INSERT INTO card77.meta (key, value) VALUES ('callbackSecret', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [d.callbackSecret]);
    for (const p of players) {
      const s = p.stats || {};
      await c.query('INSERT INTO card77.players (id, balance, phone, contact, rounds, wins, fast, flagged) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [p.id, p.balance, p.phone || null, p.contact || null, s.rounds || 0, s.wins || 0, s.fast || 0, !!p.flagged]);
      for (const e of p.ledger) await c.query('INSERT INTO card77.ledger (player_id, t, type, amount, balance, ref) VALUES ($1,$2,$3,$4,$5,$6)', [p.id, e.t, e.type, e.amount, e.balance, e.ref || null]);
    }
    for (const x of deposits) await c.query('INSERT INTO card77.deposits (id, player_id, amount, phone, status, receipt, result_desc, created_at, last_query) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [x.id, x.playerId, x.amount, x.phone, x.status, x.receipt || null, x.resultDesc || null, x.createdAt, x.lastQuery || 0]);
    for (const w of withdrawals) await c.query('INSERT INTO card77.withdrawals (id, player_id, amount, phone, status, receipt, created_at, resolved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [w.id, w.playerId, w.amount, w.phone, w.status, w.receipt || null, w.createdAt, w.resolvedAt || null]);
  });
  console.log(`Imported ${players.length} players (total KES ${(players.reduce((a, p) => a + p.balance, 0) / 100).toFixed(2)}), ${deposits.length} deposits, ${withdrawals.length} withdrawals as ${mode} money.`);
}
main().catch(e => { console.error('Import failed:', e.message); process.exitCode = 1; }).finally(() => db.pool.end());
