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
const { eligiblePhotos, photoId, libraryPhotoId, readWebsitePhoto, eligibleWebsitePhotoIds } = require('../site-photos');
const limits = require('../limits');

// Approved reports in the shape the front end already understands.
// Stories are only included when consent is active (and a guardian agreed for a child).
async function publicEntries() {
  const rows = await q(`
    SELECT fe.entry_id, fe.client_id, p.code AS ref, COALESCE(pl.code, epl.code) AS pillar, fe.entry_type AS type, fe.place_label, fe.activities,
           to_char(fe.entry_date,'YYYY-MM-DD') AS date, fe.latitude AS lat, fe.longitude AS lng,
           fe.note, COALESCE(fe.post_to_stories, TRUE) AS post_to_stories, fe.story_photo_id, COALESCE(su.full_name, fe.recorded_label, 'Field staff') AS by,
           (SELECT json_object_agg(m.code, em.value) FROM entry_metric em JOIN metric m USING (metric_id)
             WHERE em.entry_id = fe.entry_id AND m.is_public) AS m,
           (SELECT json_agg(ph.photo_id ORDER BY ph.photo_id) FROM photo ph WHERE ph.entry_id = fe.entry_id AND COALESCE(ph.map_approved, TRUE)) AS photo_ids,
           c.given_by, c.is_child, c.guardian_name, c.withdrawn_at
    FROM field_entry fe
    LEFT JOIN place p ON p.place_id = fe.place_id LEFT JOIN pillar pl ON pl.pillar_id = p.pillar_id
    LEFT JOIN pillar epl ON epl.pillar_id = fe.pillar_id
    LEFT JOIN staff_user su ON su.staff_id = fe.recorded_by
    LEFT JOIN consent c ON c.entry_id = fe.entry_id
    WHERE fe.review_status = 'approved'
    ORDER BY fe.entry_date DESC, fe.entry_id DESC`);
  const consentOk = r => r.given_by && !r.withdrawn_at && (!r.is_child || r.guardian_name);
  return (rows
    .filter(r => r.type !== 'story' || consentOk(r))
    .map(r => ({
      id: 'E-' + r.entry_id, cid: r.client_id, ref: r.ref, placeLabel: r.place_label, activities: r.activities || [], pillar: r.pillar, type: r.type, date: r.date,
      lat: r.lat == null ? null : +r.lat, lng: r.lng == null ? null : +r.lng,
      note: r.type !== 'story' || r.post_to_stories ? r.note : null, postToStories: r.post_to_stories, by: r.by, status: 'approved', story: r.type === 'story',
      m: Object.fromEntries(Object.entries(r.m || {}).map(([k, v]) => [k, +v])),
      storyPhoto: r.type === 'story' && r.post_to_stories && r.story_photo_id && consentOk(r)
        ? `/api/public/photo/${r.story_photo_id}` : null,
      photos: consentOk(r) ? (r.photo_ids || []).map(id => `/api/public/photo/${id}`) : [],
    })));
}
router.get('/entries', wrap(async (req, res) => res.json(await publicEntries())));

// A photo is only served if its report is approved and consent is active.
router.get('/photo/:id', wrap(async (req, res) => {
  const [p] = await q(`SELECT ph.mime_type, ph.data FROM photo ph
    JOIN field_entry fe ON fe.entry_id = ph.entry_id AND fe.review_status='approved'
    JOIN consent c ON c.entry_id = fe.entry_id AND c.withdrawn_at IS NULL AND (NOT c.is_child OR c.guardian_name IS NOT NULL)
    WHERE ph.photo_id = $1 AND (COALESCE(ph.map_approved, TRUE)
      OR (fe.entry_type='story' AND fe.post_to_stories AND fe.story_photo_id=ph.photo_id))`, [+req.params.id || 0]);
  if (!p) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type(p.mime_type).send(p.data);
}));

// Recheck consent for website replacements on every request.
router.get('/site-photo/:id', wrap(async (req,res) => {
  res.set('Cache-Control','no-store');
  const id=Number(req.params.id);
  const photo=photoId(id)?
    (await q(`SELECT ph.mime_type, ph.data ${eligiblePhotos} AND ph.photo_id=$1`,[id]))[0]:
    await readWebsitePhoto(q,req.params.id);
  if(!photo)return res.status(404).end();
  res.type(photo.mime_type).send(photo.data);
}));

