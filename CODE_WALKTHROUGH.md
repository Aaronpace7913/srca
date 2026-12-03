# How Our SR&C App Works

This is the explanation I would use if somebody asked us to walk through the project. The short
version is that one Node/Express app serves three related experiences: the public website, the staff
admin area, and the field reporting app. They all use the same PostgreSQL database, login system,
and API, which keeps the data consistent.

## The Big Picture

1. A browser asks for a page or sends data to an API endpoint.
2. `index.js` receives the request and runs the shared security, session, and rate-limit checks.
3. One of the route files handles the request.
4. The route validates the input and reads or writes PostgreSQL through `server/db.js`.
5. The server returns JSON to the browser, and the EJS/JavaScript screen updates what the user sees.

The app is split this way on purpose. The browser handles the interface, the server decides what a
person is allowed to do, and PostgreSQL is the permanent source of truth. We never trust a hidden
button or a browser-only check as security because somebody can call an API without using our page.

## Where to Start in the Code

- `index.js` is the front door. It creates Express, adds security headers, parses requests, loads
  sessions, attaches rate limits, and connects each URL group to its route file.
- `server/routes/` contains the actual API behavior.
- `server/db.js` creates the PostgreSQL connections and gives the rest of the app the `q` query
  helper and the `tx` transaction helper.
- `views/index.ejs` contains the shared browser application. Files in `views/screens/` add the
  individual screens.
- `db/schema.sql` is the starting database structure. `server/migrate.js` safely adds newer changes
  to an existing database.

## What Happens When the Server Starts

`index.js` first decides whether we are running locally or in production. It refuses unsafe local
database settings because accidentally connecting class work to the live database would be a major
problem. It then configures Helmet security headers, compression, HTTPS redirects, request-size
limits, sessions, rate limits, and routes.

In a deployed environment, `server/bootstrap.js` checks whether the database is empty. If it is, it
loads `db/schema.sql` and `db/seed.sql`. It runs the idempotent migrations either way. Idempotent
means the same migration can run again without duplicating the change or breaking the database.

The health endpoint does not need the database. That choice lets the hosting platform see that the
Node process is alive even during a temporary database problem.

## Database Connections and Transactions

`server/db.js` supports the class development URL and the AWS/RDS configuration. In AWS, the
password can come from Secrets Manager instead of being stored in the code. The secret is cached
for a few minutes so we do not make an AWS request for every database connection.

The `q(sql, params)` helper runs a normal query. Values are passed separately from SQL, such as
`$1`, so user input does not become executable SQL. The `tx(work)` helper creates a transaction.
A transaction is important when one action changes several tables: either every change succeeds or
PostgreSQL rolls all of them back.

## Login, Sessions, and Roles

Passwords are hashed with bcrypt. We compare hashes; we never store or recover the original
password. After the password step, staff complete a second check with email, an authenticator, or a
one-time backup code. A trusted device can skip that second step later because it holds a random
token; only the token's hash is saved in the database.

The browser receives a session cookie, but the real session data is stored in PostgreSQL. The cookie
is `httpOnly`, so page JavaScript cannot read it. In production it is also `secure`, so it only travels
over HTTPS. Every protected route checks the server-side session and role again.

The role order is:

- `field`: can use field reporting only.
- `viewer`: can view staff information and prepare website drafts.
- `editor`: can review reports, reply to inquiries, and publish site changes.
- `admin`: can also manage accounts and perform the highest-risk actions.

## Field Reports and Offline Sync

The field app saves a report on the phone before it tries the network. That matters in the Solomon
Islands because a phone may lose signal while somebody is working. When the connection returns, the
app sends anything still marked unsent.

Each report gets a client-generated ID. If a request times out after reaching the server, the phone
may retry it. The same ID lets the server recognize the retry instead of creating a duplicate report.
Photos are reduced on the phone to save data. Staff later review the report and decide which results,
stories, and photos are allowed to become public.

Location can come from the phone GPS or be marked approximate. Consent is recorded for people shown
in a photo or story, and a child needs a guardian name. Those rules are checked on the server, not
just displayed in the form.

