# Running the SR&C server

One Express app serves the public website, the staff admin site, and the field app's sync API. EJS renders the page, Knex handles application queries, and express-session stores sessions in PostgreSQL through connect-pg-simple.

```
index.js                            ← Express entry point: EJS, sessions, static files, API
views/index.ejs                     ← public, admin and field interface
views/screens/                      ← screen partials
public/                             ← images, fonts, brand assets, service worker and manifest
server/db.js                        ← Knex connection and PostgreSQL session pool
server/routes/auth.js               ← staff sign-in: password + authenticator app (TOTP MFA)
server/routes/public.js             ← approved results, inquiry form, donor conversation link, exchange rate
server/routes/field.js              ← field app sync (idempotent: client_id UNIQUE)
server/routes/admin.js              ← review/approve, CRM, CSV export (admins), content, audit log
db/schema.sql, db/seed.sql          ← PostgreSQL schema (3NF) and SR&C's starting data (IS 402)
server/test/api.test.js             ← end-to-end test, incl. the 10-offline-reports acceptance test
```

## Run it on your laptop

1. Install Node 20+ and PostgreSQL, and create an empty database called `srca`.
2. From the repo folder:
   ```bash
   npm install
   export DATABASE_URL=postgres://postgres:YOURPASSWORD@localhost:5432/srca
   npm run db:setup                 # creates tables + loads SR&C data (wipes the database!)
   STAFF_EMAIL=you@example.org STAFF_NAME="Your Name" STAFF_ROLE=admin STAFF_PASSWORD='at-least-12-chars' npm run create-admin
   npm start                        # http://localhost:8080
   ```
3. Open `http://localhost:8080/admin`, sign in, and scan the QR code with Google or Microsoft Authenticator.

## Tests

Use a **scratch** database. The test resets it.

```bash
DATABASE_URL=postgres://postgres:pw@localhost:5432/srca_test npm test
```

## How the page knows where it is

Express renders the EJS shell and its screen partials for each website route, including `/`, `/work`, `/admin`, and `/field`. The browser switches screens without a full reload. The field route can open offline after the service worker installs.

**In API mode today:** public results, the inquiry form, the donor conversation link, staff sign-in with MFA, the field app sync, report approval, the CRM (status, owner, replies, notes, CSV export), site-content lists, mission publishing, the audit log, university applications, and the live exchange rate.

**Still demo-only (next steps):** the consent tab's withdraw button (the API endpoint exists), university scoring and milestone release, AI tools, and removing items from the site-content lists.

## Environment variables (set in Elastic Beanstalk → Configuration → Environment properties)

| Name | What |
| --- | --- |
| `NODE_ENV` | `production` (turns on secure cookies and HTTPS redirect) |
| `SESSION_SECRET` | optional: long random string. If missing, the app makes one on first start and keeps it in the database (`app_setting`) |
| `AWS_REGION` | region containing the original RDS database and its secret |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` | connection details for the original RDS database |
| `DB_SECRET_ARN` | ARN of the RDS-managed secret; the instance role reads its password at runtime |

If the `DB_*` settings are present, they take priority over `DATABASE_URL` and the legacy
`RDS_HOSTNAME` / `RDS_PORT` / `RDS_DB_NAME` / `RDS_USERNAME` / `RDS_PASSWORD` configuration.

## Staff chatbot

Set `OPENAI_API_KEY` as a server environment secret to enable the chatbot under
**Staff admin → AI tools**. On Elastic Beanstalk, use a Secrets Manager secret
containing just the key as plain text and reference it as the environment secret
named `OPENAI_API_KEY`. For local testing, supply it in the shell before
`npm start`. The OpenAI API project must have billing enabled and access to
`gpt-5-mini` (the default). Set `OPENAI_MODEL` to a compatible Responses API
reasoning model if needed.

The chatbot sends only the submitted question and fixed instructions. It has no
access to staff records and does not save chat history in PostgreSQL. Staff can
continue using the other tools if the key is missing or OpenAI is unavailable.

## First deploy on AWS

On first start, the server checks the database. If it's empty, it creates the tables and loads SR&C's data (`server/bootstrap.js`). If there are no staff accounts and `INIT_ADMIN_EMAIL` / `INIT_ADMIN_PASSWORD` are set, it creates that first admin. **Delete those two settings in Beanstalk after the first sign-in.** A database that already has data is never touched.

`.ebextensions/01-healthcheck.config` points the load balancer's health check at `/api/health`.

## Updating the live site

After merging to `main`, open AWS CloudShell (us-east-1) and run:

```bash
cd ~/srca && bash infra/deploy.sh
```

It uploads the new version to Elastic Beanstalk, waits until the site is healthy, and checks https://srcasolomon.org/api/health. To delete everything after grading, run `bash infra/aws-teardown.sh`.

## Security notes

- Passwords are hashed with bcrypt. Staff must set up MFA at first sign-in. Login attempts are rate-limited.
- Sessions are stored in PostgreSQL and use httpOnly cookies (secure when deployed).
- Roles: viewer (read), editor (approve, reply, publish), admin (also CSV export). Every change and export is written to `audit_log`.
- Public API returns only approved reports; photos and stories need active consent (and a guardian for a child).
- Helmet security headers and a strict content security policy. Only the website files are served, never the server code or database scripts.