async function publicSiteContent(){
  const content=await published();
  const images=Object.entries(content.values).filter(([key,value])=>key.endsWith('/image')&&libraryPhotoId(value?.photoId));
  if(!images.length)return content;
  const ids=[...new Set(images.map(([,value])=>value.photoId))];
  const values={...content.values};
  const fieldIds=ids.filter(photoId);
  const [fieldRows,websiteIds]=await Promise.all([
    fieldIds.length?q(`SELECT ph.photo_id ${eligiblePhotos} AND ph.photo_id=ANY($1::int[])`,[fieldIds]):[],
    eligibleWebsitePhotoIds(q,ids),
  ]);
  const approved=new Set([...fieldRows.map(row=>row.photo_id),...websiteIds]);
  for(const [key,value] of images)if(!approved.has(value.photoId))delete values[key];
  return {...content,values};
}

// Words, contacts, documents and problems that staff manage in the admin site.
async function publicSite() {
  const [mission] = await q(`SELECT live_body FROM page_content WHERE content_key='mission'`);
  const [places, pillars, metrics] = await Promise.all([
    q(`SELECT p.code AS id, p.name, p.kind, pl.code AS pillar, p.hub, p.latitude::float AS lat,
      p.longitude::float AS lng, p.blurb, p.status_label AS status, p.start_note AS "startDate",
      p.stage
      FROM place p JOIN pillar pl USING (pillar_id) ORDER BY p.place_id`),
    q('SELECT code, name FROM pillar ORDER BY pillar_id'),
    q('SELECT code, label FROM metric WHERE is_public ORDER BY metric_id'),
  ]);
  return {
    mission: mission?.live_body,
    content: await publicSiteContent(),
    map: { places, pillars, metrics, googleMaps },
    contacts: await q('SELECT site_contact_id AS id, full_name AS name, role, email, handles AS "for" FROM site_contact ORDER BY site_contact_id'),
    board: await q('SELECT board_member_id AS id, full_name AS name, role FROM board_member ORDER BY board_member_id'),
    docs: await q('SELECT document_id AS id, title, doc_year AS year, url FROM document ORDER BY document_id'),
    spend: await q('SELECT spending_line_id AS id, label, amount::float AS amount FROM spending_line ORDER BY spending_line_id'),
    problems: await q(`SELECT 'u'||problem_id AS id, title, why, pl.code AS pillar, COALESCE(details,'{}'::jsonb) AS details,
      deadline::text AS deadline, featured FROM university_problem up JOIN pillar pl USING (pillar_id)
      WHERE is_open AND (deadline IS NULL OR deadline >= (now() AT TIME ZONE 'UTC')::date)
      ORDER BY featured DESC, problem_id`),
  };
}
router.get('/site', wrap(async (req, res) => res.json(await publicSite())));

// ---------- inquiry form ----------
// Spam protection: a hidden "website" field bots fill in, plus a limit of 3 messages per minute per IP.
const formLimit = rateLimit({ windowMs: 60 * 1000, limit: +process.env.FORM_RATE_LIMIT || 3, standardHeaders: true, legacyHeaders: false, message: { error: 'Please wait a minute before sending again.' } });
const TYPES = ['donor', 'funder', 'university', 'business', 'volunteer/mentor', 'other'];
const SUPPORT = ['funding', 'student projects', 'mentoring', 'expertise', 'in-kind'];
const looksSpammy = t => /click here|crypto|viagra|casino|https?:\/\//i.test(t);

