// Creates (or resets) a staff account. The password comes from an environment variable so it
// never appears in shell history or in the repo:
//   STAFF_EMAIL=you@example.org STAFF_NAME="Your Name" STAFF_ROLE=admin STAFF_PASSWORD='...' npm run create-admin
// The person sets up two-step verification (MFA) the first time they sign in.
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
(async () => {
  const email = (process.env.STAFF_EMAIL || '').toLowerCase().trim();
  const name = process.env.STAFF_NAME || email;
  const role = process.env.STAFF_ROLE || 'admin';
  const pw = process.env.STAFF_PASSWORD || '';
  if (!email || pw.length < 12 || !['admin', 'editor', 'viewer'].includes(role)) {
    console.error('Set STAFF_EMAIL, STAFF_PASSWORD (12+ characters) and STAFF_ROLE (admin|editor|viewer).');
    process.exit(1);
  }
  const hash = await bcrypt.hash(pw, 12);
  await pool.query(`INSERT INTO staff_user (email, full_name, password_hash, role) VALUES ($1,$2,$3,$4)
    ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash, role=EXCLUDED.role, full_name=EXCLUDED.full_name, mfa_secret=NULL`,
    [email, name, hash, role]);
  console.log(`Saved ${role} ${email}. They will set up MFA at first sign-in.`);
  await pool.end();
})().catch(e => { console.error(e.message); process.exit(1); });
