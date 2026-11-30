# SRCA — INTEX Fall 2026

Website, admin site and offline field app for the **Solomon Rise & Care Association (SRCA)**, a non-profit in the Solomon Islands working on education, basic needs (water, shelter) and job creation.

## What's here

| Path | What it is |
| --- | --- |
| `index.html` | Bare-bones clickable prototype of all three parts (public site, admin, field app) in one self-contained HTML file. Used for ideation — not the production app. |

## Run the prototype

Live at **https://aaronpace7913.github.io/srca/** (updates a minute after every push to `main`). Or open `index.html` locally in any browser.

- Start at **Requirements map** — every client requirement with a link to where it lives in the prototype.
- **Admin login:** use the prefilled email/password, pick a role (admin / editor / viewer), MFA code `482913`.
- **Field app:** toggle *Airplane mode*, save entries, reconnect to sync. "Acceptance test" adds 10 offline entries.
- All data is sample data held in memory; reloading resets it.

## What's stubbed in the prototype

- No database — everything resets on reload (real build: PostgreSQL on RDS/Aurora).
- MFA, GPS and email are simulated (emails show as previews).
- AI triage is keyword rules standing in for an AI API call.
- Map is a simplified SVG of the islands.
- Offline storage is in memory (real build: IndexedDB + service worker).

## Not covered yet (team deliverables)

Logo & brand kit · ERD / 3NF normalization / SQL script (IS 402) · Node app with login, cookies, external API (IS 403) · AWS Beanstalk, VPC, HTTPS, Secrets Manager (IS 404) · build-vs-buy, running costs, threat model, backups, handoff docs · AI disclosure statement.

## Working together

1. Create a branch for each feature: `git checkout -b feature/<name>`
2. Push and open a pull request into `main`.
3. Get a teammate to review, then merge. (IS 404 requires a link to a merged PR from a feature branch.)

## AI disclosure

The initial prototype in `index.html` was generated with Claude (Anthropic) from the INTEX requirements. The team is responsible for reviewing, testing and extending it.
