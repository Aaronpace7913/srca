# Solomon Rise & Care (SR&C)

BYU INTEX Fall 2026 project for Solomon Rise & Care Association, a nonprofit in the Solomon Islands focused on education, clean water and shelter, and job creation.

| Site | What it does |
| --- | --- |
| [Public website](https://srcasolomon.org/) | Shows the programs, approved impact results, project locations, and success stories. Visitors can send inquiries or submit university applications. |
| [Staff admin](https://admin.srcasolomon.org/) | Staff review field reports, handle inquiries and applications, edit public content, and manage accounts according to their roles. |
| [Field app](https://field.srcasolomon.org/) | Staff record activities, counts, location, and optional media. Reports saved offline sync when the device reconnects and the user is signed in. |

One Node.js and Express app serves all three sites. EJS renders the interface, Knex connects to PostgreSQL, and `express-session` stores staff sessions in PostgreSQL through `connect-pg-simple`.

## Run locally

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

## Test

Create a separate, disposable PostgreSQL database named `srca_test` and point `DATABASE_URL` to it when running the API suite.

```bash
DATABASE_URL='postgresql://YOUR_LOCAL_USER:YOUR_LOCAL_PASSWORD@localhost:5432/srca_test' npm test
```

**The test suite resets its target database.** Use a database you can safely discard and keep production database settings out of the test shell.

## Field reporting and publication

- To install the field app, open it online first. On iPhone, use Safari’s **Share → Add to Home Screen**. On Android, use Chrome’s **Install app** or **Add to Home screen** option.
- Staff reports stay in review until approved. A reviewer can choose up to three photos for the map and separately choose whether to post a story and which photo to use as its cover. Review names, notes, photos, and coordinates before publishing.
- Staff sign-in uses MFA, and API permissions reflect the account’s current role and active status. Protect devices used for offline reporting because unsynced reports are stored on the device.

## Deployment and configuration

Changes merged to `main` feed the `srca-production-deploy` AWS CodePipeline pipeline in `us-west-2`. Check that the pipeline succeeded for the expected commit, then check the live site and the feature you changed. [The health endpoint](https://srcasolomon.org/api/health) checks that the app is responding.

Production runs on Elastic Beanstalk with RDS PostgreSQL. Google Maps uses `GOOGLE_MAPS_API_KEY` and `GOOGLE_MAPS_MAP_ID`. Email supports Amazon SES or SMTP, and staff AI tools use the server-side `OPENAI_API_KEY`. Keep credentials in environment settings or AWS Secrets Manager. Use [`.env.example`](.env.example) as a reference for AWS-connected development.

## Repository layout

| Path | Contents |
| --- | --- |
| [`index.js`](index.js) | Express entry point, routing, sessions, and middleware |
| [`views/`](views/) | EJS layout and screen partials |
| [`server/`](server/) | API routes, database access, migrations, and tests |
| [`db/`](db/) | PostgreSQL schema and baseline seed data |
| [`public/`](public/) | Images, fonts, brand assets, icons, and service worker |
| [`infra/`](infra/) | AWS provisioning and maintenance scripts |

## Contributing

Create a feature branch, test your change, and open a pull request into `main` for teammate review.

## AI disclosure

The initial prototype was generated with Claude from the INTEX requirements, the SR&C deck, and the team’s FigJam board. The team reviews, tests, and extends the implementation.
