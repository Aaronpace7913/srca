# Solomon Rise & Care (SR&C) — INTEX Fall 2026

Website, staff admin and offline field app for **Solomon Rise & Care**, a non-profit in the Solomon Islands working on education, clean water & shelter, and job creation.

**Live prototype:** https://aaronpace7913.github.io/srca/ (updates about a minute after every merge to `main`)

## What's here

| Path | What it is |
| --- | --- |
| `index.js` | Node.js and Express entry point. |
| `views/index.ejs` | The public site, staff admin and offline field app. |
| `index.html` | Generated copy for the GitHub Pages demo. Run `npm run build:demo` after editing the EJS view. |
| `img/` | Photos from SR&C's deck, cropped and compressed to about 100 KB each. |
| `brand/` | Logo and brand kit: guide (`brand/index.html`, PDF), logos in SVG/PNG/PDF, editable source. See `brand/README.md`. |
| `manifest.json`, `sw.js`, `icon-*.png`, `favicon.ico` | Make the field app installable on Android ("Add to Home screen") and able to open with no signal. |

## Try it

- **Public site:** the stats on Home are *added up from approved field reports*. SR&C's real figures (977 children, 105 WASH stations, 110 employees, 65 women fed, 600+ microloans) are seeded as "baseline" reports.
- **Staff admin:** `#admin`. Use the prefilled login, pick a role, MFA code `482913`. Opens on the **Today** screen.
- **Field app:** `#field`. Five one-tap steps: where → what → how many → photo/voice + consent → save. Tap the green "Online" pill to fake losing signal.
- **Requirements map:** `#checklist`. Lists every requirement and where it lives.
- Data is saved in your browser only. Use *Field app › Demo tools › Reset demo data* to start over.

## Design decisions

- **No donor accounts.** Donors get a private "magic link" to their conversation instead of a password. Staff reply from the admin inbox; replies go out by email.
- **Separate staff login.** Staff log in at `#admin` (linked only from the footer), with MFA. Donors never see it.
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
