// Small, safe database updates that run every time the server starts.
// Each statement is idempotent (IF NOT EXISTS / DROP IF EXISTS), so running it twice changes nothing.
// This is how the live database picks up new columns without anyone opening a database console.
const { q } = require('./db');

const STEPS = [
  `CREATE TABLE IF NOT EXISTS program_monthly_budget (
    month DATE NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
    pillar_id SMALLINT NOT NULL REFERENCES pillar(pillar_id),
    planned NUMERIC(14,2) CHECK (planned >= 0),
    actual NUMERIC(14,2) CHECK (actual >= 0),
    PRIMARY KEY (month, pillar_id)
  )`,
  // Existing NULL values retain legacy publication. New reports and photos start private.
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS post_to_stories BOOLEAN`,
  `ALTER TABLE field_entry ALTER COLUMN post_to_stories SET DEFAULT FALSE`,
  `ALTER TABLE photo ADD COLUMN IF NOT EXISTS map_approved BOOLEAN`,
  `ALTER TABLE photo ALTER COLUMN map_approved SET DEFAULT FALSE`,
  `DO $$
    BEGIN
      LOCK TABLE field_entry IN ACCESS EXCLUSIVE MODE;
      IF NOT EXISTS (SELECT 1 FROM pg_attribute
        WHERE attrelid='field_entry'::regclass AND attname='story_photo_id' AND NOT attisdropped) THEN
        ALTER TABLE field_entry ADD COLUMN story_photo_id INTEGER REFERENCES photo(photo_id) ON DELETE SET NULL;
        UPDATE field_entry fe SET story_photo_id=(
          SELECT MIN(ph.photo_id) FROM photo ph WHERE ph.entry_id=fe.entry_id AND COALESCE(ph.map_approved, TRUE)
        ) WHERE fe.entry_type='story' AND fe.review_status='approved' AND COALESCE(fe.post_to_stories, TRUE);
      END IF;
    END $$`,
  // 2026-12: flexible field reports - a report can be at a place we don't list yet,
  // and can record several activities at once (visit + helped people + a story ...).
  `ALTER TABLE field_entry ALTER COLUMN place_id DROP NOT NULL`,
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS place_label TEXT`,
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS pillar_id SMALLINT REFERENCES pillar(pillar_id)`,
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS activities TEXT[] NOT NULL DEFAULT '{}'`,
  `ALTER TABLE field_entry DROP CONSTRAINT IF EXISTS field_entry_entry_type_check`,
  `ALTER TABLE field_entry ADD CONSTRAINT field_entry_entry_type_check CHECK (entry_type IN ('baseline','visit','served','built','business','story','report'))`,
  `ALTER TABLE field_entry DROP CONSTRAINT IF EXISTS field_entry_place_check`,
  `ALTER TABLE field_entry ADD CONSTRAINT field_entry_place_check CHECK (place_id IS NOT NULL OR place_label IS NOT NULL)`,
  // 2026-12: field staff can edit a report after it syncs.
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`,
  // 2026-12: SR&C field-entry requirements - consent for each person shown, and whether the
  // location is the phone's GPS or the project's location (when GPS wasn't available).
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS location_approx BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE TABLE IF NOT EXISTS consent_person (
    consent_person_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    consent_id    INTEGER NOT NULL REFERENCES consent(consent_id) ON DELETE CASCADE,
    person_name   TEXT NOT NULL,
    agreed        BOOLEAN NOT NULL,
    is_child      BOOLEAN NOT NULL DEFAULT FALSE,
    guardian_name TEXT,
    CHECK (NOT is_child OR guardian_name IS NOT NULL))`,
  // 2026-12: sign-in that works for field staff with weak signal and no smartphone app of their own.
  // A 'field' role (can only send field reports), one-time backup codes, and trusted phones.
  `ALTER TABLE staff_user DROP CONSTRAINT IF EXISTS staff_user_role_check`,
  `ALTER TABLE staff_user ADD CONSTRAINT staff_user_role_check CHECK (role IN ('admin','editor','viewer','field'))`,
  `CREATE TABLE IF NOT EXISTS staff_backup_code (
    code_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    staff_id  INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at   TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS trusted_device (
    device_id  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    staff_id   INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    label      TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  // 2026-12: sign in with a code sent by email, and staff can make their own account with a work email.
  `ALTER TABLE staff_user ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ`,
  `ALTER TABLE staff_user ADD COLUMN IF NOT EXISTS self_signup BOOLEAN NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS login_challenge (
    challenge_id TEXT PRIMARY KEY,
    staff_id   INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    approved_at TIMESTAMPTZ,
    used_at    TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  // 2026-12: donor chat by email, and tickets (who is handling which inquiry).
  `ALTER TABLE inquiry_message ADD COLUMN IF NOT EXISTS emailed_at TIMESTAMPTZ`,
  `ALTER TABLE inquiry_message ADD COLUMN IF NOT EXISTS email_error TEXT`,
  `ALTER TABLE inquiry ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`,
  // 2026-12: the 'needs' pillar is now called Basic Human Needs.
  `UPDATE pillar SET name = 'Basic Human Needs' WHERE code = 'needs' AND name = 'Clean water & shelter'`,
  // 2026-12: public map copy focuses on Solomon Islanders rather than membership labels.
  `UPDATE place SET blurb='WASH stations installed at island homes, each with a water tank, toilet, shower and sink. Together, they provide safe water and sanitation for more than 450 people.'
    WHERE code='wash' AND blurb='WASH stations built at members’ homes: a water tank, toilet, shower and sink. Serving 450+ people with safe water and sanitation.'`,
  `UPDATE place SET blurb='A locally led SR&C team, including experienced community and faith leaders, delivers projects across the islands. Employing Solomon Islanders keeps skills, income and opportunity within local communities.'
    WHERE code='team' AND blurb='Local employees, all members of the Church, including many local priesthood leaders. Local SR&C crews do the building, so this work also creates jobs.'`,
  // 2026-12: university challenges with full briefs, a 1-2 page document from each team, and a review rubric.
  `ALTER TABLE university_problem ADD COLUMN IF NOT EXISTS slug TEXT`,
  `ALTER TABLE university_problem ADD COLUMN IF NOT EXISTS details JSONB`,
  `ALTER TABLE university_problem ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE UNIQUE INDEX IF NOT EXISTS university_problem_slug_key ON university_problem (slug)`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS university TEXT`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS doc_name TEXT`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS doc_mime TEXT`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS doc_size INTEGER`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS doc_pages INTEGER`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS doc_data BYTEA`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS review_note TEXT`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS reviewed_by INTEGER REFERENCES staff_user(staff_id)`,
  `ALTER TABLE university_application ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`,
  `ALTER TABLE rubric_score DROP CONSTRAINT IF EXISTS rubric_score_criterion_check`,
  `ALTER TABLE rubric_score ADD CONSTRAINT rubric_score_criterion_check CHECK (criterion IN ('Impact','Feasibility','Team fit','Local fit','Real impact','Sustainability & jobs'))`,
  // 2026-12: an automatic "we got your message" reply is saved in each conversation.
  `ALTER TABLE inquiry_message ADD COLUMN IF NOT EXISTS is_auto BOOLEAN NOT NULL DEFAULT FALSE`,
  // 2026-12: donor updates (newsletters) sent from Staff admin, with a one-click unsubscribe link.
  `ALTER TABLE contact ADD COLUMN IF NOT EXISTS unsubscribed_at TIMESTAMPTZ`,
  `ALTER TABLE contact ADD COLUMN IF NOT EXISTS unsub_token TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS contact_unsub_token_key ON contact (unsub_token)`,
  `CREATE TABLE IF NOT EXISTS newsletter (
    newsletter_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subject     TEXT NOT NULL,
    body        TEXT NOT NULL,
    sent_by     INTEGER REFERENCES staff_user(staff_id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    recipients  INTEGER NOT NULL DEFAULT 0,
    sent        INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT)`,
  // 2026-12: edit conflicts. Each report has a version number; an edit made from an older version is
  // kept as a second version for staff to choose, instead of silently replacing the newer one.
  `ALTER TABLE field_entry ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS field_entry_conflict (
    conflict_id  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entry_id     INTEGER NOT NULL REFERENCES field_entry(entry_id) ON DELETE CASCADE,
    data         JSONB NOT NULL,
    staff_id     INTEGER REFERENCES staff_user(staff_id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at  TIMESTAMPTZ,
    resolved_by  INTEGER REFERENCES staff_user(staff_id))`,
  // 2026-12: which field reports each staff member has opened, so new ones stand out in Staff admin.
  // Reports sent before this started count as seen (the date is kept in app_setting).
  `CREATE TABLE IF NOT EXISTS field_entry_seen (
    entry_id  INTEGER NOT NULL REFERENCES field_entry(entry_id) ON DELETE CASCADE,
    staff_id  INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
    seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (entry_id, staff_id))`,
  `INSERT INTO app_setting (setting_key, setting_value) VALUES ('field-report-seen-since', now()::text) ON CONFLICT (setting_key) DO NOTHING`,
];

// Keep the project board's challenges in step with server/challenges.js (matched by slug, or by
// the old title for the four original problems). Challenges no longer in the file are closed, not deleted,
// because applications point at them.
async function syncChallenges() {
  const list = require('./challenges');
  for (const c of list) {
    const args = [c.slug, c.title, c.why, c.pillar, JSON.stringify(c.details), !!c.featured];
    const [hit] = await q(`UPDATE university_problem SET slug=$1, title=$2, why=$3, pillar_id=(SELECT pillar_id FROM pillar WHERE code=$4), details=$5::jsonb, featured=$6, is_open=TRUE
      WHERE NOT managed_by_staff AND (slug=$1 OR (slug IS NULL AND title=$7)) RETURNING problem_id`, [...args, c.oldTitle || c.title]);
    if (!hit) await q(`INSERT INTO university_problem (slug, title, why, pillar_id, details, featured) VALUES ($1,$2,$3,(SELECT pillar_id FROM pillar WHERE code=$4),$5::jsonb,$6) ON CONFLICT (slug) DO NOTHING`, args);
  }
  await q(`UPDATE university_problem SET is_open=FALSE WHERE NOT managed_by_staff AND (slug IS NULL OR NOT (slug = ANY($1)))`, [list.map(c => c.slug)]);
}

module.exports = async function migrate() {
  for (const sql of STEPS) await q(sql);
  await require('./university-schema').migrateUniversity();
  await syncChallenges();
};
