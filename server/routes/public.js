// Public API: everything the website shows to visitors, plus the inquiry form.
// Only APPROVED field reports leave this API, and photos/stories only with active consent.
const router = require('express').Router();
const notify = require('../notify');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { q, tx } = require('../db');
const googleMaps = require('../google-maps');
const { clean, isEmail, wrap } = require('../lib');
const { published } = require('../site-content');

// Approved reports in the shape the front end already understands.
// Stories are only included when consent is active (and a guardian agreed for a child).
router.get('/entries', wrap(async (req, res) => {
  const rows = await q(`
    SELECT fe.entry_id, fe.client_id, p.code AS ref, COALESCE(pl.code, epl.code) AS pillar, fe.entry_type AS type, fe.place_label, fe.activities,
           to_char(fe.entry_date,'YYYY-MM-DD') AS date, fe.latitude AS lat, fe.longitude AS lng,
           fe.note, COALESCE(su.full_name, fe.recorded_label, 'Field staff') AS by,
           (SELECT json_object_agg(m.code, em.value) FROM entry_metric em JOIN metric m USING (metric_id)
             WHERE em.entry_id = fe.entry_id AND m.is_public) AS m,
           (SELECT json_agg(ph.photo_id) FROM photo ph WHERE ph.entry_id = fe.entry_id) AS photo_ids,
           c.given_by, c.is_child, c.guardian_name, c.withdrawn_at
    FROM field_entry fe
    LEFT JOIN place p ON p.place_id = fe.place_id LEFT JOIN pillar pl ON pl.pillar_id = p.pillar_id
    LEFT JOIN pillar epl ON epl.pillar_id = fe.pillar_id
    LEFT JOIN staff_user su ON su.staff_id = fe.recorded_by
    LEFT JOIN consent c ON c.entry_id = fe.entry_id
    WHERE fe.review_status = 'approved'
    ORDER BY fe.entry_date DESC, fe.entry_id DESC`);
  const consentOk = r => r.given_by && !r.withdrawn_at && (!r.is_child || r.guardian_name);
  res.json(rows
    .filter(r => r.type !== 'story' || consentOk(r))
    .map(r => ({
      id: 'E-' + r.entry_id, cid: r.client_id, ref: r.ref, placeLabel: r.place_label, activities: r.activities || [], pillar: r.pillar, type: r.type, date: r.date,
      lat: r.lat == null ? null : +r.lat, lng: r.lng == null ? null : +r.lng,
      note: r.note, by: r.by, status: 'approved', story: r.type === 'story',
      m: Object.fromEntries(Object.entries(r.m || {}).map(([k, v]) => [k, +v])),
      photos: consentOk(r) ? (r.photo_ids || []).map(id => `/api/public/photo/${id}`) : [],
    })));
}));

// A photo is only served if its report is approved and consent is active.
router.get('/photo/:id', wrap(async (req, res) => {
  const [p] = await q(`SELECT ph.mime_type, ph.data FROM photo ph
    JOIN field_entry fe ON fe.entry_id = ph.entry_id AND fe.review_status='approved'
    JOIN consent c ON c.entry_id = fe.entry_id AND c.withdrawn_at IS NULL AND (NOT c.is_child OR c.guardian_name IS NOT NULL)
    WHERE ph.photo_id = $1`, [+req.params.id || 0]);
  if (!p) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400').type(p.mime_type).send(p.data);
}));

