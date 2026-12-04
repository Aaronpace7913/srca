// Staff API for university opportunities, proposal review, awards, milestones, and fund releases.
const router = require('express').Router();
const { randomBytes } = require('node:crypto');
const { q, tx } = require('../db');
const { requireRole, clean, wrap } = require('../lib');
const { RUBRIC } = require('../challenges');

const error = (status, message) => Object.assign(new Error(message), { status, expose: true });
const staff = req => req.session.staff;
const admin = req => staff(req).role === 'admin';
// Parse and bound route IDs so malformed or oversized values never reach a query.
function id(value, prefix = '') {
  const match = new RegExp('^' + prefix + '([1-9][0-9]*)$').exec(String(value));
  if (!match || Number(match[1]) > 2147483647) throw error(404, 'Record not found.');
  return Number(match[1]);
}
// Accept real ISO calendar dates only; PostgreSQL should never normalize an invalid date silently.
function date(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}
// Convert currency input to whole cents to avoid floating-point comparisons in award accounting.
function cents(value) {
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(String(value))) return NaN;
  return Math.round(Number(value) * 100);
}
const log = (t, req, action) => t('INSERT INTO audit_log (staff_id, action) VALUES ($1,$2)', [staff(req).id, action]);

// Opportunity management: admins can list and create project-board problems and funding envelopes.
router.get('/opportunities', requireRole('admin'), wrap(async (req, res) => {
  res.json(await q(`SELECT 'u'||problem_id AS id, title, why, pl.code AS pillar, up.is_open AS open,
    up.deadline::text AS deadline, COALESCE(details,'{}'::jsonb) AS details
    FROM university_problem up JOIN pillar pl USING (pillar_id) ORDER BY problem_id DESC`));
}));
router.post('/opportunities', requireRole('admin'), wrap(async (req, res) => {
  const b = req.body || {};
  const problem = b.id ? id(b.id, 'u') : null;
  const title = clean(b.title, 200), why = clean(b.why, 2000);
  const details = Object.fromEntries(['eligibility', 'work', 'funding', 'requiredMilestones'].map(k => [k, clean(b[k], 2000)]));
  if (!title || !why || !date(b.deadline) || Object.values(details).some(v => !v) || typeof b.open !== 'boolean') {
    throw error(400, 'Add a title, problem, eligibility, deliverables, funding, milestones and a valid deadline.');
  }
  await tx(async t => {
    const [pillar] = await t('SELECT pillar_id FROM pillar WHERE code=$1', [b.pillar]);
    if (!pillar) throw error(400, 'Select a pillar.');
    const args = [title, why, pillar.pillar_id, JSON.stringify(details), b.deadline, b.open];
    const [row] = problem
      ? await t(`UPDATE university_problem SET title=$1, why=$2, pillar_id=$3,
          details=COALESCE(details,'{}'::jsonb) || $4::jsonb, deadline=$5, is_open=$6, managed_by_staff=TRUE
          WHERE problem_id=$7 RETURNING problem_id`, [...args, problem])
      : await t(`INSERT INTO university_problem (title, why, pillar_id, details, deadline, is_open, managed_by_staff)
          VALUES ($1,$2,$3,$4,$5,$6,TRUE) RETURNING problem_id`, args);
    if (!row) throw error(404, 'Opportunity not found.');
    await log(t, req, `Saved university opportunity u${row.problem_id}`);
  });
  res.json({ ok: true });
}));

