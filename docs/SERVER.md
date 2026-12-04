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

Local `npm start` connects to the same RDS database as the live Elastic Beanstalk app. Use Node 20.12 or newer.

1. Run `npm ci` and `Copy-Item .env.example .env.aws` once from the repo folder. If PowerShell blocks `npm.ps1`, use `npm.cmd ci` and `npm.cmd start`.
2. Fill in `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_SECRET_ARN`, and `AWS_REGION` from the **currently running** Elastic Beanstalk environment. Match the active database after any migration. Set `AWS_PROFILE` if you use a named AWS profile and sign in with an AWS identity allowed to read that specific Secrets Manager secret. The app retrieves the password at runtime.
3. Download the [Amazon RDS CA bundle](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html#UsingWithRDS.SSL.CertificatesDownload) and set `DB_SSL_CA_FILE` to its path. The template expects `.env.rds-ca.pem` in the project folder.
4. Connect to the AWS private network using an approved VPN or a [Session Manager port-forwarding session](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html#sessions-start-port-forwarding-remote-host). For Session Manager, leave the tunnel running in a second terminal. This requires the AWS CLI, Session Manager plugin, and an authorized managed instance that can reach the RDS endpoint. Use the same AWS profile and region as in `.env.aws`, use the live `DB_HOST` as the tunnel destination, and set `DB_TUNNEL_PORT=15432` in `.env.aws` for the example below.

   ```powershell
   aws ssm start-session --target i-REPLACE_ME --document-name AWS-StartPortForwardingSessionToRemoteHost --parameters 'host=LIVE_RDS_ENDPOINT,portNumber=5432,localPortNumber=15432' --profile YOUR_PROFILE --region us-east-1
   ```

5. Run `npm start`. Open `http://localhost:8080` for the public site, `/admin` for staff sign-in, and `/field` for field reporting.

Startup checks database access with a read-only query. Changes submitted through the local website, including reports and approvals, use the live database. The old `.env` file is ignored by `npm start`. Shell environment variables take precedence over `.env.aws`. Keep both files out of Git. Use only a scratch database for `npm run db:setup` and `npm test`, which reset their target database.

If startup reports that the Universities schema update is pending, run `npm run db:migrate:university` using the same AWS configuration and a database role with permission to alter the Universities tables. This command applies the Universities update in one transaction and preserves existing records. Then restart the app.

To test publishing from a local browser, set `SRCA_LOCAL_DATABASE=1` and point `DATABASE_URL` at a separate development PostgreSQL database before running `npm start`. This mode skips `.env.aws` and runs the normal setup/migrations against that database. On a fresh database, use `INIT_ADMIN_EMAIL` and `INIT_ADMIN_PASSWORD` to create the first test account. Sign in at `/admin` and open **Settings → Site Content**.

Edit Mode keeps one draft per staff account. Viewers can save and submit drafts. Editors and admins can review submitted drafts and publish, with a field-by-field check against changes published since the draft began. A release records its author, publisher, and before-and-after values. Reverting a release stages its earlier values in your draft for review. Result corrections update the approved source record so public totals remain traceable. Editorial changes are stored in PostgreSQL.

## Tests

Use a **scratch** database. The test resets it.

```bash
DATABASE_URL=postgres://postgres:pw@localhost:5432/srca_test npm test
```

## How the page knows where it is

Express renders the EJS shell and its screen partials for each website route, including `/`, `/work`, `/admin`, and `/field`. The browser switches screens without a full reload. The field route can open offline after the service worker installs.

**In API mode today:** public results, the inquiry form, the donor conversation link, staff sign-in with MFA, the field app sync, report approval, the CRM (status, owner, replies, notes, CSV export), site-content lists, mission publishing, the audit log, university applications, and the live exchange rate.

**Implemented staff workflows:** consent withdrawal, university scoring and milestone release, AI-assisted inquiry triage/reply drafts, source-linked donor-update drafts, and draft/review/publish site-content changes. AI output is always a draft or suggestion; staff explicitly approve any action that can affect an external audience.

## Environment variables (set in Elastic Beanstalk → Configuration → Environment properties)

| Name | What |
| --- | --- |
| `NODE_ENV` | `production` (turns on secure cookies and HTTPS redirect) |
| `SESSION_SECRET` | optional: long random string. If missing, the app makes one on first start and keeps it in the database (`app_setting`) |
| `AWS_REGION` | region containing the original RDS database and its secret |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` | connection details for the original RDS database |
| `DB_SECRET_ARN` | ARN of the RDS-managed secret; the instance role reads its password at runtime |

The **Audit Log & Backups** tab shows the newest completed RDS snapshot from AWS,
whether automated or manual.
For the current production environment, set `RDS_BACKUP_REGION=us-west-2` and
`RDS_BACKUP_DB_INSTANCE=intex-g05-db` in Elastic Beanstalk. Give the environment's
EC2 instance profile permission to describe RDS snapshots and create snapshots for
that database with names starting with `srca-manual-`. Leave these settings unset
in local development. The app uses the instance profile through the AWS SDK.

Only admins can request a manual snapshot. The audit log records the request, and
the tab shows when AWS makes the snapshot available. Manual snapshots are managed
separately from automated snapshots and can be reviewed in the RDS console.

If the `DB_*` settings are present, they take priority over `DATABASE_URL` and the legacy
`RDS_HOSTNAME` / `RDS_PORT` / `RDS_DB_NAME` / `RDS_USERNAME` / `RDS_PASSWORD` configuration.

## Google Maps on the Impact map

Enable the Maps JavaScript API in a Google Cloud project and create a browser API key and a JavaScript Map ID. Restrict the key to the Maps JavaScript API and the website referrers that will use it, such as `http://localhost:8080/*` for development or `https://srcasolomon.org/*` for production. Google offers `DEMO_MAP_ID` for local prototyping. See [key setup](https://developers.google.com/maps/documentation/javascript/get-api-key) and [Map ID setup](https://developers.google.com/maps/documentation/javascript/advanced-markers/start).

Set `GOOGLE_MAPS_API_KEY` and `GOOGLE_MAPS_MAP_ID` in `.env.aws` for `npm start` or in the Elastic Beanstalk environment properties for production. Restart the app after changing the settings. The browser loads Google Maps only when the Impact map opens and both settings are present. If the map is unavailable, visitors can still choose a place from the list to see its details.

## Staff chatbot

Set `OPENAI_API_KEY` as a server environment secret to enable the chatbot under
**Staff admin → AI tools**. On Elastic Beanstalk, use a Secrets Manager secret
containing just the key as plain text and reference it as the environment secret
named `OPENAI_API_KEY`. For local testing, supply it in the shell before
`npm start`. The OpenAI API project must have billing enabled and access to
`gpt-5-mini` (the default). Set `OPENAI_MODEL` to a compatible Responses API
reasoning model if needed.

The chatbot sends the submitted question and fixed instructions. Staff should keep private information out of it.
Inquiry triage computes signals locally and sends only those signals, the submitted category, and staff role and workload counts.
Reply drafting sends the inquiry category and uses placeholders for the recipient and answer. Donor-update drafting sends approved dates, registered project names, pillars, and public numeric
metrics, never field notes, beneficiary names, consent records, or photos. Requests set `store:false`.
Staff can continue using deterministic templates if the key is missing or OpenAI is unavailable.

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
- Roles: field (field app only), viewer (read and prepare drafts), editor (approve, reply, publish), admin (accounts, backups, and CSV export). Every change and export is written to `audit_log`.
- Public API returns only approved reports; photos and stories need active consent (and a guardian for a child).
- Helmet security headers and a strict content security policy. Only the website files are served, never the server code or database scripts.