// Words, contacts, documents and problems that staff manage in the admin site.
router.get('/site', wrap(async (req, res) => {
  const [mission] = await q(`SELECT live_body FROM page_content WHERE content_key='mission'`);
  const [places, pillars, metrics] = await Promise.all([
    q(`SELECT p.code AS id, p.name, p.kind, pl.code AS pillar, p.hub, p.latitude::float AS lat,
      p.longitude::float AS lng, p.blurb, p.status_label AS status, p.start_note AS "startDate",
      p.stage
      FROM place p JOIN pillar pl USING (pillar_id) ORDER BY p.place_id`),
    q('SELECT code, name FROM pillar ORDER BY pillar_id'),
    q('SELECT code, label FROM metric WHERE is_public ORDER BY metric_id'),
  ]);
  res.json({
    mission: mission?.live_body,
    content: await published(),
    map: { places, pillars, metrics, googleMaps },
    contacts: await q('SELECT site_contact_id AS id, full_name AS name, role, email, handles AS "for" FROM site_contact ORDER BY site_contact_id'),
    board: await q('SELECT board_member_id AS id, full_name AS name, role FROM board_member ORDER BY board_member_id'),
    docs: await q('SELECT document_id AS id, title, doc_year AS year, url FROM document ORDER BY document_id'),
    spend: await q('SELECT spending_line_id AS id, label, amount::float AS amount FROM spending_line ORDER BY spending_line_id'),
    // Approved university teams and their milestone progress (no emails or scores).
    funded: await q(`SELECT 'A-'||a.application_id AS id, 'u'||a.problem_id AS problem, a.team_name AS team, 'Approved' AS status,
      COALESCE((SELECT json_agg(json_build_object('name',m.name,'amt',m.amount::float,'paid',m.funds_released_at IS NOT NULL) ORDER BY m.seq) FROM milestone m WHERE m.application_id=a.application_id),'[]') AS milestones
      FROM university_application a WHERE a.status='Approved' ORDER BY a.created_at`),
    problems: await q(`SELECT 'u'||problem_id AS id, title, why, pl.code AS pillar FROM university_problem up JOIN pillar pl USING (pillar_id) WHERE is_open ORDER BY problem_id`),
  });
}));

// ---------- inquiry form ----------
// Spam protection: a hidden "website" field bots fill in, plus a limit of 3 messages per minute per IP.
const formLimit = rateLimit({ windowMs: 60 * 1000, limit: +process.env.FORM_RATE_LIMIT || 3, standardHeaders: true, legacyHeaders: false, message: { error: 'Please wait a minute before sending again.' } });
const TYPES = ['donor', 'funder', 'university', 'business', 'volunteer/mentor', 'other'];
const SUPPORT = ['funding', 'student projects', 'mentoring', 'expertise', 'in-kind'];
const looksSpammy = t => /click here|crypto|viagra|casino|https?:\/\//i.test(t);

router.post('/inquiries', formLimit, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot: pretend success, store nothing
  const email = clean(b.email, 200).toLowerCase(), name = clean(b.name, 200), message = clean(b.message, 5000);
  const type = TYPES.includes(b.type) ? b.type : 'other';
  if (!name || !isEmail(email) || !message) return res.status(400).json({ error: 'Please add your name, a valid email and a message.' });
  if (!b.consent) return res.status(400).json({ error: 'Please tick the box so we can reply to you.' });
  const pillars = (Array.isArray(b.pillars) ? b.pillars : []).filter(p => ['education', 'needs', 'jobs'].includes(p));
  const support = (Array.isArray(b.support) ? b.support : []).filter(s => SUPPORT.includes(s));
  const token = crypto.randomBytes(24).toString('base64url');

  const out = await tx(async t => {
    // Repeat submitters are matched by email: one contact, many inquiries.
    const [c] = await t(`INSERT INTO contact (email, full_name, phone, organization, country, newsletter)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (email) DO UPDATE SET full_name=EXCLUDED.full_name,
        phone=COALESCE(NULLIF(EXCLUDED.phone,''),contact.phone), organization=COALESCE(NULLIF(EXCLUDED.organization,''),contact.organization)
      RETURNING contact_id`, [email, name, clean(b.phone, 50), clean(b.org, 200), clean(b.country, 100), !!b.newsletter]);
    const [i] = await t(`INSERT INTO inquiry (contact_id, inquiry_type, giving_range, university_program, source_page, is_spam, access_token)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING inquiry_id`,
      [c.contact_id, type, clean(b.giving, 50) || null, clean(b.university, 200) || null, clean(b.source, 50) || '#contact', looksSpammy(message), token]);
    for (const p of pillars) await t('INSERT INTO inquiry_pillar (inquiry_id, pillar_id) SELECT $1, pillar_id FROM pillar WHERE code=$2', [i.inquiry_id, p]);
    for (const s of support) await t('INSERT INTO inquiry_support (inquiry_id, support_type) VALUES ($1,$2)', [i.inquiry_id, s]);
    await t('INSERT INTO inquiry_message (inquiry_id, body) VALUES ($1,$2)', [i.inquiry_id, message]);
    return i;
  });
  res.json({ ok: true, id: 'Q-' + out.inquiry_id, token });
  // Emails go out after answering, so a slow or failed email never loses the message.
  if (notify.ready() && !looksSpammy(message)) {
    notify.inquiryReceived({ to: email, name, token }).catch(e => console.warn('Inquiry confirmation email failed:', e.message));
    notify.notifyStaff(out.inquiry_id, { subject: `New ${type} inquiry from ${name} (Q-${out.inquiry_id})`, text: `${name} wrote: "${message.slice(0, 300)}${message.length > 300 ? '…' : ''}"` })
      .catch(e => console.warn('Staff notification failed:', e.message));
  }
}));

