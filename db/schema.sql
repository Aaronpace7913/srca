-- Solomon Rise & Care (SR&C) — PostgreSQL schema (3NF)
-- Run: psql "$DATABASE_URL" -f db/schema.sql && psql "$DATABASE_URL" -f db/seed.sql
--
-- Design notes
-- * Every repeating group lives in its own table (entry_metric, inquiry_pillar, inquiry_support),
--   so each non-key column depends on the key, the whole key, and nothing but the key (3NF).
-- * Surrogate keys (serial / identity) everywhere; natural keys kept UNIQUE where they exist
--   (pillar.code, metric.code, place.code, contact.email, field_entry.client_id).
-- * field_entry.client_id is the phone-generated UUID: the UNIQUE constraint is what makes
--   offline sync idempotent (a retried upload can never create a duplicate).
-- * Public results are computed with SQL from approved entries; nothing is typed in by hand.

BEGIN;

DROP TABLE IF EXISTS program_monthly_budget, login_challenge, trusted_device, staff_backup_code, app_setting, audit_log, spending_line, document, board_member, site_contact,
  milestone_report_revision, milestone, rubric_score, university_application, university_problem,
  page_version, page_content, inquiry_note, inquiry_message, inquiry_support, inquiry_pillar,
  inquiry, contact, consent_person, consent, photo, entry_metric, field_entry, metric, place, pillar,
  staff_user, session CASCADE;

-- ---------- people who sign in ----------
CREATE TABLE staff_user (
  staff_id      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  full_name     TEXT NOT NULL,
  password_hash TEXT NOT NULL,                 -- bcrypt
  role          TEXT NOT NULL CHECK (role IN ('admin','editor','viewer','field')), -- field = field app only
  mfa_secret    TEXT,                          -- TOTP secret; NULL until the user sets up MFA
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- what SR&C does ----------
CREATE TABLE pillar (
  pillar_id SMALLINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code      TEXT NOT NULL UNIQUE,              -- education | needs | jobs
  name      TEXT NOT NULL
);

CREATE TABLE place (                           -- a program or an SR&C-owned business
  place_id      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('program','business')),
  pillar_id     SMALLINT NOT NULL REFERENCES pillar(pillar_id),
  hub           TEXT NOT NULL,                 -- where SR&C's materials place the work (honiara | makira)
  latitude      NUMERIC(8,5) NOT NULL,
  longitude     NUMERIC(8,5) NOT NULL,
  blurb         TEXT NOT NULL,
  status_label  TEXT,                          -- e.g. 'Pilot 1' (businesses)
  start_note    TEXT,
  stage         SMALLINT NOT NULL DEFAULT 0 CHECK (stage BETWEEN 0 AND 3), -- Planning, Open, Covers costs, Self-sustaining
  monthly_costs NUMERIC(12,2)
);

CREATE TABLE metric (
  metric_id SMALLINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code      TEXT NOT NULL UNIQUE,              -- children, wash, washPeople, homes, food, employees, loans, served, hours, revenue
  label     TEXT NOT NULL,
  is_public BOOLEAN NOT NULL DEFAULT TRUE      -- hours/revenue stay internal
);

-- ---------- field reports ----------
CREATE TABLE field_entry (
  entry_id      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id     UUID NOT NULL UNIQUE,          -- generated on the phone; makes sync idempotent
  place_id      INTEGER REFERENCES place(place_id),            -- NULL when the report is at a place we don't list yet
  place_label   TEXT,                                          -- typed by field staff for an unlisted place
  pillar_id     SMALLINT REFERENCES pillar(pillar_id),         -- focus area for an unlisted place
  activities    TEXT[] NOT NULL DEFAULT '{}',                  -- everything that happened (visit, helped, story ...)
  entry_type    TEXT NOT NULL CHECK (entry_type IN ('baseline','visit','served','built','business','story','report')),
  entry_date    DATE NOT NULL,
  latitude      NUMERIC(8,5),
  longitude     NUMERIC(8,5),
  note          TEXT,
  recorded_by   INTEGER REFERENCES staff_user(staff_id),
  recorded_label TEXT,                         -- e.g. 'SR&C program records' for baseline rows
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','rejected')),
  reviewed_by   INTEGER REFERENCES staff_user(staff_id),
  reviewed_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ,
  location_approx BOOLEAN NOT NULL DEFAULT FALSE, -- TRUE when GPS wasn't available and the project's location was used                   -- set when field staff edit a report after it synced
  CONSTRAINT field_entry_place_check CHECK (place_id IS NOT NULL OR place_label IS NOT NULL)
);
CREATE INDEX field_entry_status_idx ON field_entry(review_status);

