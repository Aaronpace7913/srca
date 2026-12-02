// Staff admin API. Viewers can read; editors can approve and reply; admins can also export.
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { q, tx } = require('../db');
const bcrypt = require('bcryptjs');
const { requireStaff, requireRole, audit, clean, wrap } = require('../lib');
const notify = require('../notify');

router.use(requireRole('viewer')); // field-only accounts can send reports but can't open Staff admin

const chatLimit = rateLimit({
  windowMs: 60_000,
  limit: 6,
  keyGenerator: req => String(req.session.staff.id),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many questions. Try again in a minute.' },
});

router.post('/chat', chatLimit, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message || message.length > 2000) {
    return res.status(400).json({ error: 'Enter a question of 1 to 2,000 characters.' });
  }
  const key = process.env.OPENAI_API_KEY;
  if (!key) return res.status(503).json({ error: 'The chatbot has not been configured.' });

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-5-mini',
        instructions: 'You are a writing and brainstorming assistant for Solomon Rise & Care Association staff. Keep answers concise. You have no access to SRCA records. Never invent SRCA facts or imply you performed an action.',
        input: message,
        max_output_tokens: 650,
        reasoning: { effort: 'low' },
        store: false,
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) {
      console.warn('OpenAI chat request failed with status', response.status);
      return res.status(502).json({ error: 'The chatbot is temporarily unavailable.' });
    }
    const result = await response.json();
    const reply = (result.output || [])
      .filter(item => item.type === 'message' && item.role === 'assistant')
      .flatMap(item => item.content || [])
      .map(part => part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : '')
      .filter(Boolean).join('\n').trim();
    if (!reply) return res.status(502).json({ error: 'No answer was returned. Try a shorter question.' });
    res.json({ reply });
  } catch (error) {
    console.warn('OpenAI chat request failed:', error.name);
    res.status(502).json({ error: 'The chatbot is temporarily unavailable.' });
  }
}));


router.get('/staff', wrap(async (req, res) => res.json(await q('SELECT staff_id AS id, full_name AS name, role FROM staff_user WHERE is_active ORDER BY full_name'))));

// ---------- staff accounts (admins only) ----------
// Admins can add people (including field-only accounts), change roles, turn accounts off,
// and reset someone's two-step sign-in if they lose their phone.
const ROLES = ['admin', 'editor', 'viewer', 'field'];
router.get('/staff/all', requireRole('admin'), wrap(async (req, res) => res.json(await q(`
  SELECT s.staff_id AS id, s.full_name AS name, s.email, s.role, s.is_active AS active, (s.mfa_secret IS NOT NULL) AS mfa,
    (SELECT count(*)::int FROM staff_backup_code b WHERE b.staff_id=s.staff_id AND b.used_at IS NULL) AS "backupLeft",
    (SELECT count(*)::int FROM trusted_device d WHERE d.staff_id=s.staff_id AND d.expires_at > now()) AS phones
  FROM staff_user s ORDER BY s.is_active DESC, s.full_name`))));