router.use('/applications', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
// Proposal queue: reviewers see assigned work, while admins see the complete application list.
router.get('/applications', wrap(async (req, res) => res.json(await applicationList(req))));
// Admins see every application; a reviewer sees only the ones assigned to them that are still open.
async function applicationList(req) {
  // Assemble proposal, reviewer, score, milestone, and release details into the admin-screen shape.
  return q(`SELECT 'A-'||a.application_id AS id, 'u'||a.problem_id AS problem, p.title,
    a.team_name AS team, a.university, a.contact_email AS contact, a.pitch, a.status,
    a.created_at::date::text AS date, a.doc_name AS "docName", a.doc_size AS "docSize",
    a.doc_pages AS "docPages", (a.doc_data IS NOT NULL) AS "hasDoc",
    a.assigned_reviewer_id AS "assignedReviewer", a.review_note AS note, su.full_name AS reviewer,
    a.reviewed_at AS "reviewedAt", a.decision_note AS "decisionNote", a.funding_total::float AS funding,
    (SELECT SUM(score)::int FROM rubric_score r WHERE r.application_id=a.application_id) AS score,
    COALESCE((SELECT json_object_agg(criterion,score) FROM rubric_score r WHERE r.application_id=a.application_id),'{}') AS scores,
    CASE WHEN $1 AND a.status='Approved' THEN COALESCE((
      SELECT json_agg(json_build_object('seq',m.seq,'name',m.name,'amt',m.amount::float,'due',m.due_date,
        'deliverable',m.deliverable,'code',m.report_code,'report',m.report_text,'receivedAt',m.report_received_at,
        'approvedAt',m.report_approved_at,'reviewNote',m.report_review_note,
        'releasedAt',m.funds_released_at,'reference',m.release_reference,
        'revisions', COALESCE((SELECT json_agg(json_build_object('report',r.report_text,'note',r.review_note,
          'receivedAt',r.received_at) ORDER BY r.revision_id) FROM milestone_report_revision r WHERE r.milestone_id=m.milestone_id),'[]')) ORDER BY m.seq)
      FROM milestone m WHERE m.application_id=a.application_id),'[]') END AS milestones
    FROM university_application a JOIN university_problem p USING (problem_id)
    LEFT JOIN staff_user su ON su.staff_id=a.reviewed_by
    WHERE $1 OR (a.assigned_reviewer_id=$2 AND a.status='Submitted') ORDER BY a.created_at DESC`, [admin(req), staff(req).id]);
}

async function application(t, req, lock = false) {
  // Fetch one visible proposal and optionally lock it before a decision or assignment update.
  const [row] = await t(`SELECT * FROM university_application WHERE application_id=$1
    AND ($2 OR (assigned_reviewer_id=$3 AND status='Submitted'))${lock ? ' FOR UPDATE' : ''}`,
  [id(req.params.id, 'A-'), admin(req), staff(req).id]);
  if (!row) throw error(404, 'Application not found.');
  return row;
}
// Proposal lifecycle actions: remove, download, assign, score, and make the final award decision.
router.delete('/applications/:id', requireRole('admin'), wrap(async (req, res) => {
  await tx(async t => {
    const a = await application(t, req, true);
    if (a.status !== 'Approved' && a.status !== 'Declined') {
      throw error(409, 'Only awarded or declined proposals can be deleted.');
    }
    // Foreign keys remove the saved rubric, milestones, and report revisions with the proposal.
    await t('DELETE FROM university_application WHERE application_id=$1', [a.application_id]);
    await log(t, req, `Deleted ${a.status.toLowerCase()} proposal A-${a.application_id}`);
  });
  res.json({ ok: true });
}));
router.get('/applications/:id/document', wrap(async (req, res) => {
  const a = await application(q, req);
  if (!a.doc_data) throw error(404, 'No document.');
  await log(q, req, `Downloaded application A-${a.application_id}`);
  res.set('X-Content-Type-Options', 'nosniff').type(a.doc_mime).attachment(a.doc_name).send(a.doc_data);
}));
router.post('/applications/:id/assign', requireRole('admin'), wrap(async (req, res) => {
  await tx(async t => {
    const a = await application(t, req, true);
    if (a.status !== 'Submitted' || a.reviewed_at) throw error(409, 'The review is already complete.');
    const reviewer = req.body?.reviewer ? id(req.body.reviewer) : null;
    if (reviewer && !(await t("SELECT 1 FROM staff_user WHERE staff_id=$1 AND is_active AND role <> 'field'", [reviewer])).length) {
      throw error(400, 'Choose an active staff reviewer.');
    }
    await t('UPDATE university_application SET assigned_reviewer_id=$2 WHERE application_id=$1', [a.application_id, reviewer]);
    await log(t, req, `Updated reviewer assignment for A-${a.application_id}`);
  });
  res.json({ ok: true });
}));
router.post('/applications/:id/score', wrap(async (req, res) => {
  const b = req.body || {}, criteria = RUBRIC.map(r => r[0]);
  const scores = criteria.map(k => /^[1-5]$/.test(String(b[k])) ? Number(b[k]) : 0);
  if (scores.includes(0)) throw error(400, 'Score each criterion with a whole number from 1 to 5.');
  await tx(async t => {
    const a = await application(t, req, true);
    if (a.status !== 'Submitted') throw error(409, 'The proposal decision has already been recorded.');
    const reviewedAt = a.reviewed_at?.toISOString() || null;
    if ((b.reviewedAt || null) !== reviewedAt) {
      throw error(409, 'This review has changed. Reload the proposal before saving.');
    }
    if (reviewedAt) {
      await t('DELETE FROM rubric_score WHERE application_id=$1', [a.application_id]);
    }
    for (const [i, criterion] of criteria.entries()) {
      await t('INSERT INTO rubric_score (application_id, criterion, score, reviewer_id) VALUES ($1,$2,$3,$4)',
        [a.application_id, criterion, scores[i], staff(req).id]);
    }
    await t('UPDATE university_application SET review_note=$2, reviewed_by=$3, reviewed_at=now() WHERE application_id=$1',
      [a.application_id, clean(b.note, 2000) || null, staff(req).id]);
    await log(t, req, `${reviewedAt ? 'Edited review for' : 'Scored'} application A-${a.application_id}`);
  });
  res.json({ total: scores.reduce((sum, n) => sum + n, 0) });
}));

router.post('/applications/:id/decision', requireRole('admin'), wrap(async (req, res) => {
  const b = req.body || {}, note = clean(b.note, 2000), approved = b.decision === 'Approved';
  if ((!approved && b.decision !== 'Declined') || !note) throw error(400, 'Select a decision and record the reason.');
  const amount = cents(b.amount);
  const milestones = Array.isArray(b.milestones) ? b.milestones.map(m => ({
    name: clean(m?.name, 150), due: m?.due, deliverable: clean(m?.deliverable, 2000), amount: cents(m?.amount),
  })) : [];
  if (approved && (!(amount > 0) || milestones.length < 1 || milestones.length > 3 ||
    milestones.some((m, i) => !m.name || !m.deliverable || !date(m.due) || !(m.amount > 0) || (i && m.due < milestones[i - 1].due)) ||
    milestones.reduce((sum, m) => sum + m.amount, 0) !== amount)) {
    throw error(400, 'Add one to three milestones in date order, with deliverables and amounts that add up to the award.');
  }
  await tx(async t => {
    const a = await application(t, req, true);
    if (a.status !== 'Submitted' || !a.reviewed_at) throw error(409, 'Decisions require a completed review and a pending application.');
    await t(`UPDATE university_application SET status=$2, funding_total=$3, decision_note=$4, decided_by=$5, decided_at=now()
      WHERE application_id=$1`, [a.application_id, b.decision, approved ? (amount / 100).toFixed(2) : null, note, staff(req).id]);
    if (approved) {
      for (const [i, m] of milestones.entries()) {
        await t(`INSERT INTO milestone (application_id,seq,name,amount,due_date,deliverable,report_code)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [a.application_id, i + 1, m.name, (m.amount / 100).toFixed(2), m.due, m.deliverable, randomBytes(32).toString('hex')]);
      }
    }
    await log(t, req, `${b.decision} application A-${a.application_id}`);
  });
  res.json({ ok: true });
}));

// Milestone actions approve reports, request revisions, and record accountable fund releases.
router.post('/applications/:id/milestones/:seq/:action', requireRole('admin'), wrap(async (req, res) => {
  const seq = id(req.params.seq), action = req.params.action, b = req.body || {};
  if (seq > 32767) throw error(404, 'Milestone not found.');
  await tx(async t => {
    const a = await application(t, req, true);
    const keys = [a.application_id, seq];
    const [m] = await t('SELECT * FROM milestone WHERE application_id=$1 AND seq=$2 FOR UPDATE', keys);
    if (a.status !== 'Approved' || !m) throw error(404, 'Milestone not found.');
    if (m.funds_released_at) throw error(409, 'This release has already been recorded.');
    if (action === 'link') {
      if (m.report_text) throw error(409, 'A report has already been submitted.');
      await t('UPDATE milestone SET report_code=$3 WHERE application_id=$1 AND seq=$2', [...keys, randomBytes(32).toString('hex')]);
    } else if (action === 'approve' || action === 'revise') {
      const note = clean(b.note, 2000);
      if (!m.report_text || m.report_approved_at) throw error(409, 'This milestone needs an unapproved report.');
      if (!note) throw error(400, 'Add a report review note.');
      if (action === 'revise') {
        await t(`INSERT INTO milestone_report_revision (milestone_id,report_text,received_at,review_note,reviewed_by)
          VALUES ($1,$2,$3,$4,$5)`, [m.milestone_id, m.report_text, m.report_received_at, note, staff(req).id]);
      }
      await t(`UPDATE milestone SET report_review_note=$3, report_reviewed_by=$4,
        report_approved_at=CASE WHEN $5::boolean THEN now() END,
        report_code=CASE WHEN $5::boolean THEN NULL ELSE report_code END,
        report_text=CASE WHEN $5::boolean THEN report_text ELSE NULL END,
        report_received_at=CASE WHEN $5::boolean THEN report_received_at ELSE NULL END
        WHERE application_id=$1 AND seq=$2`, [...keys, note, staff(req).id, action === 'approve']);
    } else if (action === 'release') {
      const reference = clean(b.reference, 200);
      if (!m.report_approved_at) throw error(409, 'Approve the progress report before logging a release.');
      if (!reference) throw error(400, 'Enter the payment reference.');
      await t(`UPDATE milestone SET funds_released_at=now(), release_reference=$3, released_by=$4
        WHERE application_id=$1 AND seq=$2`, [...keys, reference, staff(req).id]);
    } else {
      throw error(404, 'Action not found.');
    }
    await log(t, req, `Milestone ${seq} for A-${a.application_id}: ${action}`);
  });
  res.json({ ok: true });
}));

module.exports = router;
module.exports.applicationList = applicationList;