// The donor's private conversation page (the token in the emailed link is the only key).
router.get('/conversation/:token', wrap(async (req, res) => {
  const [i] = await q(`SELECT i.inquiry_id, c.email, su.full_name AS owner FROM inquiry i JOIN contact c USING (contact_id)
    LEFT JOIN staff_user su ON su.staff_id = i.owner_id WHERE i.access_token=$1`, [req.params.token]);
  if (!i) return res.status(404).json({ error: 'This link is not valid.' });
  const thread = await q(`SELECT CASE WHEN m.staff_id IS NULL THEN 'donor' ELSE 'staff' END AS "from", su.full_name AS by,
    m.body AS text, to_char(m.created_at,'YYYY-MM-DD') AS date FROM inquiry_message m LEFT JOIN staff_user su USING (staff_id)
    WHERE inquiry_id=$1 ORDER BY m.created_at`, [i.inquiry_id]);
  res.json({ email: i.email, owner: i.owner, thread });
}));

router.post('/conversation/:token', formLimit, wrap(async (req, res) => {
  const [i] = await q('SELECT inquiry_id, status FROM inquiry WHERE access_token=$1', [req.params.token]);
  const text = clean(req.body.text, 5000);
  if (!i || !text) return res.status(400).json({ error: 'Please write a message.' });
  await q('INSERT INTO inquiry_message (inquiry_id, body) VALUES ($1,$2)', [i.inquiry_id, text]);
  if (i.status === 'Closed') await q(`UPDATE inquiry SET status='In conversation' WHERE inquiry_id=$1`, [i.inquiry_id]);
  res.json({ ok: true });
  if (notify.ready()) {
    const [c] = await q('SELECT c.full_name FROM inquiry i JOIN contact c USING (contact_id) WHERE i.inquiry_id=$1', [i.inquiry_id]);
    notify.notifyStaff(i.inquiry_id, { subject: `${c.full_name} replied (Q-${i.inquiry_id})`, text: `${c.full_name} wrote: "${text.slice(0, 300)}${text.length > 300 ? '…' : ''}"` })
      .catch(e => console.warn('Staff notification failed:', e.message));
  }
}));

// University applications from the public project board.
router.post('/applications', formLimit, wrap(async (req, res) => {
  const b = req.body || {}, pid = +String(b.problem || '').replace(/\D/g, '');
  if (!pid || !clean(b.team) || !isEmail(clean(b.contact)) || !clean(b.pitch)) return res.status(400).json({ error: 'Please fill in every field.' });
  await q('INSERT INTO university_application (problem_id, team_name, contact_email, pitch) VALUES ($1,$2,$3,$4)', [pid, clean(b.team, 200), clean(b.contact, 200), clean(b.pitch, 2000)]);
  res.json({ ok: true });
}));

// External API (IS 403): live US dollar -> Solomon Islands dollar rate for donors.
// Cached for 12 hours so we call the free service at most twice a day.
let rateCache = { at: 0, data: null };
router.get('/rates', wrap(async (req, res) => {
  if (!rateCache.data || Date.now() - rateCache.at > 12 * 3600e3) {
    try {
      const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(4000) });
      const j = await r.json();
      if (j.result === 'success') rateCache = { at: Date.now(), data: { sbdPerUsd: j.rates.SBD, updated: j.time_last_update_utc } };
    } catch { /* the site still works without the rate; the page simply hides it */ }
  }
  res.json(rateCache.data || { sbdPerUsd: null });
}));

module.exports = router;