router.post('/staff', requireRole('admin'), wrap(async (req, res) => {
  const name = clean(req.body.name, 120), login = clean(req.body.email, 200).toLowerCase(), role = clean(req.body.role, 20), pw = String(req.body.password || '');
  if (!name || !login) return res.status(400).json({ error: 'Add a name and an email or username.' });
  if (!/^[a-z0-9._@+-]{3,200}$/.test(login)) return res.status(400).json({ error: 'Use letters, numbers, dots or @ in the email or username.' });
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Pick a role.' });
  if (pw.length < 12 || pw.length > 200) return res.status(400).json({ error: 'The first password needs at least 12 characters.' });
  const [dup] = await q('SELECT 1 FROM staff_user WHERE email=$1', [login]);
  if (dup) return res.status(400).json({ error: 'Someone already uses that email or username.' });
  const [u] = await q('INSERT INTO staff_user (email, full_name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING staff_id', [login, name, await bcrypt.hash(pw, 12), role]);
  await audit(req, 'Added staff account', `${login} (${role})`);
  res.json({ id: u.staff_id });
}));
router.patch('/staff/:id', requireRole('admin'), wrap(async (req, res) => {
  const id = +req.params.id, role = req.body.role, active = req.body.active;
  if (id === req.session.staff.id && (active === false || (role && role !== 'admin'))) return res.status(400).json({ error: 'You can’t remove your own admin access.' });
  if (role !== undefined) { if (!ROLES.includes(role)) return res.status(400).json({ error: 'Pick a role.' }); await q('UPDATE staff_user SET role=$1 WHERE staff_id=$2', [role, id]); }
  if (active !== undefined) await q('UPDATE staff_user SET is_active=$1 WHERE staff_id=$2', [!!active, id]);
  if (active === false) await q('DELETE FROM trusted_device WHERE staff_id=$1', [id]);
  await audit(req, 'Changed staff account', `#${id} ${role ? 'role ' + role : ''} ${active !== undefined ? (active ? 'turned on' : 'turned off') : ''}`);
  res.json({ ok: true });
}));
router.post('/staff/:id/reset-mfa', requireRole('admin'), wrap(async (req, res) => {
  const id = +req.params.id;
  await q('UPDATE staff_user SET mfa_secret=NULL WHERE staff_id=$1', [id]);
  await q('DELETE FROM staff_backup_code WHERE staff_id=$1', [id]);
  await q('DELETE FROM trusted_device WHERE staff_id=$1', [id]);
  await audit(req, 'Reset two-step sign-in', `#${id}`);
  res.json({ ok: true });
}));

