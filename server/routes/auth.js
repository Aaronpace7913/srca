// Staff sign-in: email + password, then a 6-digit code from an authenticator app (TOTP).
// Donors never sign in; they use a private conversation link instead.
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const { q } = require('../db');
const { audit, clean, wrap, requireStaff } = require('../lib');

authenticator.options = { window: 1 }; // accept the code from 30 seconds either side (phone clocks drift)

// Slow down password guessing: 10 attempts per 15 minutes per IP.
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

router.post('/login', limiter, wrap(async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase(), password = String(req.body.password || '');
  const [u] = await q('SELECT staff_id, email, full_name, role, password_hash, mfa_secret FROM staff_user WHERE email=$1 AND is_active', [email]);
  // Same message whether the email or the password is wrong, so attackers can't find valid emails.
  if (!u || !(await bcrypt.compare(password, u.password_hash))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  req.session.regenerate(err => {
    if (err) throw err;
    req.session.staff = { id: u.staff_id, email: u.email, name: u.full_name, role: u.role };
    req.session.mfaPassed = false;
    // First sign-in: the user must set up MFA before they can do anything else.
    res.json({ next: u.mfa_secret ? 'mfa' : 'mfa-setup' });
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
  const code = clean(req.body.code, 10);
  const [u] = await q('SELECT mfa_secret FROM staff_user WHERE staff_id=$1', [s.id]);
  const secret = u.mfa_secret || req.session.pendingSecret;
  if (!secret || !authenticator.check(code, secret)) return res.status(401).json({ error: 'That code didn’t match. Try the newest code.' });
  if (!u.mfa_secret) { await q('UPDATE staff_user SET mfa_secret=$1 WHERE staff_id=$2', [secret, s.id]); delete req.session.pendingSecret; }
  req.session.mfaPassed = true;
  await audit(req, 'Signed in');
  res.json({ staff: s });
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
