// Staff sign-in: email + password, then a 6-digit code from an authenticator app (TOTP).
// Donors never sign in; they use a private conversation link instead.
//
// Built for field staff with weak signal and little data:
//  - The authenticator app makes codes with no signal at all (TOTP only needs the phone's clock).
//  - One-time backup codes (on paper) work when the phone with the app isn't there.
//  - "Trust this phone for 30 days" skips the code step on that phone.
//  - "Keep me signed in" keeps the session for 30 days so reports can sync whenever signal comes back.
//  - An admin can reset someone's two-step setup if they lose their phone.
const crypto = require('crypto');
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const { q } = require('../db');
const { audit, clean, wrap, requireStaff } = require('../lib');

authenticator.options = { window: 1 }; // accept the code from 30 seconds either side (phone clocks drift)

// Slow down password guessing: 10 attempts per 15 minutes per IP.
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: +process.env.AUTH_RATE_LIMIT || 10, standardHeaders: true, legacyHeaders: false });

const DAY = 24 * 60 * 60 * 1000;
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const TD_COOKIE = 'srca.td';
const readCookie = (req, name) => {
  const m = String(req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
};
const PROD = process.env.NODE_ENV === 'production';

// Backup codes look like 7KQ4-M9TX (no 0/O/1/I so they are easy to read from paper).
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function newBackupCodes() {
  return Array.from({ length: 10 }, () => {
    const b = crypto.randomBytes(8); let c = '';
    for (const x of b) c += ALPH[x % ALPH.length];
    return c.slice(0, 4) + '-' + c.slice(4);
  });
}
async function saveBackupCodes(staffId) {
  const codes = newBackupCodes();
  await q('DELETE FROM staff_backup_code WHERE staff_id=$1', [staffId]);
  for (const c of codes) await q('INSERT INTO staff_backup_code (staff_id, code_hash) VALUES ($1,$2)', [staffId, sha(normCode(c))]);
  return codes;
}
// Uses up a backup code if it matches. Returns true once per code.
async function useBackupCode(staffId, code) {
  const n = normCode(code);
  if (n.length !== 8) return false;
  const rows = await q('UPDATE staff_backup_code SET used_at=now() WHERE staff_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING code_id', [staffId, sha(n)]);
  return rows.length > 0;
}
// A trusted phone carries a random token in a long-lived cookie; only its hash is stored.
async function trustedDevice(req, staffId) {
  const [id, token] = readCookie(req, TD_COOKIE).split('.');
  if (!/^\d+$/.test(id || '') || !token) return false;
  const [d] = await q('SELECT device_id FROM trusted_device WHERE device_id=$1 AND staff_id=$2 AND token_hash=$3 AND expires_at > now()', [+id, staffId, sha(token)]);
  if (d) await q('UPDATE trusted_device SET last_used_at=now() WHERE device_id=$1', [d.device_id]);
  return !!d;
}
function keepSignedIn(req) {
  if (req.session.remember) req.session.cookie.maxAge = 30 * DAY;
}

router.post('/login', limiter, wrap(async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase(), password = String(req.body.password || '');
  const remember = !!req.body.remember;
  const [u] = await q('SELECT staff_id, email, full_name, role, password_hash, mfa_secret FROM staff_user WHERE email=$1 AND is_active', [email]);
  // Same message whether the email or the password is wrong, so attackers can't find valid emails.
  if (!u || !(await bcrypt.compare(password, u.password_hash))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  req.session.regenerate(err => {
    if (err) throw err;
    req.session.staff = { id: u.staff_id, email: u.email, name: u.full_name, role: u.role };
    req.session.mfaPassed = false;
    req.session.remember = remember;
    (async () => {
      // A phone the user chose to trust skips the code step (only once MFA is set up).
      if (u.mfa_secret && await trustedDevice(req, u.staff_id)) {
        req.session.mfaPassed = true; keepSignedIn(req);
        await audit(req, 'Signed in', 'trusted phone');
        return res.json({ next: 'done', staff: req.session.staff });
      }
      // First sign-in: the user must set up MFA before they can do anything else.
      res.json({ next: u.mfa_secret ? 'mfa' : 'mfa-setup' });
    })().catch(e => res.status(500).json({ error: 'Something went wrong. Please try again.' }));
  });
}));

// First-time MFA setup: returns a QR code to scan with Google Authenticator / Microsoft Authenticator.
router.post('/mfa/setup', wrap(async (req, res) => {
  const s = req.session.staff;
  if (!s) return res.status(401).json({ error: 'Please sign in.' });
  const [u] = await q('SELECT mfa_secret FROM staff_user WHERE staff_id=$1', [s.id]);
  if (u.mfa_secret) return res.status(400).json({ error: 'MFA is already set up.' });
  req.session.pendingSecret = authenticator.generateSecret();
  const uri = authenticator.keyuri(s.email, 'Solomon Rise & Care', req.session.pendingSecret);
  res.json({ qr: await QRCode.toDataURL(uri), secret: req.session.pendingSecret });
}));

router.post('/mfa', limiter, wrap(async (req, res) => {
  const s = req.session.staff;
  if (!s) return res.status(401).json({ error: 'Please sign in.' });
  const code = clean(req.body.code, 20);
  const [u] = await q('SELECT mfa_secret FROM staff_user WHERE staff_id=$1', [s.id]);
  const secret = u.mfa_secret || req.session.pendingSecret;
  const digits = code.replace(/\s/g, '');
  let ok = !!secret && /^\d{6}$/.test(digits) && authenticator.check(digits, secret), how = 'code';
  // A backup code works in place of the 6-digit code (only after MFA has been set up).
  if (!ok && u.mfa_secret && await useBackupCode(s.id, code)) { ok = true; how = 'backup code'; }
  if (!ok) return res.status(401).json({ error: 'That code didn’t match. Try the newest code, or a backup code.' });
  let backupCodes;
  if (!u.mfa_secret) {
    await q('UPDATE staff_user SET mfa_secret=$1 WHERE staff_id=$2', [secret, s.id]); delete req.session.pendingSecret;
    backupCodes = await saveBackupCodes(s.id); // shown once, right after setup
  }
  req.session.mfaPassed = true;
  keepSignedIn(req);
  if (req.body.trust) {
    const token = crypto.randomBytes(32).toString('base64url');
    const [d] = await q(`INSERT INTO trusted_device (staff_id, token_hash, label, expires_at) VALUES ($1,$2,$3, now() + interval '30 days') RETURNING device_id`,
      [s.id, sha(token), clean(req.get('user-agent') || '', 120)]);
    res.cookie(TD_COOKIE, `${d.device_id}.${token}`, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 30 * DAY, path: '/api/auth' });
  }
  const [{ n }] = await q('SELECT count(*)::int AS n FROM staff_backup_code WHERE staff_id=$1 AND used_at IS NULL', [s.id]);
  await audit(req, 'Signed in', how === 'backup code' ? 'used a backup code' : '');
  res.json({ staff: s, backupCodes, backupLeft: n });
}));