// ---------- field reports ----------
router.get('/entries', wrap(async (req, res) => {
  // ?status=recent gives the last 30 reports already reviewed, so a reviewer can change a decision.
  const status = ['pending', 'approved', 'rejected', 'recent', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const rows = await q(`
    SELECT fe.entry_id, fe.client_id, p.code AS ref, COALESCE(pl.code, epl.code) AS pillar, fe.place_label, fe.activities, fe.updated_at IS NOT NULL AS edited, fe.entry_type AS type, to_char(fe.entry_date,'YYYY-MM-DD') AS date,
      fe.latitude::float AS lat, fe.longitude::float AS lng, fe.note, COALESCE(su.full_name, fe.recorded_label) AS by, fe.review_status AS status,
      (SELECT json_object_agg(m.code, em.value) FROM entry_metric em JOIN metric m USING (metric_id) WHERE em.entry_id=fe.entry_id) AS m,
      (SELECT json_agg(photo_id) FROM photo WHERE entry_id=fe.entry_id) AS photo_ids,
      c.given_by, c.is_child, c.guardian_name, fe.location_approx,
      (SELECT json_agg(json_build_object('name',cp.person_name,'agreed',cp.agreed,'child',cp.is_child,'guardian',cp.guardian_name)) FROM consent_person cp WHERE cp.consent_id=c.consent_id) AS people
    FROM field_entry fe LEFT JOIN place p ON p.place_id=fe.place_id LEFT JOIN pillar pl ON pl.pillar_id=p.pillar_id LEFT JOIN pillar epl ON epl.pillar_id=fe.pillar_id
    LEFT JOIN staff_user su ON su.staff_id=fe.recorded_by LEFT JOIN consent c ON c.entry_id=fe.entry_id
    WHERE ${status === 'recent' ? "fe.review_status<>'pending' AND fe.entry_type<>'baseline'" : status === 'all' ? "fe.entry_type<>'baseline'" : 'fe.review_status=$1'}
    ORDER BY ${status === 'recent' ? 'fe.reviewed_at DESC NULLS LAST LIMIT 30' : 'fe.created_at'}`, ['recent', 'all'].includes(status) ? [] : [status]);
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
      i.giving_range AS giving, i.university_program AS university, i.source_page AS source, i.status, i.owner_id, su.full_name AS owner, to_char(i.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS claimed,
      i.is_spam AS spam, to_char(i.created_at,'YYYY-MM-DD') AS date, to_char(i.first_response_at,'YYYY-MM-DD') AS responded,
      (SELECT COUNT(*) FROM inquiry i2 WHERE i2.contact_id=i.contact_id)::int AS repeat,
      (SELECT json_agg(p.code) FROM inquiry_pillar ip JOIN pillar p USING (pillar_id) WHERE ip.inquiry_id=i.inquiry_id) AS pillars,
      (SELECT json_agg(support_type) FROM inquiry_support s WHERE s.inquiry_id=i.inquiry_id) AS support,
      (SELECT json_agg(json_build_object('from', CASE WHEN m.staff_id IS NULL THEN 'donor' ELSE 'staff' END, 'by', s2.full_name, 'text', m.body, 'date', to_char(m.created_at,'YYYY-MM-DD'), 'at', to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'emailed', m.emailed_at IS NOT NULL, 'emailError', m.email_error) ORDER BY m.created_at)
         FROM inquiry_message m LEFT JOIN staff_user s2 ON s2.staff_id=m.staff_id WHERE m.inquiry_id=i.inquiry_id) AS thread,
      (SELECT json_agg(to_char(n.created_at,'YYYY-MM-DD')||': '||n.body ORDER BY n.created_at) FROM inquiry_note n WHERE n.inquiry_id=i.inquiry_id) AS notes
    FROM inquiry i JOIN contact c USING (contact_id) LEFT JOIN staff_user su ON su.staff_id=i.owner_id
    ORDER BY i.created_at DESC`);
  res.json(rows.map(r => ({ ...r, id: 'Q-' + r.inquiry_id, pillars: r.pillars || [], support: r.support || [], thread: r.thread || [], notes: r.notes || [], repeat: r.repeat > 1 ? r.repeat : 0 })));
}));

const STATUSES = ['New', 'Contacted', 'In conversation', 'Partner/Donor', 'Closed'];
const INQ_TYPES = ['donor', 'funder', 'university', 'business', 'volunteer/mentor', 'other'];
router.patch('/inquiries/:id', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), b = req.body || {};
  if (b.status && !STATUSES.includes(b.status)) return res.status(400).json({ error: 'Unknown status.' });
  if (b.type && INQ_TYPES.includes(b.type)) await q('UPDATE inquiry SET inquiry_type=$1 WHERE inquiry_id=$2', [b.type, id]);
  await q(`UPDATE inquiry SET status=COALESCE($1,status), owner_id=CASE WHEN $2::boolean THEN $3::int ELSE owner_id END,
    is_spam=COALESCE($4,is_spam), first_response_at=CASE WHEN $1 IS NOT NULL AND $1<>'New' THEN COALESCE(first_response_at, now()) ELSE first_response_at END
    WHERE inquiry_id=$5`, [b.status || null, 'owner' in b, b.owner || null, typeof b.spam === 'boolean' ? b.spam : null, id]);
  await audit(req, `Inquiry Q-${id} updated`, JSON.stringify(b));
  res.json({ ok: true });
}));

// Staff reply. A person writes or approves every reply; it is saved, then emailed to the donor
// with a button to answer. If the email fails the reply is still saved and the error is shown.
router.post('/inquiries/:id/reply', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), text = clean(req.body.text, 5000);
  if (!text) return res.status(400).json({ error: 'Write a reply first.' });
  const [m] = await tx(async t => {
    const r = await t('INSERT INTO inquiry_message (inquiry_id, staff_id, body) VALUES ($1,$2,$3) RETURNING message_id', [id, req.session.staff.id, text]);
    await t(`UPDATE inquiry SET first_response_at=COALESCE(first_response_at, now()), status=CASE WHEN status='New' THEN 'Contacted' ELSE status END,
      owner_id=COALESCE(owner_id,$2), claimed_at=CASE WHEN owner_id IS NULL THEN now() ELSE claimed_at END WHERE inquiry_id=$1`, [id, req.session.staff.id]);
    return r;
  });
  await audit(req, `Replied to Q-${id}`);
  let emailed = false, error = null;
  if (!notify.ready()) error = 'Email is not set up yet, so the donor can only see this on their private link.';
  else {
    const [i] = await q('SELECT c.email, c.full_name, i.access_token FROM inquiry i JOIN contact c USING (contact_id) WHERE i.inquiry_id=$1', [id]);
    try {
      await notify.staffReply({ to: i.email, name: i.full_name, staffName: req.session.staff.name, text, token: i.access_token });
      emailed = true;
    } catch (e) {
      console.warn('Reply email failed:', e.name, e.message);
      error = /not verified|sandbox/i.test(e.message)
        ? 'Saved, but not emailed: Amazon SES is still in test mode and can only email srcasolomon.org addresses. Ask AWS for "production access" to email donors.'
        : 'Saved, but the email could not be sent. Try again later.';
    }
  }
  await q('UPDATE inquiry_message SET emailed_at=CASE WHEN $2 THEN now() END, email_error=$3 WHERE message_id=$1', [m.message_id, emailed, error]);
  res.json({ ok: true, emailed, error });
}));

// Tickets: one person handles each inquiry, so several staff can work at once without doubling up.
router.post('/inquiries/:id/claim', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), me = req.session.staff.id;
  const [i] = await q('SELECT i.owner_id, su.full_name AS owner FROM inquiry i LEFT JOIN staff_user su ON su.staff_id=i.owner_id WHERE i.inquiry_id=$1', [id]);
  if (!i) return res.status(404).json({ error: 'Inquiry not found.' });
  if (i.owner_id && i.owner_id !== me && !req.body.force) return res.status(409).json({ error: `${i.owner} is already handling this.`, owner: i.owner });
  await q(`UPDATE inquiry SET owner_id=$2, claimed_at=now(), status=CASE WHEN status='New' THEN 'In conversation' ELSE status END WHERE inquiry_id=$1`, [id, me]);
  await audit(req, i.owner_id && i.owner_id !== me ? `Took over Q-${id} from ${i.owner}` : `Took Q-${id}`);
  res.json({ ok: true });
}));
router.post('/inquiries/:id/release', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), s = req.session.staff;
  const [i] = await q('SELECT owner_id FROM inquiry WHERE inquiry_id=$1', [id]);
  if (!i) return res.status(404).json({ error: 'Inquiry not found.' });
  if (i.owner_id && i.owner_id !== s.id && s.role !== 'admin') return res.status(403).json({ error: 'Only the person handling it, or an admin, can let it go.' });
  await q('UPDATE inquiry SET owner_id=NULL, claimed_at=NULL WHERE inquiry_id=$1', [id]);
  await audit(req, `Let go of Q-${id}`);
  res.json({ ok: true });
}));

// AI draft of a reply. Only this conversation (name, type, messages) is sent to OpenAI; the draft
// goes into the reply box for a person to edit and send. Without a working key, a plain template is used.
const draftLimit = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: req => String(req.session.staff.id), standardHeaders: true, legacyHeaders: false, message: { error: 'Too many drafts. Try again in a minute.' } });
router.post('/inquiries/:id/draft', requireRole('editor'), draftLimit, wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, '');
  const [i] = await q('SELECT i.inquiry_type AS type, c.full_name AS name FROM inquiry i JOIN contact c USING (contact_id) WHERE i.inquiry_id=$1', [id]);
  if (!i) return res.status(404).json({ error: 'Inquiry not found.' });
  const thread = await q(`SELECT CASE WHEN staff_id IS NULL THEN 'Them' ELSE 'SR&C' END AS who, body FROM inquiry_message WHERE inquiry_id=$1 ORDER BY created_at`, [id]);
  const first = (i.name || '').split(' ')[0] || 'there', me = (req.session.staff.name || '').split(' ')[0];
  const fallback = `Hi ${first},\n\nThank you for reaching out to Solomon Rise & Care. [Answer their question here.]\n\nWarm regards,\n${me}\nSolomon Rise & Care`;
  const key = process.env.OPENAI_API_KEY;
  if (!key) return res.json({ draft: fallback, ai: false, note: 'AI is not set up, so this is a simple template.' });
  const tone = String(req.body.tone || '').slice(0, 100);
  try {
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-5-mini',
        instructions: `You draft email replies for staff of Solomon Rise & Care (SR&C), a charity in the Solomon Islands working in education, basic human needs (clean water, safe homes and food), and job creation. Write a warm, short, plain-English reply (under 160 words) to the latest message from "Them", signed by ${me || 'the staff member'}. Do not invent facts, numbers, dates, promises or links; where a specific fact is needed, write [square brackets] for staff to fill in. Reply with only the email body.${tone ? ' Tone: ' + tone + '.' : ''}`,
        input: `Inquiry type: ${i.type}. Their name: ${i.name}.\n\n` + thread.map(m => `${m.who}: ${m.body}`).join('\n\n'),
        max_output_tokens: 700, reasoning: { effort: 'low' }, store: false,
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!r.ok) { console.warn('AI draft failed with status', r.status); return res.json({ draft: fallback, ai: false, note: r.status === 401 ? 'The AI key is not working (ask an admin to update OPENAI_API_KEY), so this is a simple template.' : 'AI is busy, so this is a simple template.' }); }
    const out = await r.json();
    const draft = (out.output || []).filter(x => x.type === 'message').flatMap(x => x.content || []).map(p => p.text || '').join('\n').trim();
    res.json({ draft: draft || fallback, ai: !!draft });
  } catch (e) {
    console.warn('AI draft failed:', e.name);
    res.json({ draft: fallback, ai: false, note: 'AI did not answer, so this is a simple template.' });
  }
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

router.delete('/site/:list/:id', requireRole('editor'), wrap(async (req, res) => {
  const L = LISTS[req.params.list];
  if (!L) return res.status(404).json({ error: 'Unknown list' });
  const [row] = await q(`DELETE FROM ${L.table} WHERE ${L.table}_id=$1 RETURNING ${L.cols[0]} AS name`, [+req.params.id || 0]);
  if (!row) return res.status(404).json({ error: 'Already removed.' });
  await audit(req, `Removed from ${req.params.list}`, row.name);
  res.json({ ok: true });
}));

// Draft, live text and earlier published versions (for "Restore").
router.get('/content/:key', wrap(async (req, res) => {
  const key = clean(req.params.key, 50);
  const [c] = await q('SELECT live_body, draft_body FROM page_content WHERE content_key=$1', [key]);
  const history = await q(`SELECT to_char(v.published_at,'YYYY-MM-DD HH24:MI') AS when, COALESCE(s.full_name,'') AS by, v.body AS text
    FROM page_version v LEFT JOIN staff_user s ON s.staff_id=v.published_by WHERE v.content_key=$1 ORDER BY v.published_at DESC LIMIT 20`, [key]);
  res.json({ live: c?.live_body || '', draft: c?.draft_body ?? null, history });
}));

// ---------- consent list ----------
router.get('/consents', wrap(async (req, res) => {
  res.json(await q(`SELECT 'E-'||c.entry_id AS id, 'E-'||c.entry_id AS entry, c.given_by AS who, to_char(c.given_on,'YYYY-MM-DD') AS date, c.is_child AS child,
      COALESCE(c.guardian_name,'') AS guardian, c.withdrawn_at IS NOT NULL AS withdrawn, COALESCE(p.name, fe.place_label) AS place
    FROM consent c JOIN field_entry fe USING (entry_id) LEFT JOIN place p ON p.place_id=fe.place_id ORDER BY c.consent_id DESC`));
}));

// ---------- university applications: score, approve, release milestone funds ----------
const MILESTONES = ['Proposal', 'Midpoint progress report', 'Final report and handoff'];
router.get('/applications', wrap(async (req, res) => {
  const rows = await q(`SELECT a.application_id, 'u'||a.problem_id AS problem, a.team_name AS team, a.contact_email AS contact, a.pitch, a.status,
      (SELECT SUM(score)::int FROM rubric_score r WHERE r.application_id=a.application_id) AS score,
      COALESCE((SELECT json_agg(json_build_object('seq',m.seq,'name',m.name,'amt',m.amount::float,'paid',m.funds_released_at IS NOT NULL) ORDER BY m.seq) FROM milestone m WHERE m.application_id=a.application_id),'[]') AS milestones
    FROM university_application a ORDER BY a.created_at DESC`);
  res.json(rows.map(r => ({ ...r, id: 'A-' + r.application_id })));
}));
router.post('/applications/:id/score', requireRole('editor'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), b = req.body || {}, crit = ['Impact', 'Feasibility', 'Team fit', 'Local fit'];
  const sc = crit.map(k => Math.round(+b[k]));
  if (sc.some(n => !(n >= 1 && n <= 5))) return res.status(400).json({ error: 'Score each question 1 to 5.' });
  const total = sc.reduce((a, n) => a + n, 0), amount = Math.max(0, +b.amount || 0), status = total >= 14 ? 'Approved' : 'Declined';
  await tx(async t => {
    const [a] = await t(`SELECT status FROM university_application WHERE application_id=$1 FOR UPDATE`, [id]);
    if (!a || a.status !== 'Submitted') throw Object.assign(new Error('This application was already scored.'), { status: 409, expose: true });
    for (let i = 0; i < crit.length; i++) await t('INSERT INTO rubric_score (application_id, criterion, score, reviewer_id) VALUES ($1,$2,$3,$4)', [id, crit[i], sc[i], req.session.staff.id]);
    await t('UPDATE university_application SET status=$2, funding_total=$3 WHERE application_id=$1', [id, status, status === 'Approved' ? amount : null]);
    if (status === 'Approved') for (let i = 0; i < MILESTONES.length; i++)
      await t('INSERT INTO milestone (application_id, seq, name, amount) VALUES ($1,$2,$3,$4)', [id, i + 1, MILESTONES[i], Math.round(amount / MILESTONES.length)]);
  });
  await audit(req, `Application A-${id} scored ${total}/20`, status);
  res.json({ ok: true, total, status });
}));
router.post('/applications/:id/milestones/:seq/release', requireRole('admin'), wrap(async (req, res) => {
  const id = +String(req.params.id).replace(/\D/g, ''), seq = +req.params.seq;
  const r = await q(`UPDATE milestone SET report_received_at=COALESCE(report_received_at, now()), funds_released_at=now()
    WHERE application_id=$1 AND seq=$2 AND funds_released_at IS NULL RETURNING name`, [id, seq]);
  if (!r.length) return res.status(409).json({ error: 'Already released.' });
  await audit(req, `A-${id} milestone funds released`, r[0].name);
  res.json({ ok: true });
}));

router.get('/audit', requireRole('editor'), wrap(async (req, res) => {
  res.json(await q(`SELECT to_char(a.created_at,'YYYY-MM-DD HH24:MI') AS when, COALESCE(s.full_name,'Website') AS who, a.action || CASE WHEN a.detail<>'' THEN ' — '||a.detail ELSE '' END AS what
    FROM audit_log a LEFT JOIN staff_user s USING (staff_id) ORDER BY a.created_at DESC LIMIT 200`));
}));

module.exports = router;
