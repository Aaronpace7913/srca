// Staff sign-in: email + password, then a second check.
// Donors never sign in; they use a private conversation link instead.
//
// The second check is an email to the account owner (when email is set up, see server/mail.js):
// a 6-digit code to type, or a "Yes, it's me" button to tap in the email. No authenticator app needed.
// Accounts without an email address, or when email isn't set up, use the authenticator app instead.
//
// Built for field staff with weak signal and little data:
//  - "Don't ask again on this phone" skips the second check on that phone for 180 days.
//  - "Keep me signed in" keeps the session for 180 days (renewed each time the app is used),
//    so field officers hardly ever sign in again and reports sync whenever signal comes back.
//  - One-time backup codes work when email or the phone isn't available.
//  - Anyone with a work email (@srcasolomon.org) can make their own account. It starts as
//    "Field app only" and an admin can give more access.
const crypto = require('crypto');
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const { q } = require('../db');
const { audit, clean, wrap, requireStaff } = require('../lib');
const mail = require('../mail');

authenticator.options = { window: 1 }; // accept the code from 30 seconds either side (phone clocks drift)

// Slow down guessing without locking out real people (several field officers may share one
// office or phone network, so limits are per person where possible, not only per network).
const tooMany = msg => (req, res) => res.status(429).json({ error: msg });
const lim = (n, mins, key, msg) => rateLimit({ windowMs: mins * 60 * 1000, limit: +process.env.AUTH_RATE_LIMIT || n, standardHeaders: true, legacyHeaders: false,
  keyGenerator: key, handler: tooMany(msg) });
const WAIT = 'Too many tries. Please wait 10 minutes and try again.';
// password: 10 tries per account per network, and 60 per network in total
const loginPerAccount = lim(10, 15, req => `${req.ip}|${String(req.body && req.body.email || '').toLowerCase().slice(0, 200)}`, WAIT);
const loginPerNetwork = lim(60, 15, req => req.ip, WAIT);
// codes: each emailed code already allows only 6 tries; this stops endless guessing across new codes
const limiter = lim(30, 15, req => (req.session && req.session.staff ? 's' + req.session.staff.id : req.ip), WAIT);
const resendLimiter = lim(6, 15, req => (req.session && req.session.staff ? 's' + req.session.staff.id : req.ip), 'We already sent a few emails. Please wait a few minutes, and check your spam folder.');

