# INTEX Fall 2026 requirements audit

Audit date: December 3, 2026

This file maps the project brief to repository evidence. It intentionally does not replace the team's separate build-vs-buy, AI disclosure, or handoff documents.

## Implemented in this repository

| Requirement area | Evidence |
| --- | --- |
| Public site for all named audiences | Public routes and screens cover Home, About, three work pillars, impact map, businesses, accountability, involvement paths, university projects, contact, and privacy (`views/screens/`, `server/routes/public.js`). |
| Results come from staff data | `public_totals` aggregates only approved field entries; public entries exclude unapproved reports (`db/schema.sql`, `server/routes/public.js`). |
| Brand package | Full and compact marks in color/black/white, editable SVG source, PNG/SVG/PDF exports, app icons, free local web fonts, and a PDF guide are under `public/brand/`. |
| Contact form and CRM | Required/conditional inquiry fields, email deduplication, statuses, owners, notes, filters, admin-only CSV export, automatic reply, staff notification, spam checks, rate limits, and five-business-day flags are implemented. Newsletter sends are limited to opted-in contacts who have not unsubscribed. |
| Staff roles and MFA | Admin, editor, viewer, and field-only roles are enforced on the server. Password + TOTP/email/backup-code MFA, trusted devices, PostgreSQL sessions, and account disable/reset controls are implemented. Admins can create and change all four roles. |
| Site management | Staff drafts, submit/review/publish flow, field-level conflict detection, releases, history, and restore-to-draft are implemented in `server/routes/site-editor.js`. |
| Consent | Reports store per-person consent and guardian consent for children. Consent withdrawal immediately removes eligible public media. |
| Field PWA | Install manifest and service worker; mobile-first UI; offline queue; client UUID deduplication; compressed photos; resumable per-photo uploads; version conflicts retained for staff resolution; review before publication. |
| Offline acceptance behavior | Automated API coverage records ten offline reports with two photos each, retries a photo and the batch, and asserts that all arrive once (`server/test/api.test.js`). |
| AI inquiry triage | Staff request a type, pillar, likely-value, spam, and owner suggestion, review it, and explicitly apply or ignore it. Suggestions and reviewed decisions are audited. A rules-based fallback keeps intake working without AI. |
| AI reply drafting | The provider receives the inquiry category. Staff fill in the recipient and answer locally, then choose whether to send. A template fallback is available. |
| AI donor-update drafting | The server uses approved dates, places, pillars, and public numeric metrics only. It excludes field notes, names, consent data, and photos. Every source report is linked, and staff must edit/test before an admin sends. A traceable fallback works without AI. |
| Security and privacy | HTTPS redirects, Helmet/CSP/HSTS, secure cookies in production, RBAC, MFA, parameterized SQL, request limits, audit logs, privacy page, and form consent are present. Secrets are not committed. |
| Backups | RDS automated-backup status and admin-triggered manual snapshots are supported (`server/backups.js`). |
| Accessibility | Semantic controls, visible focus, skip link, keyboard navigation, labels, status/alert regions, alt text, reduced-motion handling, and an accessible high-contrast palette are present. |
| Low-bandwidth design | The field page contains no content photos/video or remote fonts. Rendered minified field HTML is about 344 KB; local WOFF2 fonts total about 109 KB. Photos are resized to at most 1024 px and JPEG quality 0.6 before upload. |
| University board | Staff-managed opportunities, public applications with validated PDF/DOCX, rubric assignment/scoring, decisions, milestones, progress reports, and funding-release controls are implemented. |
| Database | PostgreSQL schema uses surrogate keys and normalized junction tables, SQL constraints, migrations, seed data, an ERD image, and parameterized application SQL. |
| IS 403 | Professional public site, staff login, meaningful staff metrics, cookies/sessions, and an external exchange-rate API are implemented. Code comments explain major decisions. |
| IS 404 code assets | CloudFormation VPC uses `10.20.0.0/16`, two public and two private subnets across two AZs, scoped security groups, and an internet gateway. Setup scripts create PostgreSQL RDS with Secrets Manager credentials and a load-balanced Beanstalk environment with capacity 1–2, custom DNS, ACM HTTPS, and HTTP redirect. |

## Evidence that must be checked outside this repository

These items cannot be truthfully verified from the code alone. They must appear in the named separate deliverables or live accounts before submission:

