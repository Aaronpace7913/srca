// Staff admin API. Viewers can read; editors can approve and reply; admins can also export.
const router = require('express').Router();
const { q, tx } = require('../db');
const { requireStaff, requireRole, audit, clean, wrap } = require('../lib');

router.use(requireStaff);

router.get('/staff', wrap(async (req, res) => res.json(await q('SELECT staff_id AS id, full_name AS name, role FROM staff_user WHERE is_active ORDER BY full_name'))));

// ---------- field reports ----------
router.get('/entries', wrap(async (req, res) => {
  // ?status=recent gives the last 30 reports already reviewed, so a reviewer can change a decision.
  const status = ['pending', 'approved', 'rejected', 'recent'].includes(req.query.status) ? req.query.status : 'pending';
  const rows = await q(`
    SELECT fe.entry_id, fe.client_id, p.code AS ref, COALESCE(pl.code, epl.code) AS pillar, fe.place_label, fe.activities, fe.updated_at IS NOT NULL AS edited, fe.entry_type AS type, to_char(fe.entry_date,'YYYY-MM-DD') AS date,
      fe.latitude::float AS lat, fe.longitude::float AS lng, fe.note, COALESCE(su.full_name, fe.recorded_label) AS by, fe.review_status AS status,
      (SELECT json_object_agg(m.code, em.value) FROM entry_metric em JOIN metric m USING (metric_id) WHERE em.entry_id=fe.entry_id) AS m,
      (SELECT json_agg(photo_id) FROM photo WHERE entry_id=fe.entry_id) AS photo_ids,
      c.given_by, c.is_child, c.guardian_name, fe.location_approx,
      (SELECT json_agg(json_build_object('name',cp.person_name,'agreed',cp.agreed,'child',cp.is_child,'guardian',cp.guardian_name)) FROM consent_person cp WHERE cp.consent_id=c.consent_id) AS people
    FROM field_entry fe LEFT JOIN place p ON p.place_id=fe.place_id LEFT JOIN pillar pl ON pl.pillar_id=p.pillar_id LEFT JOIN pillar epl ON epl.pillar_id=fe.pillar_id
    LEFT JOIN staff_user su ON su.staff_id=fe.recorded_by LEFT JOIN consent c ON c.entry_id=fe.entry_id
    WHERE ${status === 'recent' ? "fe.review_status<>'pending' AND fe.entry_type<>'baseline'" : 'fe.review_status=$1'}
    ORDER BY ${status === 'recent' ? 'fe.reviewed_at DESC NULLS LAST LIMIT 30' : 'fe.created_at'}`, status === 'recent' ? [] : [status]);
  res.json(rows.map(r => ({ id: 'E-' + r.entry_id, cid: r.client_id, ref: r.ref, placeLabel: r.place_label, activities: r.activities || [], edited: r.edited, pillar: r.pillar, type: r.type, date: r.date, lat: r.lat, lng: r.lng,
    note: r.note, by: r.by, status: r.status, story: r.type === 'story', consentBy: r.given_by, child: r.is_child, guardian: r.guardian_name, people: r.people || [], approx: r.location_approx,
    m: Object.fromEntries(Object.entries(r.m || {}).map(([k, v]) => [k, +v])), photos: (r.photo_ids || []).map(id => `/api/admin/photo/${id}`) })));
}));

router.get('/photo/:id', wrap(async (req, res) => {
  const [p] = await q('SELECT mime_type, data FROM photo WHERE photo_id=$1', [+req.params.id || 0]);
  if (!p) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600').type(p.mime_type).send(p.data);
}));

// Only approved reports change the public site.
router.post('/entries/:id/review', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), decision = req.body.decision;
  // Review status is pending, approved or rejected; a reviewer can change it later (it's logged).
  if (!['pending', 'approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Choose pending, approved or rejected.' });
  const [old] = await q('SELECT review_status FROM field_entry WHERE entry_id=$1', [id]);
  if (!old) return res.status(404).json({ error: 'Report not found.' });
  await q(`UPDATE field_entry SET review_status=$1, reviewed_by=$2, reviewed_at=now() WHERE entry_id=$3`, [decision, decision === 'pending' ? null : req.session.staff.id, id]);
  await audit(req, `Field report E-${id} ${decision}`, `was ${old.review_status}`);
  res.json({ ok: true });
}));

