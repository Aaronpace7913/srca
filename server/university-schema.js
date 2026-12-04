// Idempotent schema extension for the university application, review, milestone, and funding workflow.
const { q, tx } = require('./db');

// Each statement can run repeatedly, allowing older databases to advance without being rebuilt.
const steps = [
  `ALTER TABLE university_problem ADD COLUMN IF NOT EXISTS managed_by_staff BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE university_problem ADD COLUMN IF NOT EXISTS deadline DATE`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS assigned_reviewer_id INTEGER REFERENCES staff_user(staff_id)`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS decision_note TEXT`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS decided_by INTEGER REFERENCES staff_user(staff_id)`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS due_date DATE`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS deliverable TEXT`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS report_code TEXT UNIQUE`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS report_text TEXT`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS report_review_note TEXT`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS report_approved_at TIMESTAMPTZ`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS report_reviewed_by INTEGER REFERENCES staff_user(staff_id)`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS release_reference TEXT`,
  `ALTER TABLE milestone ADD COLUMN IF NOT EXISTS released_by INTEGER REFERENCES staff_user(staff_id)`,
  `CREATE TABLE IF NOT EXISTS milestone_report_revision (
    revision_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    milestone_id INTEGER NOT NULL REFERENCES milestone(milestone_id) ON DELETE CASCADE,
    report_text TEXT NOT NULL, received_at TIMESTAMPTZ NOT NULL,
    review_note TEXT NOT NULL, reviewed_by INTEGER NOT NULL REFERENCES staff_user(staff_id),
    reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
];

async function migrateUniversity() {
  // Serialize this migration across app instances and fail quickly if another schema change holds a lock.
  await tx(async t => {
    await t("SET LOCAL lock_timeout = '5s'");
    await t('SELECT pg_advisory_xact_lock(915210, 1)');
    for (const sql of steps) await t(sql);
  });
}

async function verifyUniversitySchema() {
  // Local startup calls this read-only check so it never mutates a shared production database by surprise.
  const [row] = await q("SELECT to_regclass('public.milestone_report_revision') IS NOT NULL AS ready");
  if (!row.ready) {
    const error = new Error('The configured database needs the Universities schema update. Run npm run db:migrate:university with an authorized database owner, then restart.');
    error.code = 'UNIVERSITY_SCHEMA_PENDING';
    throw error;
  }
}

module.exports = { migrateUniversity, verifyUniversitySchema };