- Build-vs-buy comparison for CRM, site management, and email, including cost, maintainability, and fit.
- AI disclosure: provider/model, exact data sent, current monthly cost estimate, unavailable-service behavior, and accuracy results for at least 30 realistic inquiries.
- Handoff/admin guide/runbook, threat model, complete paid-service monthly cost range and assumptions, ownership/account transfer list, architecture diagram, traffic flow, database roles/grants, and known limitations.
- A recorded successful restore test from a backup.
- Domain and account ownership evidence, DMARC setup, and a delivered-message header showing SPF, DKIM, and DMARC alignment.
- Live Beanstalk saved configuration, required AWS CloudShell outputs, RDS console screenshot, custom production URL, and merged feature-branch pull-request URL.
- A real-device or throttled-network result showing in-country screens' main content is readable within five seconds and first load stays below 1 MB over the wire.
- A manual WCAG 2.2 AA check (keyboard-only, screen reader, zoom/reflow, and automated scan). Code evidence is not a certification.
- The staff handoff acceptance session: a non-developer publishes an update, approves a field entry, and exports the CRM.
- FigJam daily PNGs, Monday/Thursday problem-solution matrix, Trello backlog/burndown/time tracking, Scrum roles, daily sprint evidence, presentation, and peer evaluation.
- The IS 402 normalization workbook with one tab per normalization step and a separate surrogate-key tab. The SQL and ERD are present, but the workbook is not in this repository.
- Written confirmation that SRCA owns the brand rights and all production accounts/domains.

## Gaps in repository coverage

- CRM records lack a separate additional-contacts workflow, and CRUD is limited to selected tables and actions.
- Triage is staff-triggered and uses structured signals computed locally. The workflow does not yet measure accepted and overridden suggestions reliably or have a 30-inquiry accuracy result.
- Donor drafts use approved metrics and exclude unpublished story text. Adding a beneficiary-safe story to the draft still requires staff input. Generated numbers need staff verification before sending.
- Consent withdrawal applies at the report level. Independent consent and withdrawal for each story or photo remain outside the current model.
- The offline integration test covers server acceptance and deduplication. Device storage, background behavior with the app closed, and slow-3G readability need separate acceptance evidence.

## Solomon Islands connectivity research

The [2019 census national report](https://solomons.gov.sb/wp-content/uploads/2023/09/Solomon-Islands-2019-Population-and-Housing-Census_National-Report-Vol-1.pdf#page=162) breaks out working mobile-phone ownership by province and Honiara. The [IMF’s 2024 Article IV staff report](https://www.elibrary.imf.org/abstract/journals/002/2025/049/article-A001-en.xml) notes low national internet and power access and reports that 62% of grid-connected residents in the census were in Honiara. This supports treating Honiara connectivity as a poor proxy for field conditions. The app caches the field interface and queues reports locally, compresses photos, and retries photos individually. These sources establish the design rationale. Current tariffs and observed performance in SRCA’s field locations still need local confirmation.

## Live checks performed on December 3, 2026 (America/Denver)

- `https://srcasolomon.org/api/health`, the public site, admin site, and field site all returned HTTP 200.
- Plain HTTP returned a 301 redirect to HTTPS.
- Production returned HSTS (`max-age=31536000; includeSubDomains`), Content Security Policy, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: strict-origin`.
- The live public, admin, and field HTML responses were approximately 314 KB, 388 KB, and 359 KB respectively, before transfer compression.
- SPF exists: `v=spf1 include:zohomail.com ~all`.
- Zoho DKIM exists at `zoho._domainkey.srcasolomon.org`.
- `_dmarc.srcasolomon.org` returned NXDOMAIN. The DNS owner needs to publish a DMARC policy and verify alignment using a message sent through the production mail transport.
- Local Git history records merge commit `532b030` for [feature PR #54](https://github.com/Aaronpace7913/srca/pull/54). Confirm the submission reviewers can access the PR.

## Verification commands

The full API suite passed on December 3, 2026 against a disposable local PostgreSQL 18 instance. The suite used the in-memory mail transport for email checks and exercised the AI fallback paths. Production mail delivery and live model accuracy require separate evidence.

Use a disposable PostgreSQL database; the API suite resets its target database.

```powershell
$env:DATABASE_URL='postgresql://USER:PASSWORD@localhost:5432/srca_test'
npm.cmd test
```

For a deployment check, also verify `/api/health`, sign in with each role, complete the airplane-mode field test on a low-cost Android device, publish one approved report, withdraw its consent, export the CRM as an admin, and restore a disposable database from the newest backup.
