# Solomon Rise & Care (SR&C)

## 1. App Summary

This BYU INTEX Fall 2026 project supports Solomon Rise & Care Association, a nonprofit in the Solomon Islands focused on education, clean water and shelter, and job creation.

| Site | What it does |
| --- | --- |
| [Public website](https://srcasolomon.org/) | Shows the programs, approved impact results, project locations, and success stories. Visitors can send inquiries or submit university applications. |
| [Staff admin](https://admin.srcasolomon.org/) | Staff review field reports, handle inquiries and applications, edit public content, and manage accounts according to their roles. |
| [Field app](https://field.srcasolomon.org/) | Staff record activities, counts, location, and optional media. Reports saved offline sync when the device reconnects and the user is signed in. |

**Branding assets.** In the code ZIP, open [`public/brand/`](public/brand/) for the [PDF brand guide](public/brand/SRC-brand-guide.pdf), logos and icons in [SVG](public/brand/logo/svg/), [PNG](public/brand/logo/png/), and [PDF](public/brand/logo/pdf/), and the [editable logo source](public/brand/source/srca-logo-full-EDITABLE.svg). See the [branding README](public/brand/README.md) for file details.

### Behavioral requirements

| Requirement | Status | Where to find it |
| --- | --- | --- |
| Browse programs, impact results, and project locations | Implemented | Public site → Our work and Projects Map |
| Submit inquiries and respond to donors | Implemented | Public site → Contact. Staff admin → Inquiries. Donors can follow a private conversation link. |
| Record activity, counts, location, and media in the field | Implemented | Field app. Install from Safari on iPhone or Chrome on Android using the home-screen or install option. |
| Save reports offline and sync when connected | Implemented | Field app. Unsynced reports stay on the device and sync after reconnecting while signed in. |
| Review reports and choose what to publish | Implemented | Staff admin → Field Reports. Approvers can select up to three map photos and a separate optional Success Story cover. |
| Maintain public content with drafts and releases | Implemented | Staff admin → Site Content |
| Submit and review university applications | Implemented | Public site → Get involved. Staff admin → University. |

## 2. ERD

[![SRCA PostgreSQL entity relationship diagram](docs/srca-erd.png)](docs/srca-erd.png)

The diagram shows the project’s database design. See [schema.sql](db/schema.sql) and [migrate.js](server/migrate.js) for the current table definitions and later changes.

## 3. Tech Stack

- **Frontend:** EJS, HTML, CSS, and JavaScript. The field app uses a service worker and browser storage for offline use.
- **Backend and database:** Node.js, Express, Knex, and PostgreSQL.
- **Authentication:** bcrypt password hashing, MFA, and PostgreSQL-backed sessions using `express-session`.
- **Integrations:** Google Maps, Amazon SES or SMTP, and OpenAI for staff AI tools.
- **Hosting and version control:** AWS Elastic Beanstalk, RDS, CodePipeline, and GitHub.

## 4. Run locally

Use Node.js 20.12 or newer, npm, and a separate PostgreSQL development database. Create an empty database named `srca_dev` and replace the example credentials below with your local credentials. Run these commands from the repository root in macOS Terminal or another POSIX shell.

```bash
npm ci
export SRCA_LOCAL_DATABASE=1
export DATABASE_URL='postgresql://YOUR_LOCAL_USER:YOUR_LOCAL_PASSWORD@localhost:5432/srca_dev'
export INIT_ADMIN_EMAIL='admin@example.test'
export INIT_ADMIN_PASSWORD='replace-with-a-strong-local-password'
npm start
```

Open [localhost:8080](http://localhost:8080) for the public site, [/admin](http://localhost:8080/admin) for staff sign-in, or [/field](http://localhost:8080/field) for field reporting. On an empty development database, startup creates the schema, loads baseline data, and creates the first admin if the two `INIT_ADMIN_*` variables are set. Use an authenticator app to complete staff sign-in.

The default local startup mode without `SRCA_LOCAL_DATABASE=1` expects AWS database settings and can connect to live RDS. Use the development mode above for routine work. See [server setup](docs/SERVER.md) for details on authorized RDS access and optional integrations.

## 5. Authentication

Staff sign in with a password and complete two-step verification using an authenticator app or, where configured, email. The server checks staff roles for protected actions and refreshes role and account status on API requests. Field-only accounts can submit reports and view their own reports. Access to staff administration depends on the assigned role.

Public visitors can browse without signing in. Donors access their individual conversations through private links.

## 6. Deploy

Changes merged to `main` feed the `srca-production-deploy` AWS CodePipeline pipeline in `us-west-2`. Check that the pipeline succeeded for the expected commit, then check the live site and the feature you changed. [The health endpoint](https://srcasolomon.org/api/health) checks that the app is responding.

Production runs on Elastic Beanstalk with RDS PostgreSQL. Google Maps uses `GOOGLE_MAPS_API_KEY` and `GOOGLE_MAPS_MAP_ID`. Email supports Amazon SES or SMTP, and staff AI tools use the server-side `OPENAI_API_KEY`. Keep credentials in environment settings or AWS Secrets Manager. Use [`.env.example`](.env.example) as a reference for AWS-connected development.

## 7. Verify

- Open the public site and confirm the Projects Map and published results load.
- Sign in to staff admin with MFA and check that a field-only account cannot open staff admin data.
- On a test device, save a field report offline, reconnect, and confirm it syncs once.
- Approve a test report on a development database. Confirm that the map shows the selected photos and that the Success Story uses its chosen cover when published.
- Submit a test inquiry and verify it appears in the staff inbox.

Create a separate, disposable PostgreSQL database named `srca_test` and point `DATABASE_URL` to it when running the API suite.

```bash
DATABASE_URL='postgresql://YOUR_LOCAL_USER:YOUR_LOCAL_PASSWORD@localhost:5432/srca_test' npm test
```

**The test suite resets its target database.** Use a database you can safely discard and keep production database settings out of the test shell.
