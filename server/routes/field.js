// Field app sync API.
// The phone saves every report locally first, then sends a batch whenever it has signal.
// Each report carries a client_id (UUID made on the phone). The database has a UNIQUE
// constraint on client_id, so if a batch is sent twice (dropped connection, retry), the second
// copy is ignored: nothing is lost and nothing is duplicated (client acceptance test).
const router = require('express').Router();
const { q, tx } = require('../db');
const { requireStaff, audit, clean, wrap } = require('../lib');
const MAX_PHOTOS = 10; // per report

const TYPES = ['visit', 'served', 'built', 'business', 'story', 'report'];
const ACTIVITIES = ['visit', 'helped', 'built', 'food', 'school', 'training', 'business', 'story', 'photo', 'other'];
const PILLARS = ['education', 'needs', 'jobs'];
// The four kinds of report in SR&C's requirements. Older app versions may still send the others.
const FORM_TYPES = ['visit', 'served', 'business', 'story'];
// Numbers each kind of report must include (0 is allowed; blank is not).
const NEEDS = { served: ['served'], business: ['employees', 'hours', 'revenue'] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Places and metrics the app can offer (cached on the phone for offline use).
router.get('/places', requireStaff, wrap(async (req, res) => {
  res.json(await q(`SELECT p.code AS id, p.name, p.kind, pl.code AS pillar, p.hub, p.latitude::float AS lat, p.longitude::float AS lng
    FROM place p JOIN pillar pl USING (pillar_id) ORDER BY p.place_id`));
}));

router.post('/entries', requireStaff, wrap(async (req, res) => {
  const items = Array.isArray(req.body.entries) ? req.body.entries.slice(0, 50) : [];
  const saved = [], duplicates = [], rejected = [], retry = [], problems = {}, conflicts = [];
  for (const e of items) {
    if (!UUID.test(String(e.cid)) || !TYPES.includes(e.type) || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.date))) { rejected.push(e.cid); continue; }
    if (e.photos != null && (!Array.isArray(e.photos) || e.photos.length > MAX_PHOTOS)) {
      rejected.push(e.cid);
      problems[e.cid] = `Choose up to ${MAX_PHOTOS} photos for this report.`;
      continue;
    }
    // Photos can arrive with the report or after it (photosPending: uploaded in the background).
    if (e.voice && e.type !== 'story') {
      rejected.push(e.cid);
      problems[e.cid] = 'Voice recordings can only be added to story reports.';
      continue;
    }
    const hasMedia = (e.photos || []).length || e.oldPhotos || +e.photosPending > 0 || e.type === 'story';
    const people = consentPeople(e);
    // Photos of places or things (no people shown) don't need anyone's consent; stories always do.
    const noPeople = e.noPeople === true && e.type !== 'story' && !people.length;
    // Consent is recorded for each person shown when there are photos or a story;
    // every person must have agreed, and a child needs a parent or guardian's name.
    if (hasMedia && !noPeople && (!people.length || people.some(p => !p.name || !p.agreed || (p.child && !p.guardian)))) { rejected.push(e.cid); problems[e.cid] = 'Add the name of each person shown and tick that they said yes, or tick “No people in these photos”.'; continue; }
    if (e.form === 2) { // reports from the current app: check the required fields
      if (!FORM_TYPES.includes(e.type) || !PILLARS.includes(e.pillar) || e.date > today()) { rejected.push(e.cid); continue; }
      const latitude = num(e.lat), longitude = num(e.lng);
      if (latitude == null || longitude == null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        rejected.push(e.cid);
        problems[e.cid] = 'A valid GPS location is required.';
        continue;
      }
      if ((NEEDS[e.type] || []).some(k => num((e.m || {})[k]) == null)) { rejected.push(e.cid); continue; }
      if (e.type === 'story' && !clean(e.note) && !e.voice) { rejected.push(e.cid); continue; }
    }
    if (e.type === 'story' && e.voice) {
      const [existing] = await q('SELECT recorded_by FROM field_entry WHERE client_id=$1', [e.cid]);
      if (existing && !e.edit) { duplicates.push(e.cid); continue; }
      if (e.edit && (!existing || (existing.recorded_by !== req.session.staff.id && !['editor', 'admin'].includes(req.session.staff.role)))) {
        rejected.push(e.cid);
        continue;
      }
      try {
        const transcript = await transcribeStory(e.voice);
        const note = clean(e.note, 4000);
        e.note = clean(transcript + (note ? '\n\nNote: ' + note : ''), 4000);
      } catch (error) {
        if (error.recordingProblem) {
          rejected.push(e.cid);
          problems[e.cid] = 'Could not read the recording. Record again, or remove the recording and type the story.';
        } else {
          retry.push(e.cid);
          console.warn('Field story transcription unavailable', error.code || error.name);
        }
        continue;
      }
    }
    e._people = people; e._noPeople = noPeople;
    const result = await tx(async t => {
      if (e.edit) { const r = await editEntry(t, req, e, hasMedia); if (r === 'conflict') { conflicts.push(e.cid); return 'saved'; } return r; }
      // A listed place (ref) or a place the field worker typed in (placeLabel + focus area).
      const [place] = e.ref ? await t('SELECT place_id FROM place WHERE code=$1', [String(e.ref)]) : [];
      const label = clean(e.placeLabel, 200);
      if (!place && !label) return 'rejected';
      const pillarCode = PILLARS.includes(e.pillar) ? e.pillar : null;
      const acts = (Array.isArray(e.activities) ? e.activities : []).filter(a => ACTIVITIES.includes(a));
      const ins = await t(`INSERT INTO field_entry (client_id, place_id, place_label, pillar_id, activities, entry_type, entry_date, latitude, longitude, location_approx, note, recorded_by)
        VALUES ($1,$2,$3,(SELECT pillar_id FROM pillar WHERE code=$4),$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (client_id) DO NOTHING RETURNING entry_id`,
        [e.cid, place ? place.place_id : null, place ? null : label, place ? null : pillarCode, acts, e.type, e.date, num(e.lat), num(e.lng), !!e.approx, clean(e.note, 4000) || null, req.session.staff.id]);
      if (!ins.length) return 'duplicate';
      const id = ins[0].entry_id;
      for (const [code, v] of Object.entries(e.m || {})) {
        if (num(v) == null || num(v) < 0) continue;
        await t('INSERT INTO entry_metric (entry_id, metric_id, value) SELECT $1, metric_id, $3 FROM metric WHERE code=$2', [id, code, num(v)]);
      }
      if (hasMedia) await saveConsent(t, id, e);
      for (const [i, data] of (e.photos || []).entries()) await savePhoto(id, data, 'p' + i, t);
      return 'saved';
    });
    ({ saved, duplicates, rejected })[result === 'saved' ? 'saved' : result === 'duplicate' ? 'duplicates' : 'rejected'].push(e.cid);
  }
  const edits = items.filter(e => e.edit && saved.includes(e.cid)).length;
  if (saved.length) await audit(req, 'Field reports synced', `${saved.length - edits} new, ${edits} edited, ${duplicates.length} already had`);
  if (conflicts.length) await audit(req, 'Field report edit conflict', `${conflicts.length} report(s) were changed by two people; both versions kept for review`);
  res.json({ saved, duplicates, rejected, retry, problems, conflicts });
}));

