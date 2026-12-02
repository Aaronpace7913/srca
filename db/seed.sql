-- Seed data for Solomon Rise & Care.
-- Figures and wording come from SR&C's own deck (program data, November 2026).
-- Staff accounts are NOT created here (no passwords in SQL); run `npm run create-admin`.
BEGIN;

INSERT INTO pillar (code, name) VALUES
  ('education', 'Education'),
  ('needs',     'Clean water & shelter'),
  ('jobs',      'Job creation');

INSERT INTO metric (code, label, is_public) VALUES
  ('children',   'children in school',          TRUE),
  ('wash',       'WASH stations built',         TRUE),
  ('washPeople', 'people with safe water',      TRUE),
  ('homes',      'homes repaired',              TRUE),
  ('food',       'widows & single mothers fed', TRUE),
  ('employees',  'local employees',             TRUE),
  ('loans',      'microloans given',            TRUE),
  ('served',     'people served',               TRUE),
  ('hours',      'hours worked',                FALSE),
  ('revenue',    'monthly revenue (SBD)',       FALSE);

-- Hubs: Honiara (home base for every program and both pilots) and Makira Province (HER Project).
INSERT INTO place (code, name, kind, pillar_id, hub, latitude, longitude, blurb, status_label, start_note) VALUES
 ('school','School fees','program',(SELECT pillar_id FROM pillar WHERE code='education'),'honiara',-9.43,159.95,
  'Nursery through Form 7, the local equivalent of K–12. Uniforms, books and supplies for families with no income, and mentoring for academic and spiritual growth.',NULL,NULL),
 ('wash','WASH stations','program',(SELECT pillar_id FROM pillar WHERE code='needs'),'honiara',-9.43,159.95,
  'WASH stations installed at island homes, each with a water tank, toilet, shower and sink. Together, they provide safe water and sanitation for more than 450 people.',NULL,NULL),
 ('homes','Safe homes','program',(SELECT pillar_id FROM pillar WHERE code='needs'),'honiara',-9.43,159.95,
  'Fixing and rebuilding homes for widows, the elderly and single parents. Reinforcing homes against cyclones and other disasters.',NULL,NULL),
 ('food','Food support','program',(SELECT pillar_id FROM pillar WHERE code='needs'),'honiara',-9.43,159.95,
  'Widows and single mothers receiving food. For those with no way to earn a living and no family to help.',NULL,NULL),
 ('team','SR&C local team','program',(SELECT pillar_id FROM pillar WHERE code='jobs'),'honiara',-9.43,159.95,
  'A locally led SR&C team, including experienced community and faith leaders, delivers projects across the islands. Employing Solomon Islanders keeps skills, income and opportunity within local communities.',NULL,NULL),
 ('cafe','Café / shave ice shop','business',(SELECT pillar_id FROM pillar WHERE code='jobs'),'honiara',-9.43,159.95,
  'Led by the SR&C women’s team. Looking for a location outside the hotels, such as Pematina Plaza or the port. Rent quotes and a forecast are in progress.','Pilot 1','6-month pilot'),
 ('farm','Farming & gardens','business',(SELECT pillar_id FROM pillar WHERE code='jobs'),'honiara',-9.43,159.95,
  'Raising chickens, pigs and crops to sell in local markets. Poultry demand is high: one supplier imports all the day-old chicks.','Pilot 2','6-month pilot'),
 ('her','HER Project','business',(SELECT pillar_id FROM pillar WHERE code='jobs'),'makira',-10.6,161.85,
  'With World Vision: women make and sell reusable sanitary pads, paired with menstrual health education for girls in Makira Province.','Possible pilot','Possible pilot');

-- Baseline reports = SR&C's program figures (Nov 2026). They are approved, so the public totals start here.
INSERT INTO field_entry (client_id, place_id, entry_type, entry_date, note, recorded_label, review_status, reviewed_at) VALUES
 ('00000000-0000-4000-8000-000000000001',(SELECT place_id FROM place WHERE code='school'),'baseline','2026-11-01','Opening figure from SR&C program data, Nov 2026','SR&C program records','approved',now()),
 ('00000000-0000-4000-8000-000000000002',(SELECT place_id FROM place WHERE code='wash'),  'baseline','2026-11-01','Opening figure from SR&C program data, Nov 2026','SR&C program records','approved',now()),
 ('00000000-0000-4000-8000-000000000003',(SELECT place_id FROM place WHERE code='food'),  'baseline','2026-11-01','Opening figure from SR&C program data, Nov 2026','SR&C program records','approved',now()),
 ('00000000-0000-4000-8000-000000000004',(SELECT place_id FROM place WHERE code='team'),  'baseline','2026-11-01','110 local staff; 600+ microloans given under the earlier loan model','SR&C program records','approved',now());

INSERT INTO entry_metric (entry_id, metric_id, value)
SELECT fe.entry_id, m.metric_id, v.value
FROM (VALUES
  ('00000000-0000-4000-8000-000000000001','children',977),
  ('00000000-0000-4000-8000-000000000002','wash',105),
  ('00000000-0000-4000-8000-000000000002','washPeople',450),
  ('00000000-0000-4000-8000-000000000003','food',65),
  ('00000000-0000-4000-8000-000000000004','employees',110),
  ('00000000-0000-4000-8000-000000000004','loans',600)
) AS v(client_id, code, value)
JOIN field_entry fe ON fe.client_id = v.client_id::uuid
JOIN metric m ON m.code = v.code;

INSERT INTO page_content (content_key, live_body) VALUES
 ('mission','Uplift families in the Solomon Islands by bridging the gap between need and opportunity, with dignity, faith and self-reliance.');

INSERT INTO university_problem (title, why, pillar_id) VALUES
 ('Business plan and forecast for the café / shave ice pilot','Pilot 1 is looking for a location outside the hotels. Rent quotes and a forecast are in progress.',(SELECT pillar_id FROM pillar WHERE code='jobs')),
 ('A local supply of day-old chicks for the farming pilot','Poultry demand is high: one supplier imports all the day-old chicks.',(SELECT pillar_id FROM pillar WHERE code='jobs')),
 ('Menstrual health lessons for girls in Makira Province','Part of the possible HER Project with World Vision, where women make and sell reusable sanitary pads.',(SELECT pillar_id FROM pillar WHERE code='education')),
 ('Job-readiness training for first-time employees','Most microloan borrowers had never held a job. Our new model: a job first, then a business.',(SELECT pillar_id FROM pillar WHERE code='jobs'));

COMMIT;