CREATE TABLE entry_metric (                    -- one row per number in a report
  entry_id  INTEGER NOT NULL REFERENCES field_entry(entry_id) ON DELETE CASCADE,
  metric_id SMALLINT NOT NULL REFERENCES metric(metric_id),
  value     NUMERIC(14,2) NOT NULL CHECK (value >= 0),
  PRIMARY KEY (entry_id, metric_id)
);

CREATE TABLE photo (
  photo_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id   INTEGER NOT NULL REFERENCES field_entry(entry_id) ON DELETE CASCADE,
  client_photo_id TEXT NOT NULL,               -- so a resumed upload doesn't duplicate a photo
  mime_type  TEXT NOT NULL,
  data       BYTEA NOT NULL,                   -- already shrunk on the phone (~100 KB)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (entry_id, client_photo_id)
);

CREATE TABLE consent (                         -- who agreed to a photo/story being shared
  consent_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id      INTEGER NOT NULL UNIQUE REFERENCES field_entry(entry_id) ON DELETE CASCADE,
  given_by      TEXT NOT NULL,
  given_on      DATE NOT NULL,
  is_child      BOOLEAN NOT NULL DEFAULT FALSE,
  guardian_name TEXT,
  withdrawn_at  TIMESTAMPTZ,
  CHECK (NOT is_child OR guardian_name IS NOT NULL OR withdrawn_at IS NOT NULL)
);
CREATE TABLE consent_person (                  -- each person shown in a report's photos or story
  consent_person_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  consent_id    INTEGER NOT NULL REFERENCES consent(consent_id) ON DELETE CASCADE,
  person_name   TEXT NOT NULL,
  agreed        BOOLEAN NOT NULL,
  is_child      BOOLEAN NOT NULL DEFAULT FALSE,
  guardian_name TEXT,
  CHECK (NOT is_child OR guardian_name IS NOT NULL)
);