async function transcribeStory(voice) {
  const audio = /^data:([^;,]*)(?:;[^;,]*)*;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(String(voice));
  const bytes = audio ? Buffer.from(audio[2], 'base64') : Buffer.alloc(0);
  const type = audio?.[1].toLowerCase();
  const knownFormats = /^(?:audio|video)\/(webm|mp4|ogg|wav|mpeg|x-m4a|m4a)$/;
  // Some iPhone recordings arrive with a generic MIME type. Identify MP4 from its file header.
  const isMp4 = bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
  const format = isMp4 ? 'mp4' : knownFormats.exec(type)?.[1];
  const recordingError = () => Object.assign(new Error('Unreadable recording'), { recordingProblem: true });
  if (!bytes.length || !format) throw recordingError();
  const extension = { mpeg: 'mp3', 'x-m4a': 'm4a' }[format] || format;
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw Object.assign(new Error('Transcription not configured'), { code: 'missing_api_key' });
  const body = new FormData();
  body.set('model', process.env.OPENAI_TRANSCRIPTION_MODEL || 'gpt-transcribe');
  body.set('file', new Blob([bytes], { type: isMp4 ? 'audio/mp4' : type }), 'story.' + extension);
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key }, body, signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw Object.assign(new Error('Transcription request failed'), { code: 'http_' + response.status });
  }
  const transcript = clean((await response.json()).text, 4000);
  if (!transcript) throw recordingError();
  return transcript;
}

