# Solomon Rise & Care (SR&C) — INTEX Fall 2026

Website, staff admin and offline field app for **Solomon Rise & Care**, a non-profit in the Solomon Islands working on education, clean water & shelter, and job creation.

**Website:** https://srcasolomon.org/

## What's here

| Path | What it is |
| --- | --- |
| `index.js` | Node.js and Express entry point. |
| `views/index.ejs` | The public site, staff admin and offline field app. |
| `views/screens/` | EJS partials for the public, staff and field screens. |
| `public/img/` | Photos from SR&C's deck, cropped and compressed to about 100 KB each. |
| `public/brand/` | Logo and brand kit: guide (`/brand/`, PDF), logos in SVG/PNG/PDF, editable source. See `public/brand/README.md`. |
| `public/manifest.json`, `sw.js`, `icon-*.png`, `favicon.ico` | Make the field app installable on Android ("Add to Home screen") and able to open with no signal. |

## Try it

- **Public site:** the stats on Home are *added up from approved field reports*. SR&C's real figures (977 children, 105 WASH stations, 110 employees, 65 women fed, 600+ microloans) are seeded as "baseline" reports.
- **Staff admin:** `/admin`. Sign in with a staff account and authenticator code.
- **Field app:** `/field`. Save a report with location, activity, counts, and optional media. Offline reports queue on the device and sync once connected and signed in.
- **Requirements map:** `/checklist`. Lists every requirement and where it lives.
- Synced reports and staff data are saved in PostgreSQL.

## Design decisions

- **No donor accounts.** Donors get a private "magic link" to their conversation instead of a password. Staff reply from the admin inbox; replies go out by email.
- **Separate staff login.** Staff log in at `/admin` (linked only from the footer), with MFA. Donors never see it.
- **The field app is a PWA, not a Kotlin app.** The brief asks for "a mobile web app (installable as a progressive web app)". It shares the same server and database as the website and works on any cheap Android through Chrome.
- **System fonts, inline icons, lazy photos.** This keeps first load small on slow 3G.

## Server and database

Express renders EJS and serves the API from `index.js`. Application queries use Knex with PostgreSQL. Staff sessions are stored in PostgreSQL using `express-session` and `connect-pg-simple`. See **[docs/SERVER.md](docs/SERVER.md)** to run it and test it.

## Still to build (team)

IndexedDB + background photo upload · ERD + normalization spreadsheet (IS 402) · real email (SPF/DKIM/DMARC) · AI API · AWS Beanstalk deployment (IS 404) · handoff docs.

## Working together

1. `git checkout -b feature/<name>`
2. Push, open a pull request into `main`, and get a teammate to review it.
3. Merge. Merged PRs are required for IS 404.

## AI disclosure

The prototype was generated with Claude (Anthropic) from the INTEX requirements, the SR&C deck and the team's FigJam board. The team reviews, tests and extends it.
