// Settings the app creates for itself and keeps in the database, shared by every server.
const crypto = require('crypto');
const { q } = require('./db');

// Secret used to sign login-session cookies. SESSION_SECRET (if set) wins; otherwise a 64-byte
// random value is made once and stored. "ON CONFLICT DO NOTHING" means two servers starting at the
// same moment still end up with the same secret.
async function sessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) return process.env.SESSION_SECRET;
  await q(`CREATE TABLE IF NOT EXISTS app_setting (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`INSERT INTO app_setting (setting_key, setting_value) VALUES ('session_secret', $1) ON CONFLICT (setting_key) DO NOTHING`,
    [crypto.randomBytes(64).toString('base64url')]);
  const [row] = await q(`SELECT setting_value FROM app_setting WHERE setting_key = 'session_secret'`);
  return row.setting_value;
}

module.exports = { sessionSecret };