// Change a report that already synced. Allowed for the person who wrote it, or an editor/admin.
// The edit goes back to "pending" so a reviewer checks it before the public numbers change.
// Conflicts: the phone says which version it started from. If someone else changed the report since
// then, this edit is kept as a second version and staff choose; nothing is overwritten silently.
async function editEntry(t, req, e, hasMedia) {
  const [fe] = await t('SELECT entry_id, recorded_by, review_status, version FROM field_entry WHERE client_id=$1 FOR UPDATE', [e.cid]);
  if (!fe) return 'rejected';
  const me = req.session.staff;
  if (fe.recorded_by !== me.id && !['editor', 'admin'].includes(me.role)) return 'rejected';
  const [place] = e.ref ? await t('SELECT place_id FROM place WHERE code=$1', [String(e.ref)]) : [];
  if (!place && !clean(e.placeLabel, 200)) return 'rejected';
  const start = Math.max(0, Math.min(50, parseInt(e.photoStart, 10) || 0));
  if ((e.photos || []).length && start + e.photos.length > MAX_PHOTOS) return 'rejected';
  // New photos are numbered after the ones already sent, so a retried edit can't add the same photo twice.
  for (const [i, data] of (e.photos || []).entries()) await savePhoto(fe.entry_id, data, 'p' + (start + i), t);
  const base = parseInt(e.baseVersion, 10);
  if (base && base !== fe.version) {
    const { photos: _p, voice: _v, _people, _noPeople, ...data } = e;
    await t('INSERT INTO field_entry_conflict (entry_id, data, staff_id) VALUES ($1,$2::jsonb,$3)', [fe.entry_id, JSON.stringify({ ...data, people: _people, noPeople: _noPeople }), me.id]);
    await t(`UPDATE field_entry SET review_status='pending', reviewed_by=NULL, reviewed_at=NULL WHERE entry_id=$1`, [fe.entry_id]);
    return 'conflict';
  }
  await applyEdit(t, fe.entry_id, e, hasMedia);
  return 'saved';
}
async function applyEdit(t, entryId, e, hasMedia) {
  const [place] = e.ref ? await t('SELECT place_id FROM place WHERE code=$1', [String(e.ref)]) : [];
  const label = clean(e.placeLabel, 200);
  const acts = (Array.isArray(e.activities) ? e.activities : []).filter(a => ACTIVITIES.includes(a));
  await t(`UPDATE field_entry SET place_id=$2, place_label=$3, pillar_id=(SELECT pillar_id FROM pillar WHERE code=$4), activities=$5, entry_type=$6,
      entry_date=$7, latitude=$8, longitude=$9, location_approx=$11, note=$10, review_status='pending', post_to_stories=FALSE, story_photo_id=NULL, reviewed_by=NULL, reviewed_at=NULL, updated_at=now(), version=version+1
    WHERE entry_id=$1`,
    [entryId, place ? place.place_id : null, place ? null : label, place ? null : (PILLARS.includes(e.pillar) ? e.pillar : null), acts, e.type, e.date, num(e.lat), num(e.lng), clean(e.note, 4000) || null, !!e.approx]);
  await t('DELETE FROM entry_metric WHERE entry_id=$1', [entryId]);
  for (const [code, v] of Object.entries(e.m || {})) {
    if (num(v) == null || num(v) < 0) continue;
    await t('INSERT INTO entry_metric (entry_id, metric_id, value) SELECT $1, metric_id, $3 FROM metric WHERE code=$2', [entryId, code, num(v)]);
  }
  if (hasMedia) await saveConsent(t, entryId, e);
}

// The signed-in person's own recent reports, so they can see what happened to them and fix one.
router.get('/mine', requireStaff, wrap(async (req, res) => {
  const rows = await q(`
    SELECT fe.entry_id, fe.client_id AS cid, p.code AS ref, fe.place_label, COALESCE(pl.code, epl.code) AS pillar, fe.activities, fe.entry_type AS type,
      to_char(fe.entry_date,'YYYY-MM-DD') AS date, fe.latitude::float AS lat, fe.longitude::float AS lng, fe.note, fe.review_status AS status,
      c.given_by, c.is_child, c.guardian_name, fe.location_approx, fe.version,
      (SELECT json_agg(json_build_object('name',cp.person_name,'agreed',cp.agreed,'child',cp.is_child,'guardian',cp.guardian_name)) FROM consent_person cp WHERE cp.consent_id=c.consent_id) AS people,
      (SELECT count(*)::int FROM photo ph WHERE ph.entry_id=fe.entry_id) AS photo_count,
      COALESCE((SELECT json_object_agg(m.code, em.value::float) FROM entry_metric em JOIN metric m USING (metric_id) WHERE em.entry_id=fe.entry_id), '{}') AS m
    FROM field_entry fe LEFT JOIN place p ON p.place_id=fe.place_id LEFT JOIN pillar pl ON pl.pillar_id=p.pillar_id LEFT JOIN pillar epl ON epl.pillar_id=fe.pillar_id
    LEFT JOIN consent c ON c.entry_id=fe.entry_id
    WHERE fe.recorded_by=$1 AND fe.entry_type<>'baseline' ORDER BY COALESCE(fe.updated_at, fe.created_at) DESC LIMIT 30`, [req.session.staff.id]);
  res.json(rows.map(r => ({ cid: r.cid, ref: r.ref, placeLabel: r.place_label, pillar: r.pillar, activities: r.activities || [], type: r.type, date: r.date,
    lat: r.lat, lng: r.lng, note: r.note || '', status: r.status, story: r.type === 'story', consentBy: r.given_by || '', child: !!r.is_child, guardian: r.guardian_name || '', people: r.people || [], approx: r.location_approx,
    photoCount: r.photo_count, m: r.m, version: r.version })));
}));