router.post('/inquiries', formLimit, wrap(async (req, res) => {
  const b = req.body || {};
  const email = clean(b.email, 200).toLowerCase(), name = clean(b.name, 200), message = clean(b.message, 5000);
  const type = TYPES.includes(b.type) ? b.type : null;
  if (!type || !name || !isEmail(email) || !message) return res.status(400).json({ error: 'Please add the inquiry type, your name, a valid email and a message.' });
  if (b.consent !== true) return res.status(400).json({ error: 'Please tick the box so we can reply to you.' });
  const pillars = [...new Set((Array.isArray(b.pillars) ? b.pillars : []).filter(p => ['education', 'needs', 'jobs'].includes(p)))];
  const support = [...new Set((Array.isArray(b.support) ? b.support : []).filter(s => SUPPORT.includes(s)))];
  const country = clean(b.country, 100), organization = clean(b.org, 200), giving = clean(b.giving, 50), university = clean(b.university, 200);
  if (!country || !pillars.length || !support.length) return res.status(400).json({ error: 'Choose your location, at least one area of interest, and at least one type of support.' });
  if (['funder', 'university', 'business'].includes(type) && !organization) return res.status(400).json({ error: 'Add your organization and role.' });
  if (['donor', 'funder'].includes(type) && !giving) return res.status(400).json({ error: 'Choose a giving range.' });
  if (type === 'university' && !university) return res.status(400).json({ error: 'Add your university and program.' });
  const token = crypto.randomBytes(24).toString('base64url');
  // More spam checks: a form sent faster than a person can type, the same message twice, or one
  // email sending many messages in a day is quietly accepted but not stored again.
  // Bot signs: the hidden field is filled in, or the form was sent a moment after it was opened
  // (measured on the visitor's own phone, so clocks don't matter). These are never thrown away:
  // they are saved and marked as spam, so a real person caught by mistake can still be found.
  const typedMs = +b.typedMs;
  const bot = !!(b.hp || b.website) || (Number.isFinite(typedMs) && typedMs > 0 && typedMs < 1500);
  const spam = bot || looksSpammy(message);
  const [recent] = await q(`SELECT count(*)::int AS n, bool_or(m.body = $2) AS same FROM inquiry i JOIN contact c USING (contact_id)
    JOIN inquiry_message m ON m.inquiry_id = i.inquiry_id AND m.staff_id IS NULL
    WHERE c.email = $1 AND i.created_at > now() - interval '1 day'`, [email, message]);
  if (recent.same) return res.json({ ok: true, duplicate: true });
  if (recent.n >= 5) return res.status(429).json({ error: 'We already have several messages from you today. We’ll reply soon.' });

  const out = await tx(async t => {
    // Repeat submitters are matched by email: one contact, many inquiries.
    const [c] = await t(`INSERT INTO contact (email, full_name, phone, organization, country, newsletter)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (email) DO UPDATE SET full_name=EXCLUDED.full_name,
        phone=COALESCE(NULLIF(EXCLUDED.phone,''),contact.phone), organization=COALESCE(NULLIF(EXCLUDED.organization,''),contact.organization),
        newsletter=contact.newsletter OR EXCLUDED.newsletter
      RETURNING contact_id`, [email, name, clean(b.phone, 50), organization, country, b.newsletter === true]);
    const [i] = await t(`INSERT INTO inquiry (contact_id, inquiry_type, giving_range, university_program, source_page, is_spam, access_token)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING inquiry_id`,
      [c.contact_id, type, giving || null, university || null, clean(b.source, 50) || '#contact', spam, token]);
    for (const p of pillars) await t('INSERT INTO inquiry_pillar (inquiry_id, pillar_id) SELECT $1, pillar_id FROM pillar WHERE code=$2', [i.inquiry_id, p]);
    for (const s of support) await t('INSERT INTO inquiry_support (inquiry_id, support_type) VALUES ($1,$2)', [i.inquiry_id, s]);
    await t('INSERT INTO inquiry_message (inquiry_id, body) VALUES ($1,$2)', [i.inquiry_id, message]);
    // The automatic "we got it" reply, saved in the conversation so the sender and staff both see it.
    const [auto] = await t(`INSERT INTO inquiry_message (inquiry_id, body, is_auto) VALUES ($1,$2,TRUE) RETURNING message_id`, [i.inquiry_id, notify.autoReplyText(name)]);
    i.autoId = auto.message_id;
    return i;
  });
  res.json({ ok: true, id: 'Q-' + out.inquiry_id, token });
  // Emails go out after answering, so a slow or failed email never loses the message.
  if (!notify.ready()) await q('UPDATE inquiry_message SET email_error=$2 WHERE message_id=$1', [out.autoId, 'Email is not set up, so this shows only on their private link.']);
  else if (spam) await q('UPDATE inquiry_message SET email_error=$2 WHERE message_id=$1', [out.autoId, 'Not emailed because this looks like spam.']);
  if (notify.ready() && !spam) {
    notify.inquiryReceived({ to: email, name, token })
      .then(() => q('UPDATE inquiry_message SET emailed_at=now() WHERE message_id=$1', [out.autoId]))
      .catch(e => { console.warn('Inquiry confirmation email failed:', e.message);
        return q('UPDATE inquiry_message SET email_error=$2 WHERE message_id=$1', [out.autoId, /not verified|sandbox/i.test(e.message) ? 'Not emailed: Amazon SES is still in test mode.' : 'The automatic email could not be sent.']); })
      .catch(() => {});
    notify.notifyStaff(out.inquiry_id, { subject: `New ${type} inquiry from ${name} (Q-${out.inquiry_id})`, text: `${name} wrote: "${message.slice(0, 300)}${message.length > 300 ? '…' : ''}"` })
      .catch(e => console.warn('Staff notification failed:', e.message));
  }
}));

