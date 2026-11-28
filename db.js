'use strict';
// SQLite database (Node ka built-in "node:sqlite"). File mein save hota hai, restart par data rehta hai.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const FILE = process.env.DB_FILE || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'tivra.db');
if (FILE !== ':memory:') fs.mkdirSync(path.dirname(FILE), { recursive: true });

const db = new DatabaseSync(FILE);
// WAL = tez + safe writes; foreign_keys = rishte (relations) enforce; busy_timeout = lock par thoda ruko
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

// SQLite undefined/boolean accept nahi karta, isliye convert
const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
const all = (sql, ...p) => db.prepare(sql).all(...norm(p));
const get = (sql, ...p) => db.prepare(sql).get(...norm(p));
const run = (sql, ...p) => db.prepare(sql).run(...norm(p));

// Transaction: ya to saare changes ya koi nahi. BEGIN IMMEDIATE = write lock turant (double-booking se bachav)
let depth = 0;
function tx(fn) {
  if (depth > 0) return fn(); // andar andar tx ho to wahi chalao
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth--; }
}

// Migrations: src/migrations/*.sql ek baar chalti hain, naam sort order mein
function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const dir = path.join(__dirname, 'migrations');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    if (get('SELECT 1 FROM schema_migrations WHERE name = ?', f)) continue;
    tx(() => { db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); run('INSERT INTO schema_migrations VALUES (?, ?)', f, new Date().toISOString()); });
    console.log('migration applied:', f);
  }
}
const close = () => db.close();
module.exports = { db, all, get, run, tx, migrate, close, FILE };