## Public Results and Accountability

The public website does not display every field report. It uses approved reports, public metrics,
and publication choices. This is why a public total can be traced back to the approved entries that
make it up. The accountability screen shows that connection instead of presenting unexplained
numbers.

Public stories and reusable photos require valid consent. Withdrawing consent makes the content
ineligible. This is also why the site editor's photo library cannot simply show every uploaded file.

## Inquiries and Donor Conversations

A public visitor sends the contact form to `server/routes/public.js`. The server validates the data,
creates the inquiry and first message, and returns a private conversation token. Email contains a
link with that token.

The donor does not need a staff account. Possession of the long, random private token identifies the
one conversation they may see. Staff use their normal authenticated admin session to reply. Messages
are saved before email delivery is attempted, so an email problem does not erase the conversation.

## How the Website Editor Works

The editor reuses the actual public pages. That gives staff a real preview instead of a separate form
that might not match the final layout.

An edit is stored as a small draft object with three important pieces:

- the content key, which identifies the exact text, image, or record;
- the base value, which is what the author saw before editing;
- the new value, which is what the author wants to publish.

Saving a draft does not change the live site. A viewer submits it, and an editor or admin publishes
it. During publishing, the server locks the publication state and compares every base value with the
current live value. If somebody else changed the same content, it reports a conflict rather than
silently overwriting newer work. The final writes and release history are one database transaction.

Restoring an older release creates another draft instead of directly changing the site. That keeps
the normal review and conflict checks in place. Image edits also save alt text and crop percentages.
Percentages work at different screen sizes better than fixed pixel positions.

## Security Choices We Should Be Able to Explain

- Helmet sends browser security headers and a Content Security Policy.
- Production HTTP requests redirect to HTTPS.
- Parameterized database queries reduce SQL injection risk.
- `clean()` trims and limits text, but route-specific validation still checks meaning and format.
- Rate limits slow password guessing, form spam, and API flooding.
- Generic login errors do not reveal whether an email address has an account.
- Role checks happen on API routes, where they cannot be bypassed by changing browser HTML.
- Secrets and passwords are not committed to the repository.
- Audit records show who performed important staff actions.
- Request-size limits prevent unexpectedly large uploads from using all server memory.
- Public photos and stories are filtered through approval and consent rules.

## Why We Used These Technologies

Express fits a server-rendered JavaScript project and lets the three parts of the product share one
backend. EJS lets us generate the initial HTML while still using browser JavaScript for interactive
screens. PostgreSQL gives us relationships, constraints, transactions, and durable sessions. Knex
manages the connection while the project keeps SQL visible, which makes the data logic easier for us
to explain.

The service worker caches the field app shell so the main interface can open without a connection.
It uses a network-first approach for normal requests: use a fresh response when possible, update the
cache, and fall back to the saved copy when the network fails.

## Questions We Might Get Asked

**Why do we check permissions on the server if the UI already hides buttons?**  The browser belongs
to the user and can be changed. The API is the real security boundary.

**Why use a transaction?**  A report, release, or other multi-table action should not be half saved.
The transaction commits everything together or rolls everything back.

**How do offline retries avoid duplicates?**  The phone reuses the same client ID, and the server
treats that ID as the identity of the report.

**How do we prevent two website editors from overwriting each other?**  Every draft remembers its
base value. Publish compares that base with the current live value and stops on a conflict.

**Why store sessions in PostgreSQL?**  They survive a Node restart and work if more than one server
instance is running behind the load balancer.

**Where is validation done?**  The browser gives quick feedback, but the route validates again
because direct API requests can bypass browser validation. Database constraints are the final layer.

**What is the difference between authentication and authorization?**  Authentication proves who a
person is during sign-in. Authorization checks whether that signed-in role can perform an action.

**What would we improve next?**  We would add more automated tests around conflicts, consent
withdrawal, offline retries, and role boundaries; split the largest browser files into smaller
modules; and add structured production monitoring for email, sync, and database failures.