// The donor's private conversation page (the token in the emailed link is the only key).
router.get('/conversation/:token', limits.conversationRead, wrap(async (req, res) => {
  const [i] = await q(`SELECT i.inquiry_id, c.email, su.full_name AS owner FROM inquiry i JOIN contact c USING (contact_id)
    LEFT JOIN staff_user su ON su.staff_id = i.owner_id WHERE i.access_token=$1`, [req.params.token]);
  if (!i) return res.status(404).json({ error: 'This link is not valid.' });
  const thread = await q(`SELECT CASE WHEN m.staff_id IS NULL AND NOT m.is_auto THEN 'donor' ELSE 'staff' END AS "from", COALESCE(su.full_name, CASE WHEN m.is_auto THEN 'Solomon Rise & Care' END) AS by,
    m.body AS text, to_char(m.created_at,'YYYY-MM-DD') AS date FROM inquiry_message m LEFT JOIN staff_user su USING (staff_id)
    WHERE inquiry_id=$1 ORDER BY m.created_at, m.message_id`, [i.inquiry_id]);
  res.json({ email: i.email, owner: i.owner, thread });
}));

router.post('/conversation/:token', limits.conversation, formLimit, wrap(async (req, res) => {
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

// University applications from the public project board: a short summary plus the team's
// 1-2 page response as a PDF or Word file (checked by its first bytes, not just its name).
const DOC_MAX = 4 * 1024 * 1024;
function readDoc(doc) {
  if (!doc || typeof doc.data !== 'string') return { error: 'Please attach your 1–2 page response (PDF or Word).' };
  const name = clean(doc.name, 200).replace(/[^\w .()-]/g, '_') || 'response';
  let buf;
  try { buf = Buffer.from(doc.data.replace(/^data:[^,]*,/, ''), 'base64'); } catch { buf = null; }
  if (!buf || !buf.length) return { error: 'That file looks empty. Please attach it again.' };
  if (buf.length > DOC_MAX) return { error: 'Please keep the file under 4 MB (1–2 pages).' };
  const head = buf.subarray(0, 8), ext = (name.split('.').pop() || '').toLowerCase();
  let mime = null;
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') mime = 'application/pdf';
  else if (head[0] === 0x50 && head[1] === 0x4b && ext === 'docx') mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (!mime) return { error: 'Please attach a PDF or Word (.docx) file.' };
  // Rough page count for PDFs, shown to reviewers (Word files are checked by the reviewer).
  let pages = null;
  if (mime === 'application/pdf') { const n = (buf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) || []).length; pages = n || null; }
  return { name, mime, buf, pages };
}
const docLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: +process.env.APPLY_RATE_LIMIT || 5, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many applications from here. Please try again in an hour.' } });
router.post('/applications', formLimit, docLimit, wrap(async (req, res) => {
  const b = req.body || {};
  const pid = typeof b.problem === 'string' && /^u[1-9]\d{0,9}$/.test(b.problem) ? Number(b.problem.slice(1)) : 0;
  if (b.website) return res.json({ ok: true }); // honeypot
  const team = clean(b.team, 200), contact = clean(b.contact, 200).toLowerCase(), pitch = clean(b.pitch, 1000), uni = clean(b.university, 200);
  if (!pid || pid > 2147483647 || !team || !uni || !isEmail(contact) || !pitch || b.consent !== true) {
    return res.status(400).json({ error: 'Fill in your team, university, email and summary, and confirm your consent.' });
  }
  const doc = readDoc(b.doc);
  if (doc.error) return res.status(400).json({ error: doc.error });
  const result = await tx(async t => {
    const [open] = await t(`SELECT 1 FROM university_problem WHERE problem_id=$1 AND is_open
      AND (deadline IS NULL OR deadline >= (now() AT TIME ZONE 'UTC')::date) FOR UPDATE`, [pid]);
    if (!open) return 400;
    const [dup] = await t(`SELECT 1 FROM university_application WHERE problem_id=$1 AND lower(contact_email)=$2
      AND created_at > now() - interval '1 day'`, [pid, contact]);
    if (dup) return 409;
    await t(`INSERT INTO university_application (problem_id, team_name, contact_email, pitch, university,
      doc_name, doc_mime, doc_size, doc_pages, doc_data, consent_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())`, [pid, team, contact, pitch, uni, doc.name, doc.mime, doc.buf.length, doc.pages, doc.buf]);
    return 200;
  });
  if (result === 400) return res.status(400).json({ error: 'This opportunity is closed.' });
  if (result === 409) return res.status(409).json({ error: 'We already have a response from this email for this challenge today.' });
  res.json({ ok: true });
}));

// The shared link keeps its code in the URL fragment. Only this POST sends it to the server.
router.post('/milestone-reports', formLimit, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const { code, report, consent } = req.body || {};
  if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code) ||
      typeof report !== 'string' || !report.trim() || report.length > 10000 || consent !== true) {
    return res.status(400).json({ error: 'Use a valid invitation link, add your report, and confirm consent.' });
  }
  const result = await tx(async t => {
    const [m] = await t(`UPDATE milestone SET report_text=$2, report_received_at=now()
      WHERE report_code=$1 AND report_text IS NULL AND report_approved_at IS NULL AND funds_released_at IS NULL
      AND EXISTS (SELECT 1 FROM university_application a WHERE a.application_id=milestone.application_id AND a.status='Approved')
      RETURNING application_id, seq`, [code, report.trim()]);
    if (!m) return false;
    await t('INSERT INTO audit_log (action) VALUES ($1)', [`Team submitted report for A-${m.application_id} milestone ${m.seq}`]);
    return true;
  });
  if (!result) return res.status(409).json({ error: 'This link is unavailable or a report is already waiting for review.' });
  res.json({ ok: true });
}));

