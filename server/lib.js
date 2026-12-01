// Shared helpers: role checks, audit logging, input checks.
const { q } = require('./db');

const RANK = { field: -1, viewer: 0, editor: 1, admin: 2 }; // field = field app only

// Any signed-in staff member who has finished the MFA step.
function requireStaff(req, res, next) {
  if (req.session.staff && req.session.mfaPassed) return next();
  res.status(401).json({ error: 'Please sign in.' });
}

// At least the given role (field < viewer < editor < admin).
const requireRole = role => (req, res, next) => {
  const s = req.session.staff;
  if (s && req.session.mfaPassed && RANK[s.role] >= RANK[role]) return next();
  const inn = s && req.session.mfaPassed;
  res.status(inn ? 403 : 401).json({ error: inn ? 'Your role cannot do that.' : 'Please sign in.' });
};

// Every change and export is written to the audit log (IS 404 / client security requirement).
const audit = (req, action, detail = '') =>
  q('INSERT INTO audit_log (staff_id, action, detail) VALUES ($1,$2,$3)', [req.session?.staff?.id || null, action, String(detail).slice(0, 500)]);

const clean = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

// Wrap async route handlers so thrown errors reach the error handler.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { requireStaff, requireRole, audit, clean, isEmail, wrap };