// One consent record per report, plus one row per person shown (name, agreed, child + guardian).
// Older app versions sent a single consentBy name; that becomes one person.
function consentPeople(e) {
  const list = Array.isArray(e.people) && e.people.length ? e.people
    : clean(e.consentBy) ? [{ name: e.consentBy, agreed: true, child: !!e.child, guardian: e.guardian }] : [];
  return list.slice(0, 30).map(p => ({ name: clean(p.name, 200), agreed: p.agreed === true, child: !!p.child, guardian: clean(p.guardian, 200) }));
}
async function saveConsent(t, entryId, e) {
  const people = e._people || [], kids = people.filter(p => p.child);
  if (!people.length && e._noPeople) {
    await t(`INSERT INTO consent (entry_id, given_by, given_on, is_child, guardian_name) VALUES ($1,'No people shown (checked by the field officer)',$2,FALSE,NULL)
      ON CONFLICT (entry_id) DO UPDATE SET given_by=EXCLUDED.given_by, is_child=FALSE, guardian_name=NULL, withdrawn_at=NULL`, [entryId, e.date]);
    return;
  }
  const [c] = await t(`INSERT INTO consent (entry_id, given_by, given_on, is_child, guardian_name) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (entry_id) DO UPDATE SET given_by=EXCLUDED.given_by, is_child=EXCLUDED.is_child, guardian_name=EXCLUDED.guardian_name, withdrawn_at=NULL
      RETURNING consent_id`,
    [entryId, people.map(p => p.name).join(', ').slice(0, 1000), e.date, kids.length > 0, kids.length ? kids.map(p => p.guardian).join(', ').slice(0, 1000) : null]);
  await t('DELETE FROM consent_person WHERE consent_id=$1', [c.consent_id]);
  for (const p of people) await t('INSERT INTO consent_person (consent_id, person_name, agreed, is_child, guardian_name) VALUES ($1,$2,$3,$4,$5)',
    [c.consent_id, p.name, p.agreed, p.child, p.child ? p.guardian : null]);
}
const today = () => new Date(Date.now() + 11 * 3600e3).toISOString().slice(0, 10); // Solomon Islands time (UTC+11)

// Background photo upload for a report that already synced (lets photos resume after a dropout).
// The phone sends each photo on its own after the report itself, so a dropped connection only
// repeats one photo, and sending the same photo twice stores it once.
router.post('/entries/:cid/photos', requireStaff, wrap(async (req, res) => {
  if (!UUID.test(req.params.cid)) return res.status(400).json({ error: 'Bad report ID' });
  const [fe] = await q('SELECT entry_id, recorded_by FROM field_entry WHERE client_id=$1', [req.params.cid]);
  if (!fe) return res.status(404).json({ error: 'Report not found' });
  const me = req.session.staff;
  if (fe.recorded_by !== me.id && !['editor', 'admin'].includes(me.role)) return res.status(403).json({ error: 'Not your report' });
  const [{ n }] = await q('SELECT count(*)::int AS n FROM photo WHERE entry_id=$1', [fe.entry_id]);
  const photoId = clean(req.body.photoId, 80) || 'p0';
  const [have] = await q('SELECT 1 FROM photo WHERE entry_id=$1 AND client_photo_id=$2', [fe.entry_id, photoId]);
  if (have) return res.json({ ok: true, duplicate: true });
  if (n >= MAX_PHOTOS) return res.status(400).json({ error: `A report can have up to ${MAX_PHOTOS} photos.` });
  const ok = await savePhoto(fe.entry_id, req.body.data, photoId);
  if (!ok) return res.status(400).json({ error: 'That photo could not be read. Take it again.' });
  res.json({ ok: true });
}));

const num = v => ((typeof v === 'number' || (typeof v === 'string' && v.trim())) && Number.isFinite(+v) ? +v : null);
async function savePhoto(entryId, dataUrl, clientPhotoId, query = q) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) return false;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 4 || buf.length > 1.5e6) return false; // the phone shrinks photos first; anything this big is a mistake
  // Check the first bytes really are a JPEG, PNG or WebP image.
  const isImg = (buf[0] === 0xff && buf[1] === 0xd8) || buf.subarray(0, 4).toString('latin1') === '\x89PNG' || buf.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!isImg) return false;
  await query(`INSERT INTO photo (entry_id, client_photo_id, mime_type, data) VALUES ($1,$2,$3,$4)
    ON CONFLICT (entry_id, client_photo_id) DO NOTHING`, [entryId, clientPhotoId, m[1], buf]);
  return true;
}

module.exports = router;
module.exports.applyEdit = applyEdit;