// ---------- consent ----------
router.post('/consent/:entryId/withdraw', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.entryId).replace(/\D/g, '');
  await q('UPDATE consent SET withdrawn_at=now() WHERE entry_id=$1 AND withdrawn_at IS NULL', [id]);
  await audit(req, `Consent withdrawn for E-${id}`, 'removed from public site');
  res.json({ ok: true });
}));

// ---------- inquiries (lite CRM) ----------
router.get('/inquiries', wrap(async (req, res) => {
  const rows = await q(`
    SELECT i.inquiry_id, i.inquiry_type AS type, c.full_name AS name, c.email, c.phone, COALESCE(c.organization,'') AS org, c.country,
      i.giving_range AS giving, i.university_program AS university, i.source_page AS source, i.status, i.owner_id, su.full_name AS owner,
      i.is_spam AS spam, to_char(i.created_at,'YYYY-MM-DD') AS date, to_char(i.first_response_at,'YYYY-MM-DD') AS responded,
      (SELECT COUNT(*) FROM inquiry i2 WHERE i2.contact_id=i.contact_id)::int AS repeat,
      (SELECT json_agg(p.code) FROM inquiry_pillar ip JOIN pillar p USING (pillar_id) WHERE ip.inquiry_id=i.inquiry_id) AS pillars,
      (SELECT json_agg(support_type) FROM inquiry_support s WHERE s.inquiry_id=i.inquiry_id) AS support,
      (SELECT json_agg(json_build_object('from', CASE WHEN m.staff_id IS NULL THEN 'donor' ELSE 'staff' END, 'by', s2.full_name, 'text', m.body, 'date', to_char(m.created_at,'YYYY-MM-DD')) ORDER BY m.created_at)
         FROM inquiry_message m LEFT JOIN staff_user s2 ON s2.staff_id=m.staff_id WHERE m.inquiry_id=i.inquiry_id) AS thread,
      (SELECT json_agg(to_char(n.created_at,'YYYY-MM-DD')||': '||n.body ORDER BY n.created_at) FROM inquiry_note n WHERE n.inquiry_id=i.inquiry_id) AS notes
    FROM inquiry i JOIN contact c USING (contact_id) LEFT JOIN staff_user su ON su.staff_id=i.owner_id
    ORDER BY i.created_at DESC`);
  res.json(rows.map(r => ({ ...r, id: 'Q-' + r.inquiry_id, pillars: r.pillars || [], support: r.support || [], thread: r.thread || [], notes: r.notes || [], repeat: r.repeat > 1 ? r.repeat : 0 })));
}));

const STATUSES = ['New', 'Contacted', 'In conversation', 'Partner/Donor', 'Closed'];
router.patch('/inquiries/:id', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), b = req.body || {};
  if (b.status && !STATUSES.includes(b.status)) return res.status(400).json({ error: 'Unknown status.' });
  await q(`UPDATE inquiry SET status=COALESCE($1,status), owner_id=CASE WHEN $2::boolean THEN $3::int ELSE owner_id END,
    is_spam=COALESCE($4,is_spam), first_response_at=CASE WHEN $1 IS NOT NULL AND $1<>'New' THEN COALESCE(first_response_at, now()) ELSE first_response_at END
    WHERE inquiry_id=$5`, [b.status || null, 'owner' in b, b.owner || null, typeof b.spam === 'boolean' ? b.spam : null, id]);
  await audit(req, `Inquiry Q-${id} updated`, JSON.stringify(b));
  res.json({ ok: true });
}));

// Staff reply. Nothing is sent automatically: a person writes or approves every reply.
router.post('/inquiries/:id/reply', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), text = clean(req.body.text, 5000);
  if (!text) return res.status(400).json({ error: 'Write a reply first.' });
  await tx(async t => {
    await t('INSERT INTO inquiry_message (inquiry_id, staff_id, body) VALUES ($1,$2,$3)', [id, req.session.staff.id, text]);
    await t(`UPDATE inquiry SET first_response_at=COALESCE(first_response_at, now()), status=CASE WHEN status='New' THEN 'Contacted' ELSE status END,
      owner_id=COALESCE(owner_id,$2) WHERE inquiry_id=$1`, [id, req.session.staff.id]);
  });
  await audit(req, `Replied to Q-${id}`);
  res.json({ ok: true });
}));