// Make a fresh set of 10 backup codes (the old ones stop working).
router.post('/backup-codes', limiter, requireStaff, wrap(async (req, res) => {
  const codes = await saveBackupCodes(req.session.staff.id);
  await audit(req, 'Made new backup codes');
  res.json({ backupCodes: codes });
}));
router.get('/backup-codes', requireStaff, wrap(async (req, res) => {
  const [{ n }] = await q('SELECT count(*)::int AS n FROM staff_backup_code WHERE staff_id=$1 AND used_at IS NULL', [req.session.staff.id]);
  const [{ d }] = await q('SELECT count(*)::int AS d FROM trusted_device WHERE staff_id=$1 AND expires_at > now()', [req.session.staff.id]);
  res.json({ left: n, trustedPhones: d });
}));
// Stop trusting all of my phones (for example after losing one).
router.post('/forget-phones', requireStaff, wrap(async (req, res) => {
  await q('DELETE FROM trusted_device WHERE staff_id=$1', [req.session.staff.id]);
  res.clearCookie(TD_COOKIE, { path: '/api/auth' });
  await audit(req, 'Stopped trusting all phones');
  res.json({ ok: true });
}));

router.get('/me', (req, res) => res.json({ staff: req.session.mfaPassed ? req.session.staff : null }));

// Change your own password (signed in with MFA). Needs the current password, so a borrowed,
// unlocked session can't lock the owner out. Limited to 10 tries per 15 minutes, like sign-in.
const pwLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
router.post('/password', pwLimiter, requireStaff, wrap(async (req, res) => {
  const cur = String(req.body.current || ''), next = String(req.body.next || '');
  if (next.length < 12) return res.status(400).json({ error: 'Use at least 12 characters for the new password.' });
  if (next.length > 200) return res.status(400).json({ error: 'That password is too long.' });
  const [u] = await q('SELECT password_hash FROM staff_user WHERE staff_id=$1', [req.session.staff.id]);
  if (!u || !(await bcrypt.compare(cur, u.password_hash))) return res.status(401).json({ error: 'Your current password is not right.' });
  await q('UPDATE staff_user SET password_hash=$1 WHERE staff_id=$2', [await bcrypt.hash(next, 12), req.session.staff.id]);
  await audit(req, 'Changed own password');
  res.json({ ok: true });
}));

router.post('/logout', wrap(async (req, res) => {
  if (req.session.staff) await audit(req, 'Signed out');
  req.session.destroy(() => res.json({ ok: true }));
}));

module.exports = router;
module.exports.newBackupCodes = newBackupCodes;
