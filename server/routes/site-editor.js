// Website editor API.
//
// We keep edits in a draft instead of changing the live website right away. A viewer can make a
// draft and send it for review, while an editor or admin can publish it. Each saved change includes
// the value the author originally saw (the "base" value). That lets us detect when two people edit
// the same content and stop one person from silently overwriting the other person's work.
const router = require('express').Router();
const { tx, q } = require('../db');
const { requireRole, wrap } = require('../lib');
const { equal, published, valid, inspect, reserveRecord, invalidProblemField } = require('../site-content');
const { COVER, JUDGED } = require('../challenges');
const { eligiblePhotos, photoId, websiteSlugs, websitePhotoLibrary, importWebsitePhotos } = require('../site-photos');

router.use(requireRole('viewer'), (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const empty = { revision: 0, submitted: false, changes: {} };
// Keep drafts private in the existing application store. Local startup does not run DDL.
const draftPrefix = 'site-editor-draft:';
const canPublish = req => ['editor', 'admin'].includes(req.session.staff.role);
// Convert "mine" in the URL to the signed-in person's numeric ID. A numeric ID is only allowed
// when we are reviewing another person's submitted draft.
function owner(req, res, next) {
  const own = req.session.staff.id;
  req.owner = !req.params.owner || req.params.owner === 'mine' ? own : Number(req.params.owner);
  if (!Number.isSafeInteger(req.owner) || req.owner < 1 || (req.owner !== own && !canPublish(req))) {
    return res.status(403).json({ error: 'You cannot open this draft.' });
  }
  next();
}
const getDraft = async (query, id, lock = false) => {
  const [row] = await query(`SELECT setting_value FROM app_setting WHERE setting_key=$1${lock ? ' FOR UPDATE' : ''}`, [draftPrefix + id]);
  return row ? JSON.parse(row.setting_value) : empty;
};
const readable = (req, draft) => req.owner === req.session.staff.id || draft.submitted;
const reviewRows = checked => checked.map(({ key, change, current, missing, conflict, unavailablePhoto }) =>
  ({ key, ...change, current, missing, conflict, unavailablePhoto }));
const send = (res, result) => res.status(result.status || 200).json(result.body || result);
const problem = (status, error, extra = {}) => ({ status, body: { error, ...extra } });
const stale = () => problem(409, 'This draft changed in another session. Reload the editor to get the latest saved draft.');
function overlapsRecord(changes, key) {
  const [kind, id, field] = key.split('/');
  return kind === 'record' ? Object.keys(changes).some(other => other.startsWith(id + '/' + field + '/')) :
    Object.hasOwn(changes, 'record/' + kind + '/' + id);
}
const saveDraft = (query, id, draft) => query(`
  INSERT INTO app_setting (setting_key,setting_value) VALUES ($1,$2)
  ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`,
  [draftPrefix + id, JSON.stringify({ ...draft, updatedAt: new Date().toISOString() })]);
// One short transaction holds the publication row while checking and writing a release.
const lockPublication = async query => {
  await query(`INSERT INTO page_content (content_key,live_body) VALUES ('visual-site','{"values":{}}') ON CONFLICT DO NOTHING`);
  return published(query, true);
};

router.get('/photos', wrap(async (req,res) => {
  const before = Number(req.query.before);
  const rows = await q(`SELECT ph.photo_id AS id, to_char(fe.entry_date,'YYYY-MM-DD') AS date,
    COALESCE((SELECT p.name FROM place p WHERE p.place_id=fe.place_id), fe.place_label, 'Field report') AS label
    ${eligiblePhotos} AND ($1::integer IS NULL OR ph.photo_id<$1)
    ORDER BY ph.photo_id DESC LIMIT 37`, [photoId(before) ? before : null]);
  const fieldPhotos=rows.slice(0,36);
  const website=photoId(before)?[]:await websitePhotoLibrary(q);
  res.json({photos:[...website,...fieldPhotos],next:rows.length>fieldPhotos.length?fieldPhotos.at(-1).id:null,
    canImportWebsitePhotos:!photoId(before)&&canPublish(req)&&website.length<websiteSlugs().length});
}));

router.post('/photos/import-website', requireRole('editor'), wrap(async (req,res) => {
  res.json({added:await importWebsitePhotos()});
}));

router.get('/', wrap(async (req, res) => res.json(await editorInfo(req))));
async function editorInfo(req) {
  const drafts = await q(`SELECT s.staff_id AS id, s.full_name AS name, d.setting_value::jsonb->>'updatedAt' AS date,
    d.setting_value::jsonb->>'title' AS title
    FROM staff_user s JOIN app_setting d ON d.setting_key=$1||s.staff_id::text
    WHERE ($2 OR s.staff_id=$3)
      AND CASE WHEN starts_with(d.setting_key,$1) THEN d.setting_value::jsonb->>'submitted'='true' ELSE false END
    ORDER BY date DESC`, [draftPrefix, canPublish(req), req.session.staff.id]);
  const history = await q(`SELECT v.version_id AS id, v.published_at AS date, author.full_name AS author,
    publisher.full_name AS publisher, v.body::jsonb->>'title' AS title, v.body::jsonb->'changes' AS changes
    FROM (SELECT * FROM page_version WHERE content_key='visual-site' ORDER BY version_id DESC LIMIT 50) v
    LEFT JOIN staff_user author ON (v.body::jsonb->>'authorId')::integer=author.staff_id
    LEFT JOIN staff_user publisher ON v.published_by=publisher.staff_id
    ORDER BY v.version_id DESC`);
  const [mission] = await q(`SELECT draft_body AS draft FROM page_content WHERE content_key='mission'`);
  const missionHistory = await q(`SELECT v.published_at AS date, s.full_name AS author, v.body AS text
    FROM page_version v LEFT JOIN staff_user s ON s.staff_id=v.published_by
    WHERE v.content_key='mission' ORDER BY v.published_at DESC, v.version_id DESC LIMIT 50`);
  return { drafts, history, mission: { draft: mission?.draft, history: missionHistory }, staffId: req.session.staff.id,
    canPublish: canPublish(req), namedDrafts: true };
}

router.get('/draft/:owner', owner, wrap(async (req, res) => {
  const draft = await getDraft(q, req.owner);
  if (!readable(req, draft)) return send(res, problem(404, 'This draft is no longer available.'));
  res.json(await draftWithLive(draft));
}));
async function draftWithLive(draft) {
  const live = await published();
  return { ...draft, live, review: reviewRows(await inspect(q, draft.changes, live)) };
}

// Apply one edit to the in-memory draft after checking that its key, value, and action are valid.
// The database write happens later in the same transaction, so a half-finished draft cannot be saved.
async function applyDraftEdit(query, live, changes, edit) {
  const { key, value, label, baseline, action } = edit || {};
  const removingProblem = action === 'remove-problem' && typeof key === 'string' &&
    key.startsWith('record/problems/') && value === null;
  if (typeof key !== 'string' || (!removingProblem && !['edit', 'undo', 'rebase'].includes(action)) ||
      !valid(key, action === 'undo' ? changes[key]?.value : value)) {
    return problem(400, 'Enter a valid value for this field.');
  }
  if (action === 'undo') delete changes[key];
  else {
    const [row] = await inspect(query, { [key]: { value, base: null } }, live);
    if (row.unavailablePhoto) return problem(409, 'This photo is no longer available for public use.');
    if (row.missing) return problem(409, 'This item is no longer available to edit.');
    const old = changes[key];
    const kind = key.split('/')[0];
    if (kind === 'record' && row.current === null && !old) return problem(409, 'This record no longer exists.');
    if (overlapsRecord(changes, key)) {
      return problem(409, 'This draft already has changes for that record. Review those changes first.');
    }
    if (action === 'rebase' && (!old || !equal(row.current, edit.expected))) {
      return problem(409, 'The published value changed again. Review the latest value.');
    }
    const base = action === 'rebase' ? row.current : old ? old.base : removingProblem ? row.current : baseline;
    if (!valid(key, base)) {
      return problem(400, 'Reload the editor before editing this field.');
    }
    if (equal(value, base) || (action === 'rebase' && equal(value, row.current))) delete changes[key];
    else changes[key] = {
      base, value,
      label: String(label || old?.label || key).slice(0, 140),
      displayBase: old ? old.displayBase : String(edit.displayBase ?? '').slice(0, 5000),
      ...(action==='edit'&&typeof edit.previous==='string'&&edit.previous.length<=5000 ? { previous: edit.previous } :
        action==='edit'&&old?.previous!==undefined ? { previous: old.previous } : {}),
      ...(key.endsWith('/order') && { choices: old?.choices || (Array.isArray(edit.choices) ?
        edit.choices.slice(0, 400).filter(choice => typeof choice?.id === 'string' && typeof choice?.label === 'string')
          .map(({ id, label }) => ({ id: id.slice(0, 100), label: label.slice(0, 100) })) : []) }),
    };
  }
}

router.put('/draft/:owner', owner, wrap(async (req, res) => send(res, await tx(async query => {
  await query('SELECT pg_advisory_xact_lock(73187, $1)', [req.owner]);
  const draft = await getDraft(query, req.owner, true);
  if (!readable(req, draft)) return problem(404, 'This draft is no longer available.');
  const { revision, edits = [req.body] } = req.body;
  if (revision !== draft.revision) return stale();
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > 5) return problem(400, 'Send up to five draft edits at once.');
  const changes = { ...draft.changes };
  const live = await published(query);
  for (const edit of edits) {
    const error = await applyDraftEdit(query, live, changes, edit);
    if (error) return error;
  }
  const next = { ...draft, revision: revision + 1, submitted: Object.keys(changes).length > 0 && draft.submitted, changes };
  await saveDraft(query, req.owner, next);
  return next;
}))));

// Lists such as board members and documents need a real database ID before the browser can edit
// them. Reserving the ID here also makes two people adding a row at the same time safe.
router.post('/records/:kind', wrap(async (req, res) => send(res, await tx(async query => {
  const staffId = req.session.staff.id;
  const kind = req.params.kind;
  const { revision, value: submitted } = req.body;
  const value = kind === 'problems' && submitted && typeof submitted === 'object'
    ? { ...submitted, details: { cover: COVER, judged: JUDGED, ...submitted.details } }
    : submitted;
  const field = kind === 'problems' ? invalidProblemField(value, { requireBrief: true }) : null;
  if (field || value === null || !valid('record/' + kind + '/1', value)) {
    if (kind === 'problems') return problem(400, 'Check the value in this field.', { field });
    return problem(400, 'Enter valid values for this record.');
  }
  await query('SELECT pg_advisory_xact_lock(73187, $1)', [staffId]);
  const draft = await getDraft(query, staffId, true);
  if (draft.revision !== revision) return stale();
  const id = await reserveRecord(query, kind);
  const key = 'record/' + kind + '/' + id;
  const changes = { ...draft.changes, [key]: { base: null, value, label: value.name || value.title || value.label } };
  const next = { ...draft, revision: revision + 1, changes };
  await saveDraft(query, staffId, next);
  return next;
}))));

router.post('/discard', wrap(async (req, res) => send(res, await tx(async query => {
  const id = req.session.staff.id;
  await query('SELECT pg_advisory_xact_lock(73187, $1)', [id]);
  const draft = await getDraft(query, id, true);
  if (draft.revision !== req.body.revision) return stale();
  const next = { revision: draft.revision + 1, submitted: false, changes: {} };
  await saveDraft(query, id, next);
  return next;
}))));

// Submitting does not publish anything. It only marks the draft ready for an editor to review.
router.post(['/submit', '/submit/:owner'], owner, wrap(async (req, res) => send(res, await tx(async query => {
  const id = req.owner;
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  if ((req.params.owner || req.body.title !== undefined) && (!title || title.length > 120)) {
    return problem(400, 'Enter a title of 1 to 120 characters.');
  }
  await query('SELECT pg_advisory_xact_lock(73187, $1)', [id]);
  const draft = await getDraft(query, id, true);
  if (!readable(req, draft)) return problem(404, 'This draft is no longer available.');
  if (draft.revision !== req.body.revision) return stale();
  if (!Object.keys(draft.changes).length) return problem(400, 'Make a change before saving the draft.');
  const next = { ...draft, revision: draft.revision + 1, submitted: true };
  if (title) next.title = title;
  await saveDraft(query, id, next);
  return next;
}))));

// Publishing locks the live version, checks every base value again, writes the changes, and stores
// a release record. Doing all of that in one transaction means the release is all-or-nothing.
router.post('/publish/:owner', requireRole('editor'), owner, wrap(async (req, res) => send(res, await tx(async query => {
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  if (!title || title.length > 120) return problem(400, 'Enter a title of 1 to 120 characters.');
  const live = await lockPublication(query);
  await query('SELECT pg_advisory_xact_lock(73187, $1)', [req.owner]);
  const draft = await getDraft(query, req.owner, true);
  if (!readable(req, draft)) return problem(404, 'This draft is no longer available.');
  if (draft.revision !== req.body.revision) return stale();
  const checked = await inspect(query, draft.changes, live, true);
  const review = reviewRows(checked);
  if (checked.some(row => row.conflict)) return problem(409, 'Resolve the conflicts before publishing.', { review, live });
  const changes = {};
  for (const { key, change, current, record } of checked) {
    if (equal(current, change.value)) continue;
    changes[key] = { before: current, after: change.value, label: change.label, displayBase: change.displayBase, choices: change.choices };
    if (record) await record.write(change.value);
    else if (change.value === null) delete live.values[key];
    else live.values[key] = change.value;
  }
  let version;
  if (Object.keys(changes).length) {
    await query(`UPDATE page_content SET live_body=$1 WHERE content_key='visual-site'`, [JSON.stringify(live)]);
    [version] = await query(`INSERT INTO page_version (content_key,published_by,body) VALUES ('visual-site',$1,$2)
      RETURNING version_id AS id, published_at AS date`,
      [req.session.staff.id, JSON.stringify({ authorId: req.owner, title, changes })]);
    await query('INSERT INTO audit_log (staff_id,action,detail) VALUES ($1,$2,$3)',
      [req.session.staff.id, 'Published site content', String(Object.keys(changes).length) + ' changes']);
  }
  await saveDraft(query, req.owner, { revision: draft.revision + 1, submitted: false, changes: {} });
  return { count: Object.keys(changes).length, version };
}))));

// Walk back newer releases, so the oldest change to each field supplies its value at the selected version.
// To restore an old release, we work backward through newer releases and rebuild the values that
// existed before them. Those restored values become a new draft, so they still get reviewed.
function restoreValues(newerReleases) {
  const requested = {};
  for (const release of newerReleases) {
    for (const [key, change] of Object.entries(release.changes || {})) {
      const [kind, id, field] = key.split('/');
      if (kind === 'record') {
        for (const other of Object.keys(requested)) {
          if (other.startsWith(id + '/' + field + '/')) delete requested[other];
        }
      } else {
        const record = requested['record/' + kind + '/' + id];
        if (record) {
          if (record.value !== null) record.value = { ...record.value, [field]: change.before };
          continue;
        }
      }
      requested[key] = { value: change.before, label: change.label, displayBase: change.displayBase, choices: change.choices };
    }
  }
  return requested;
}

router.post('/restore/:id', wrap(async (req, res) => send(res, await tx(async query => {
  const id = req.session.staff.id;
  const releaseId = Number(req.params.id);
  if (!Number.isSafeInteger(releaseId) || releaseId < 1) return problem(404, 'Version not found.');
  const live = await published(query, true);
  await query('SELECT pg_advisory_xact_lock(73187, $1)', [id]);
  const draft = await getDraft(query, id, true);
  if (draft.revision !== req.body.revision) return stale();
  const releases = await query(`SELECT version_id AS id, body::jsonb->'changes' AS changes FROM page_version
    WHERE content_key='visual-site' AND version_id >= $1 ORDER BY version_id DESC`, [releaseId]);
  if (Number(releases.at(-1)?.id) !== releaseId) return problem(404, 'Version not found.');
  const changes = { ...draft.changes };
  const requested = restoreValues(releases.slice(0, -1));
  const skipped = [];
  for (const [key, change] of Object.entries(requested)) {
    if (valid(key, change.value)) continue;
    skipped.push(change.label || key);
    delete requested[key];
  }
  const checked = await inspect(query, requested, live);
  let added = 0;
  for (const { key, current, missing, change } of checked) {
    if (!missing && equal(current, change.value)) continue;
    if (missing || Object.hasOwn(changes, key) || overlapsRecord(changes, key)) { skipped.push(change.label || key); continue; }
    changes[key] = { ...change, base: current };
    added++;
  }
  if (!added) return { ...draft, added, skipped };
  const next = { ...draft, revision: draft.revision + 1, changes };
  await saveDraft(query, id, next);
  return { ...next, added, skipped };
}))));

module.exports = router;

// What Edit Mode asks for when it opens (GET / and GET /draft/mine), so the editor page can carry
// it and open without waiting on a slow connection. Same checks as the routes: signed in with MFA
// and at least the viewer role. Only the person's own draft; reviewing someone else's still uses the API.
const RANK = { field: -1, viewer: 0, editor: 1, admin: 2 }; // same order as lib.js requireRole
async function editorFirstLoad(req) {
  const s = req.session && req.session.staff;
  if (!s || !req.session.mfaPassed || !(RANK[s.role] >= RANK.viewer)) return null;
  const [info, draft] = await Promise.all([editorInfo(req), getDraft(q, s.id).then(draftWithLive)]);
  return { info, draft };
}
module.exports.editorFirstLoad = editorFirstLoad;