router.post('/inquiries/:id/notes', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), text = clean(req.body.text, 2000);
  if (!text) return res.status(400).json({ error: 'Write a note first.' });
  await q('INSERT INTO inquiry_note (inquiry_id, staff_id, body) VALUES ($1,$2,$3)', [id, req.session.staff.id, text]);
  await audit(req, `Note added to Q-${id}`);
  res.json({ ok: true });
}));

// CSV export: admins only, and every export is logged.
router.get('/inquiries.csv', requireRole('admin'), wrap(async (req, res) => {
  const rows = await q(`SELECT 'Q-'||i.inquiry_id AS id, i.inquiry_type AS type, c.full_name AS name, c.email, COALESCE(c.organization,'') AS org,
    i.status, COALESCE(su.full_name,'') AS owner, to_char(i.created_at,'YYYY-MM-DD') AS date
    FROM inquiry i JOIN contact c USING (contact_id) LEFT JOIN staff_user su ON su.staff_id=i.owner_id ORDER BY i.created_at DESC`);
  const cols = ['id', 'type', 'name', 'email', 'org', 'status', 'owner', 'date'];
  // Prefix formulas so a CSV opened in Excel can't run injected spreadsheet formulas.
  const cell = v => '"' + String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"';
  await audit(req, 'Exported inquiries to CSV', `${rows.length} rows`);
  res.type('text/csv').attachment('srca-inquiries.csv').send([cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n'));
}));

// ---------- site content ----------
router.put('/content/:key', requireRole('editor'), wrap(async (req, res) => {
  const key = clean(req.params.key, 50), body = clean(req.body.body, 5000), publish = !!req.body.publish;
  if (!body) return res.status(400).json({ error: 'Text cannot be empty.' });
  await tx(async t => {
    if (publish) {
      const [old] = await t('SELECT live_body FROM page_content WHERE content_key=$1', [key]);
      if (old) await t('INSERT INTO page_version (content_key, body, published_by) VALUES ($1,$2,$3)', [key, old.live_body, req.session.staff.id]);
      await t('INSERT INTO page_content (content_key, live_body) VALUES ($1,$2) ON CONFLICT (content_key) DO UPDATE SET live_body=$2, draft_body=NULL', [key, body]);
    } else {
      await t('UPDATE page_content SET draft_body=$2 WHERE content_key=$1', [key, body]);
    }
  });
  await audit(req, publish ? `Published ${key}` : `Saved draft of ${key}`);
  res.json({ ok: true });
}));

const LISTS = {
  contacts: { table: 'site_contact', cols: ['full_name', 'role', 'email', 'handles'], map: b => [clean(b.name, 200), clean(b.role, 200), clean(b.email, 200) || null, (b.for || []).map(String)] },
  board: { table: 'board_member', cols: ['full_name', 'role'], map: b => [clean(b.name, 200), clean(b.role, 200)] },
  docs: { table: 'document', cols: ['title', 'doc_year', 'url'], map: b => [clean(b.title, 200), clean(b.year, 20) || null, /^https?:\/\//.test(b.url || '') ? clean(b.url, 500) : null] },
  spend: { table: 'spending_line', cols: ['label', 'amount'], map: b => [clean(b.label, 200), Math.max(0, +b.amount || 0)] },
};
router.post('/site/:list', requireRole('editor'), wrap(async (req, res) => {
  const L = LISTS[req.params.list];
  if (!L) return res.status(404).json({ error: 'Unknown list' });
  const vals = L.map(req.body || {});
  if (!vals[0]) return res.status(400).json({ error: 'Please fill in the first field.' });
  await q(`INSERT INTO ${L.table} (${L.cols.join(',')}) VALUES (${L.cols.map((_, i) => '$' + (i + 1)).join(',')})`, vals);
  await audit(req, `Added to ${req.params.list}`, vals[0]);
  res.json({ ok: true });
}));

router.get('/audit', requireRole('editor'), wrap(async (req, res) => {
  res.json(await q(`SELECT to_char(a.created_at,'YYYY-MM-DD HH24:MI') AS when, COALESCE(s.full_name,'Website') AS who, a.action || CASE WHEN a.detail<>'' THEN ' — '||a.detail ELSE '' END AS what
    FROM audit_log a LEFT JOIN staff_user s USING (staff_id) ORDER BY a.created_at DESC LIMIT 200`));
}));

module.exports = router;
