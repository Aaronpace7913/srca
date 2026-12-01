// First-start setup for AWS, where nobody can open a terminal on the server.
// 1. If the database is empty (no "pillar" table), create the tables and load SR&C's data.
// 2. If there are no staff accounts yet and INIT_ADMIN_EMAIL / INIT_ADMIN_PASSWORD are set,
//    create that first admin. Delete those two settings in Beanstalk after the first sign-in.
// It never touches a database that already has data.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');

module.exports = async function bootstrap() {
  const [{ exists }] = (await pool.query(`SELECT to_regclass('public.pillar') IS NOT NULL AS exists`)).rows;
  if (!exists) {
    for (const f of ['schema.sql', 'seed.sql']) await pool.query(fs.readFileSync(path.join(__dirname, '../db', f), 'utf8'));
    console.log('Empty database: created tables and loaded SR&C data.');
  }
  await require('./migrate')(); // safe, idempotent column updates for existing databases
  const [{ n }] = (await pool.query('SELECT COUNT(*)::int AS n FROM staff_user')).rows;
  const email = (process.env.INIT_ADMIN_EMAIL || '').toLowerCase().trim(), pw = process.env.INIT_ADMIN_PASSWORD || '';
  if (n === 0 && email && pw.length >= 12) {
    await pool.query(`INSERT INTO staff_user (email, full_name, password_hash, role) VALUES ($1,$1,$2,'admin')`, [email, await bcrypt.hash(pw, 12)]);
    console.log('Created first admin', email, '- remove INIT_ADMIN_* settings now.');
  }
};