-- ---------- lite CRM ----------
CREATE TABLE contact (                         -- one row per person; repeat submitters matched by email
  contact_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email        TEXT NOT NULL UNIQUE,
  full_name    TEXT NOT NULL,
  phone        TEXT,
  organization TEXT,
  country      TEXT,
  newsletter   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE inquiry (
  inquiry_id     INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id     INTEGER NOT NULL REFERENCES contact(contact_id),
  inquiry_type   TEXT NOT NULL CHECK (inquiry_type IN ('donor','funder','university','business','volunteer/mentor','other')),
  giving_range   TEXT,
  university_program TEXT,
  source_page    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New','Contacted','In conversation','Partner/Donor','Closed')),
  owner_id       INTEGER REFERENCES staff_user(staff_id),
  is_spam        BOOLEAN NOT NULL DEFAULT FALSE,
  access_token   TEXT NOT NULL UNIQUE,         -- private conversation link for the donor (no password)
  first_response_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE inquiry_pillar (
  inquiry_id INTEGER NOT NULL REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
  pillar_id  SMALLINT NOT NULL REFERENCES pillar(pillar_id),
  PRIMARY KEY (inquiry_id, pillar_id)
);

CREATE TABLE inquiry_support (
  inquiry_id   INTEGER NOT NULL REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
  support_type TEXT NOT NULL CHECK (support_type IN ('funding','student projects','mentoring','expertise','in-kind')),
  PRIMARY KEY (inquiry_id, support_type)
);

CREATE TABLE inquiry_message (                 -- the conversation thread
  message_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inquiry_id INTEGER NOT NULL REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
  staff_id   INTEGER REFERENCES staff_user(staff_id),  -- NULL = written by the donor
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE inquiry_note (                    -- private staff notes
  note_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inquiry_id INTEGER NOT NULL REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
  staff_id   INTEGER NOT NULL REFERENCES staff_user(staff_id),
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- site content with drafts and history ----------
CREATE TABLE page_content (
  content_key TEXT PRIMARY KEY,                -- e.g. 'mission'
  live_body   TEXT NOT NULL,
  draft_body  TEXT
);
CREATE TABLE page_version (
  version_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  content_key  TEXT NOT NULL REFERENCES page_content(content_key),
  body         TEXT NOT NULL,
  published_by INTEGER REFERENCES staff_user(staff_id),
  published_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE site_contact  (site_contact_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, full_name TEXT NOT NULL, role TEXT NOT NULL, email TEXT, handles TEXT[] NOT NULL DEFAULT '{}');
CREATE TABLE board_member  (board_member_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, full_name TEXT NOT NULL, role TEXT NOT NULL);
CREATE TABLE document      (document_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, title TEXT NOT NULL, doc_year TEXT, url TEXT);
CREATE TABLE spending_line (spending_line_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label TEXT NOT NULL, amount NUMERIC(14,2) NOT NULL CHECK (amount >= 0));

-- ---------- university project board ----------
CREATE TABLE university_problem (
  problem_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title      TEXT NOT NULL,
  why        TEXT NOT NULL,
  pillar_id  SMALLINT NOT NULL REFERENCES pillar(pillar_id),
  is_open    BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE university_application (
  application_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  problem_id     INTEGER NOT NULL REFERENCES university_problem(problem_id),
  team_name      TEXT NOT NULL,
  contact_email  TEXT NOT NULL,
  pitch          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'Submitted' CHECK (status IN ('Submitted','Approved','Declined')),
  funding_total  NUMERIC(12,2),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE rubric_score (
  application_id INTEGER NOT NULL REFERENCES university_application(application_id) ON DELETE CASCADE,
  criterion      TEXT NOT NULL CHECK (criterion IN ('Impact','Feasibility','Team fit','Local fit')),
  score          SMALLINT NOT NULL CHECK (score BETWEEN 1 AND 5),
  reviewer_id    INTEGER NOT NULL REFERENCES staff_user(staff_id),
  PRIMARY KEY (application_id, criterion, reviewer_id)
);
CREATE TABLE milestone (
  milestone_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES university_application(application_id) ON DELETE CASCADE,
  seq            SMALLINT NOT NULL,
  name           TEXT NOT NULL,
  amount         NUMERIC(12,2) NOT NULL,
  report_received_at TIMESTAMPTZ,
  funds_released_at  TIMESTAMPTZ,
  UNIQUE (application_id, seq)
);

-- ---------- who did what ----------
CREATE TABLE login_challenge (                 -- one email sign-in check: a 6-digit code and a "Yes, it's me" link
  challenge_id TEXT PRIMARY KEY,
  staff_id   INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  approved_at TIMESTAMPTZ,
  used_at    TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE staff_backup_code (               -- one-time codes for signing in without the authenticator app
  code_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id  INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,                      -- SHA-256; the code itself is shown once
  used_at   TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE trusted_device (                  -- phones where the 6-digit code step is skipped for 30 days
  device_id  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   INTEGER NOT NULL REFERENCES staff_user(staff_id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  label      TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE app_setting (                     -- values the app creates for itself (e.g. the session secret)
  setting_key   TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE audit_log (
  audit_id   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   INTEGER REFERENCES staff_user(staff_id),
  action     TEXT NOT NULL,
  detail     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- login sessions (used by connect-pg-simple) ----------
CREATE TABLE session (
  sid    VARCHAR NOT NULL PRIMARY KEY,
  sess   JSON NOT NULL,
  expire TIMESTAMP(6) NOT NULL
);
CREATE INDEX session_expire_idx ON session(expire);

-- Public totals: every headline number on the site comes from this view.
CREATE OR REPLACE VIEW public_totals AS
SELECT m.code, m.label, SUM(em.value) AS total, MAX(fe.entry_date) AS as_of, COUNT(DISTINCT fe.entry_id) AS reports
FROM entry_metric em
JOIN field_entry fe ON fe.entry_id = em.entry_id AND fe.review_status = 'approved'
JOIN metric m ON m.metric_id = em.metric_id AND m.is_public
GROUP BY m.code, m.label;

COMMIT;
