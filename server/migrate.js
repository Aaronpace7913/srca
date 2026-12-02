// Small, safe database updates that run every time the server starts.
// Each statement is idempotent (IF NOT EXISTS / DROP IF EXISTS), so running it twice changes nothing.
// This is how the live database picks up new columns without anyone opening a database console.
const { q } = require('./db');

const STEPS = [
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
];

module.exports = async function migrate() {
  for (const sql of STEPS) await q(sql);
};
