// Creates all tables and loads SR&C's starting data. Safe to re-run on an empty database;
// it DROPS existing tables first, so never run it against a database with real data.
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
(async () => {
  if (process.env.NODE_ENV === 'production' && process.env.CONFIRM !== 'yes') {
    console.error('Refusing to reset a production database. Re-run with CONFIRM=yes if you are sure.');
    process.exit(1);
  }
  for (const f of ['schema.sql', 'seed.sql']) {
    await pool.query(fs.readFileSync(path.join(__dirname, '../../db', f), 'utf8'));
    console.log('Ran', f);
  }
  await pool.end();
})().catch(e => { console.error(e.message); process.exit(1); });