const DAY = 24 * 60 * 60 * 1000;
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const TD_COOKIE = 'srca.td';
const readCookie = (req, name) => {
  const m = String(req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
};
const PROD = process.env.NODE_ENV === 'production';
const TD_DOMAIN = process.env.COOKIE_DOMAIN || (PROD && !process.env.ALLOW_ANY_HOST ? require('../hosts').DOMAIN : undefined);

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
const KEEP_DAYS = 180;
function keepSignedIn(req) {
  if (req.session.remember) req.session.cookie.maxAge = KEEP_DAYS * DAY;
}

// ---------- email checks ----------
const WORK_DOMAINS = () => String(process.env.STAFF_EMAIL_DOMAIN || 'srcasolomon.org').toLowerCase().split(',').map(d => d.trim()).filter(Boolean);
const isWorkEmail = e => /^[^@\s]+@[^@\s]+$/.test(e) && WORK_DOMAINS().includes(e.split('@')[1]);
const usesEmail = u => mail.ready() && /@/.test(u.email || '');
const mask = e => { const [a, d] = e.split('@'); return `${a.slice(0, 2)}${'•'.repeat(Math.max(1, a.length - 2))}@${d}`; };
const baseUrl = req => (process.env.PUBLIC_URL || (PROD ? 'https://srcasolomon.org' : `${req.protocol}://${req.get('host')}`)).replace(/\/$/, '');
const escH = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Makes a new check for this sign-in and emails it. Only the hashes are stored.
async function emailCheck(req, u, isNew) {
  const id = crypto.randomBytes(16).toString('hex'), token = crypto.randomBytes(24).toString('base64url');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await q('UPDATE login_challenge SET used_at=now() WHERE staff_id=$1 AND used_at IS NULL', [u.staff_id]); // older codes stop working
  await q(`INSERT INTO login_challenge (challenge_id, staff_id, code_hash, token_hash, expires_at) VALUES ($1,$2,$3,$4, now() + interval '30 minutes')`, [id, u.staff_id, sha(code), sha(token)]);
  req.session.challenge = id;
  const link = `${baseUrl(req)}/api/auth/approve?c=${id}&t=${token}`;
  const first = u.full_name ? u.full_name.split(' ')[0] : 'there';
  const subject = isNew ? `Confirm your SR&C staff account: ${code}` : `Your SR&C sign-in code: ${code}`;
  const lead = isNew ? 'Someone used this email to make an SR&C staff account.' : 'Someone is signing in to your SR&C staff account.';
  const text = `Hi ${first},\n\n${lead} If this was you, type this code:\n\n    ${code}\n\nOr open this link and tap "Yes, it's me":\n${link}\n\nThe code works for 30 minutes.\n\nIf this was NOT you, don't share the code. Someone may know your password, so change it the next time you sign in.\n\nSolomon Rise & Care`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1d2b36;max-width:480px">
<p>Hi ${escH(first)},</p><p>${lead} If this was you, type this code:</p>
<p style="font-size:32px;font-weight:700;letter-spacing:6px;color:#0d3b4f;margin:16px 0">${code}</p>
<p>Or tap this button:</p><p><a href="${escH(link)}" style="display:inline-block;background:#c8323e;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:24px">Yes, it’s me</a></p>
<p style="color:#5b6b75">The code works for 30 minutes.</p>
<p style="color:#5b6b75">If this was <b>not</b> you, don’t share the code. Someone may know your password, so change it the next time you sign in.</p>
<p>Solomon Rise &amp; Care</p></div>`;
  await mail.send({ to: u.email, subject, text, html });
  return mask(u.email);
}

// Finishes signing in after the second check passed.
async function finishSignIn(req, res, how, trust) {
  const s = req.session.staff;
  const [u] = await q('SELECT email_verified_at, mfa_secret FROM staff_user WHERE staff_id=$1', [s.id]);
  let backupCodes;
  if (how === 'email' && !u.email_verified_at) {
    await q('UPDATE staff_user SET email_verified_at=now() WHERE staff_id=$1', [s.id]);
    const [{ n }] = await q('SELECT count(*)::int AS n FROM staff_backup_code WHERE staff_id=$1', [s.id]);
    if (!n) backupCodes = await saveBackupCodes(s.id); // shown once, the first time
  }
  delete req.session.challenge;
  req.session.mfaPassed = true;
  keepSignedIn(req);
  if (trust) {
    const token = crypto.randomBytes(32).toString('base64url');
    const [d] = await q(`INSERT INTO trusted_device (staff_id, token_hash, label, expires_at) VALUES ($1,$2,$3, now() + interval '${KEEP_DAYS} days') RETURNING device_id`,
      [s.id, sha(token), clean(req.get('user-agent') || '', 120)]);
    res.cookie(TD_COOKIE, `${d.device_id}.${token}`, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: KEEP_DAYS * DAY, path: '/api/auth', domain: TD_DOMAIN });
  }
  const [{ n }] = await q('SELECT count(*)::int AS n FROM staff_backup_code WHERE staff_id=$1 AND used_at IS NULL', [s.id]);
  await audit(req, 'Signed in', { 'backup code': 'used a backup code', email: 'email check', link: 'tapped “Yes, it’s me” in the email' }[how] || '');
  return { staff: s, backupCodes, backupLeft: n };
}

router.post('/login', loginPerNetwork, loginPerAccount, wrap(async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase(), password = String(req.body.password || '');
  const remember = !!req.body.remember;
  const [u] = await q('SELECT staff_id, email, full_name, role, password_hash, mfa_secret, email_verified_at FROM staff_user WHERE email=$1 AND is_active', [email]);
  // Same message whether the email or the password is wrong, so attackers can't find valid emails.
  if (!u || !(await bcrypt.compare(password, u.password_hash))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  req.session.regenerate(err => {
    if (err) throw err;
    req.session.staff = { id: u.staff_id, email: u.email, name: u.full_name, role: u.role };
    req.session.mfaPassed = false;
    req.session.remember = remember;
    (async () => {
      // A phone the user chose to trust skips the second check (once the account has passed one).
      if ((u.mfa_secret || u.email_verified_at) && await trustedDevice(req, u.staff_id)) {
        req.session.mfaPassed = true; keepSignedIn(req);
        await audit(req, 'Signed in', 'trusted phone');
        return res.json({ next: 'done', staff: req.session.staff });
      }
      if (usesEmail(u)) {
        try { return res.json({ next: 'email', to: await emailCheck(req, u, false) }); }
        catch (e) {
          console.error('Sign-in email failed:', e.message);
          // If email is down, people who have the authenticator app can still get in.
          if (!u.mfa_secret) return res.status(503).json({ error: 'We couldn’t send the email just now. Please try again in a minute.' });
        }
      }
      // Authenticator app: first sign-in sets it up.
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
  const code = clean(req.body.code, 20), digits = code.replace(/\s/g, '');
  const [u] = await q('SELECT mfa_secret FROM staff_user WHERE staff_id=$1', [s.id]);
  let how = '';
  // 1. the code from the email
  if (req.session.challenge && /^\d{6}$/.test(digits)) {
    const [c] = await q(`UPDATE login_challenge SET attempts=attempts+1 WHERE challenge_id=$1 AND staff_id=$2 AND used_at IS NULL AND expires_at > now() AND attempts < 6
      RETURNING code_hash`, [req.session.challenge, s.id]);
    if (c && c.code_hash === sha(digits)) { await q('UPDATE login_challenge SET used_at=now() WHERE challenge_id=$1', [req.session.challenge]); how = 'email'; }
  }
  // 2. the authenticator app (set up, or being set up now)
  const secret = u.mfa_secret || req.session.pendingSecret;
  if (!how && secret && /^\d{6}$/.test(digits) && authenticator.check(digits, secret)) {
    how = 'code';
    if (!u.mfa_secret) { await q('UPDATE staff_user SET mfa_secret=$1 WHERE staff_id=$2', [secret, s.id]); delete req.session.pendingSecret; }
  }
  // 3. a one-time backup code
  if (!how && await useBackupCode(s.id, code)) how = 'backup code';
  if (!how) return res.status(401).json({ error: req.session.challenge ? 'That code didn’t match. Check the newest email, or send a new one.' : 'That code didn’t match. Try the newest code, or a backup code.' });
  const out = await finishSignIn(req, res, how, !!req.body.trust);
  if (how === 'code' && !u.mfa_secret) out.backupCodes = await saveBackupCodes(s.id); // first authenticator setup
  res.json(out);
}));

// Send the sign-in email again (a new code; the old one stops working).
router.post('/mfa/resend', resendLimiter, wrap(async (req, res) => {
  const s = req.session.staff;
  if (!s || !req.session.challenge) return res.status(401).json({ error: 'Please sign in again.' });
  const [u] = await q('SELECT staff_id, email, full_name, email_verified_at FROM staff_user WHERE staff_id=$1 AND is_active', [s.id]);
  try { res.json({ to: await emailCheck(req, u, !u.email_verified_at) }); }
  catch (e) { console.error('Sign-in email failed:', e.message); res.status(503).json({ error: 'We couldn’t send the email just now. Please try again in a minute.' }); }
}));

// The sign-in screen asks every few seconds whether "Yes, it's me" was tapped in the email
// (the email may be opened on another phone or computer).
router.post('/mfa/check', wrap(async (req, res) => {
  const s = req.session.staff;
  if (s && req.session.mfaPassed) return res.json({ approved: true, staff: s }); // finished in another tab of this browser
  if (!s || !req.session.challenge) return res.json({ approved: false });
  const [c] = await q('UPDATE login_challenge SET used_at=now() WHERE challenge_id=$1 AND staff_id=$2 AND approved_at IS NOT NULL AND used_at IS NULL AND expires_at > now() RETURNING challenge_id',
    [req.session.challenge, s.id]);
  if (!c) return res.json({ approved: false });
  res.json({ approved: true, ...(await finishSignIn(req, res, 'link', !!req.body.trust)) });
}));

// The "Yes, it's me" link. Opening it only shows a button, because some email systems open
// links by themselves to scan them; the sign-in is approved only when a person taps the button.
const approvePage = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,Arial,sans-serif;background:#fdf6e3;color:#1d2b36;margin:0;display:grid;place-items:center;min-height:100vh;padding:20px}main{background:#fff;border-radius:20px;padding:28px;max-width:420px;box-shadow:0 10px 30px rgba(0,0,0,.08)}h1{color:#0d3b4f;font-size:24px;margin:0 0 10px}button,a.b{display:block;width:100%;box-sizing:border-box;text-align:center;background:#c8323e;color:#fff;border:0;border-radius:28px;font-size:18px;font-weight:700;padding:14px;margin-top:16px;text-decoration:none;cursor:pointer}p{line-height:1.5}.m{color:#5b6b75;font-size:15px}</style></head><body><main>${body}</main></body></html>`;
async function findChallenge(c, t) {
  if (!/^[a-f0-9]{32}$/.test(String(c || '')) || !t) return null;
  const [row] = await q(`SELECT ch.challenge_id, ch.staff_id, ch.approved_at, s.full_name FROM login_challenge ch JOIN staff_user s USING (staff_id)
    WHERE ch.challenge_id=$1 AND ch.token_hash=$2 AND ch.used_at IS NULL AND ch.expires_at > now() AND s.is_active`, [c, sha(String(t))]);
  return row || null;
}
router.get('/approve', limiter, wrap(async (req, res) => {
  const row = await findChallenge(req.query.c, req.query.t);
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
  if (!row) return res.status(400).send(approvePage('Link expired', `<h1>This link has expired</h1><p>Sign-in links work for 30 minutes and only once. Go back and sign in again to get a new email.</p><a class="b" href="/admin">Go to sign in</a>`));
  res.send(approvePage('Is this you?', `<h1>Is this you signing in?</h1><p>Tap the button only if <b>you</b> are signing in to SR&amp;C right now.</p>
<form method="post" action="/api/auth/approve"><input type="hidden" name="c" value="${escH(req.query.c)}"><input type="hidden" name="t" value="${escH(req.query.t)}"><button>Yes, it’s me</button></form>
<p class="m">Not you? Close this page. Nobody can get in without this button or the code.</p>`));
}));
router.post('/approve', limiter, require('express').urlencoded({ extended: false, limit: '2kb' }), wrap(async (req, res) => {
  const row = await findChallenge(req.body.c, req.body.t);
  res.set('Cache-Control', 'no-store');
  if (!row) return res.status(400).send(approvePage('Link expired', `<h1>This link has expired</h1><p>Go back and sign in again to get a new email.</p><a class="b" href="/admin">Go to sign in</a>`));
  await q('UPDATE login_challenge SET approved_at=now() WHERE challenge_id=$1', [row.challenge_id]);
  // Opened in the same browser that is signing in: finish right here.
  if (req.session && req.session.staff && req.session.challenge === row.challenge_id) {
    await q('UPDATE login_challenge SET used_at=now() WHERE challenge_id=$1', [row.challenge_id]);
    const out = await finishSignIn(req, res, 'link', false);
    if (out.backupCodes) req.session.showCodes = out.backupCodes;
    return req.session.save(() => res.redirect(303, PROD && !process.env.ALLOW_ANY_HOST ? require('../hosts').urls.admin + '/' : '/admin'));
  }
  res.send(approvePage('You’re in', `<h1>Thanks${row.full_name ? ', ' + escH(row.full_name.split(' ')[0]) : ''}!</h1><p>Go back to the phone or computer where you were signing in. It will open by itself in a few seconds.</p>`));
}));

// ---------- make your own account (work email only) ----------
const signupLimiter = lim(10, 60, req => req.ip, WAIT);
router.get('/signup-info', (req, res) => res.json({ open: mail.ready(), domains: WORK_DOMAINS() }));
router.post('/signup', signupLimiter, wrap(async (req, res) => {
  const name = clean(req.body.name, 120), email = clean(req.body.email, 200).toLowerCase(), pw = String(req.body.password || '');
  const doms = WORK_DOMAINS();
  if (!mail.ready()) return res.status(503).json({ error: 'Making your own account isn’t turned on yet. Ask an admin to add you.' });
  if (!name) return res.status(400).json({ error: 'Type your name.' });
  if (!isWorkEmail(email)) return res.status(400).json({ error: `Use your work email that ends in @${doms[0]}.` });
  if (pw.length < 12 || pw.length > 200) return res.status(400).json({ error: 'Your password needs at least 12 characters.' });
  const [old] = await q('SELECT staff_id, email_verified_at, self_signup, mfa_secret FROM staff_user WHERE email=$1', [email]);
  let id;
  if (old && (old.email_verified_at || !old.self_signup || old.mfa_secret)) return res.status(400).json({ error: 'There is already an account for this email. Sign in instead.' });
  if (old) { // an earlier sign-up that was never confirmed: start again
    await q('UPDATE staff_user SET full_name=$1, password_hash=$2 WHERE staff_id=$3', [name, await bcrypt.hash(pw, 12), old.staff_id]); id = old.staff_id;
  } else {
    [{ staff_id: id }] = await q(`INSERT INTO staff_user (email, full_name, password_hash, role, self_signup) VALUES ($1,$2,$3,'field',true) RETURNING staff_id`, [email, name, await bcrypt.hash(pw, 12)]);
  }
  const u = { staff_id: id, email, full_name: name };
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    req.session.staff = { id, email, name, role: 'field' };
    req.session.mfaPassed = false;
    req.session.remember = req.body.remember !== false;
    emailCheck(req, u, true).then(async to => {
      await audit(req, 'Made own staff account', email);
      res.json({ next: 'email', to });
    }).catch(e => { console.error('Sign-up email failed:', e.message); res.status(503).json({ error: 'We couldn’t send the email just now. Please try again in a minute.' }); });
  });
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
  res.clearCookie(TD_COOKIE, { path: '/api/auth', domain: TD_DOMAIN });
  await audit(req, 'Stopped trusting all phones');
  res.json({ ok: true });
}));

router.get('/me', (req, res) => {
  const codes = req.session.showCodes; // backup codes made when "Yes, it's me" finished sign-in in this browser
  if (codes) delete req.session.showCodes;
  res.json({ staff: req.session.mfaPassed ? req.session.staff : null, backupCodes: codes });
});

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

// Change your own display name (shown on replies, reports and the audit log).
router.patch('/me', pwLimiter, requireStaff, wrap(async (req, res) => {
  const name = clean(req.body.name, 120);
  if (name.length < 2) return res.status(400).json({ error: 'Please type your name.' });
  await q('UPDATE staff_user SET full_name=$1 WHERE staff_id=$2', [name, req.session.staff.id]);
  await audit(req, 'Changed own name', `${req.session.staff.name} → ${name}`);
  req.session.staff = { ...req.session.staff, name };
  res.json({ ok: true, staff: req.session.staff });
}));

router.post('/logout', wrap(async (req, res) => {
  if (req.session.staff) await audit(req, 'Signed out');
  req.session.destroy(() => res.json({ ok: true }));
}));

module.exports = router;
module.exports.newBackupCodes = newBackupCodes;
module.exports.isWorkEmail = isWorkEmail;