// One-click unsubscribe from donor updates (the link at the bottom of each update).
router.get('/unsubscribe', limits.conversation, wrap(async (req, res) => {
  const t = clean(String(req.query.t || ''), 100);
  const page = (h, p) => res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h} - Solomon Rise &amp; Care</title>
<body style="font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#1d2b36;line-height:1.55"><h1 style="color:#1a5e7a">${h}</h1><p>${p}</p><p><a href="/" style="color:#c8323e">Go to srcasolomon.org</a></p></body>`);
  if (t === 'test') return page('This was a test', 'In a real update, this link stops further updates.');
  const r = t ? await q('UPDATE contact SET unsubscribed_at=COALESCE(unsubscribed_at, now()) WHERE unsub_token=$1 RETURNING contact_id', [t]) : [];
  if (!r.length) return page('Link not recognised', 'This unsubscribe link is not valid. If you keep getting updates, reply to us from the contact page.');
  await q(`INSERT INTO audit_log (staff_id, action, detail) VALUES (NULL, 'Donor unsubscribed from updates', $1)`, ['contact #' + r[0].contact_id]);
  page('You’re unsubscribed', 'You won’t get any more donor updates from Solomon Rise &amp; Care. Thank you for your support.');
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
// The page itself carries this data on first load, so visitors on slow 3G don't wait for extra requests.
module.exports.publicEntries = publicEntries;
module.exports.publicSite = publicSite;
