// Small, safe database updates that run every time the server starts.
// Each statement is idempotent (IF NOT EXISTS / DROP IF EXISTS), so running it twice changes nothing.
// This is how the live database picks up new columns without anyone opening a database console.
const { pool } = require('./db');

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
];

module.exports = async function migrate() {
  for (const sql of STEPS) await pool.query(sql);
};
