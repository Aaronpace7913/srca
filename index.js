// Solomon Rise & Care web server.
// One Node app serves three things: the public website, the staff admin site, and the field app's
// sync API. Keeping them in one app means one deployment, one database and one login system.
const path = require('path');
const { existsSync } = require('fs');
const PROD = process.env.NODE_ENV === 'production';
const { siteOf, urls: hostUrls, DOMAIN: SITE_DOMAIN } = require('./server/hosts');
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || (PROD && !process.env.ALLOW_ANY_HOST ? SITE_DOMAIN : undefined);
const localStart = require.main === module && !PROD;
const scratchStart = localStart && process.env.SRCA_LOCAL_DATABASE === '1';

// We make the local database choice explicit. Otherwise a normal class test could accidentally
// use the AWS database, so development mode needs its own DATABASE_URL and no AWS DB settings.
if (scratchStart && (!process.env.DATABASE_URL || process.env.DB_HOST || process.env.DB_SECRET_ARN)) {
  console.error('Set DATABASE_URL for the development database and clear DB_HOST and DB_SECRET_ARN.');
  process.exit(1);
}
if (localStart && !scratchStart) {
  // This path is for someone intentionally connecting to AWS from their computer. Check every
  // required setting before we open a connection so a missing value fails clearly at startup.
  const envFile = path.join(__dirname, '.env.aws');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  if (process.env.NODE_ENV === 'production') {
    console.error('Remove NODE_ENV=production from .env.aws for local startup.');
    process.exit(1);
  }
  const required = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_SECRET_ARN', 'DB_SSL_CA_FILE'];
  const missing = required.filter(key => !process.env[key]);
  if (!process.env.AWS_REGION && !process.env.AWS_DEFAULT_REGION) missing.push('AWS_REGION');
  if (missing.length) {
    console.error(`Configure .env.aws for the live AWS database. Missing: ${missing.join(', ')}`);
    process.exit(1);
  }
}

const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const { db, q, sessionPool } = require('./server/db');
const googleMaps = require('./server/google-maps');

const app = express();
// EJS makes the HTML we send first; the browser script inside the view then handles navigation
// and updates without needing a separate HTML file for every screen.
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');
app.locals.siteTitle = 'Solomon Rise & Care';

// Elastic Beanstalk puts a load balancer in front of the app. Trusting it lets Express see the
// real visitor IP (for rate limits) and know the original request was HTTPS (for secure cookies).
// On Elastic Beanstalk a request passes the load balancer and then nginx, so trust 2 hops to read
// each visitor's own address. With 1, everyone looked like the load balancer and shared one
// sign-in rate limit, so a few wrong codes from one person locked everybody out.
app.set('trust proxy', +process.env.TRUST_PROXY_HOPS || (process.env.NODE_ENV === 'production' ? 2 : 1));

// Allow Maps resources only when the browser integration is configured.
const mapsHosts = googleMaps ? ['https://maps.googleapis.com', 'https://maps.gstatic.com', 'https://mapsresources-pa.googleapis.com'] : [];
app.use(helmet({
  // Google validates website-restricted browser keys against the referring origin.
  referrerPolicy: { policy: googleMaps ? 'strict-origin' : 'no-referrer' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", ...mapsHosts],
      styleSrc: ["'self'", "'unsafe-inline'", ...(googleMaps ? ['https://fonts.googleapis.com'] : [])],
      fontSrc: ["'self'", ...(googleMaps ? ['https://fonts.gstatic.com'] : [])],
      imgSrc: ["'self'", 'data:', 'blob:', ...mapsHosts, ...(googleMaps ? ['https://*.google.com', 'https://*.googleusercontent.com'] : [])],
      mediaSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", ...mapsHosts, ...(googleMaps ? ['https://csi.gstatic.com', 'https://*.google.com', 'data:', 'blob:'] : [])],
      ...(googleMaps ? { workerSrc: ["'self'", 'blob:'], frameSrc: ['https://maps.google.com', 'https://www.google.com'] } : {}),
      upgradeInsecureRequests: PROD ? [] : null,
    },
  },
  strictTransportSecurity: PROD,
}));
app.use(compression()); // smaller downloads matter on slow, expensive connections

// Redirect any plain-HTTP request to HTTPS (the load balancer also does this; belt and braces).
app.use((req, res, next) => {
  if (PROD && req.get('x-forwarded-proto') === 'http') return res.redirect(301, 'https://' + req.get('host') + req.originalUrl);
  next();
});

// Request size limits: field reports carry a few photos already shrunk to ~100 KB each on the phone,
// and university teams upload a 1-2 page document. Everything else is small, so anything larger is refused.
// Express checks these in order, so the special upload routes get their larger limit first.
app.use('/api/field', express.json({ limit: '8mb' }));
app.use('/api/public/applications', express.json({ limit: '6mb' }));
app.use('/api/admin/site-editor', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '200kb' }));

app.get('/api/health', (req, res) => res.json({ ok: true })); // used by Beanstalk's health check (no database needed)
// In production, send any other address (such as the raw Elastic Beanstalk one) to srcasolomon.org,
// so sign-in cookies, links and search results all use the real web addresses.
app.use((req, res, next) => {
  if (!PROD || process.env.ALLOW_ANY_HOST || siteOf(req)) return next();
  res.redirect(301, hostUrls.public + req.originalUrl);
});

// Login sessions are stored in PostgreSQL so they survive restarts and work across
// several servers behind the load balancer.
// The cookie-signing secret comes from the SESSION_SECRET setting if there is one. Otherwise the app
// makes a long random secret the first time it starts and keeps it in the database (app_setting),
// so every server shares it and nobody has to create or paste one by hand.
let sessionMiddleware, sessionLoading;
function loadSession() {
  if (!sessionLoading) {
    sessionLoading = require('./server/secrets').sessionSecret().then(secret => {
      sessionMiddleware = session({
        store: new PgSession({ pool: sessionPool, tableName: 'session' }),
        name: 'srca.sid',
        secret,
        resave: false,
        saveUninitialized: false,
        rolling: true, // each visit pushes the expiry back, so people who use the app stay signed in
        // Shared by srcasolomon.org, admin. and field., so signing in once works on all three.
        cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 8 * 60 * 60 * 1000, domain: COOKIE_DOMAIN }, // 8 hours unless "keep me signed in"
      });
    }).catch(err => { sessionLoading = null; throw err; }); // try again on the next request
  }
  return sessionLoading;
}
app.use((req, res, next) => {
  if (sessionMiddleware) return sessionMiddleware(req, res, next);
  loadSession().then(() => sessionMiddleware(req, res, next), err => {
    console.error('Session setup failed:', err.message);
    res.status(503).json({ error: 'The database is not reachable right now. Please try again in a minute.' });
  });
});

// ---------- API ----------
// Rate limits for the whole API (see server/limits.js), on top of the tighter limits on sign-in and forms.
const limits = require('./server/limits');
app.use('/api', limits.api);
// Staff permissions can change while a browser still holds a valid session.
// We look up the account on each API request so disabling a user or changing a role takes effect
// without waiting for that person's cookie to expire.
app.use('/api', (req, res, next) => {
  const staff = req.session.staff;
  if (!staff) return next();
  q('SELECT role FROM staff_user WHERE staff_id=$1 AND is_active', [staff.id]).then(([current]) => {
    if (!current) return req.session.regenerate(next);
    if (staff.role !== current.role) req.session.staff = { ...staff, role: current.role };
    next();
  }).catch(next);
});

app.use('/api/field', (req, res, next) => (req.method === 'GET' ? next() : limits.field(req, res, next)));
app.use('/api/admin', (req, res, next) => (req.method === 'GET' ? next() : limits.staffWrites(req, res, next)));
app.use('/api/auth', require('./server/routes/auth'));
// Each route file owns one part of the product. The specific site-editor route must come before
// the broader /api/admin route so its requests reach the right handler.
app.use('/api/public', require('./server/routes/public'));
app.use('/api/field', require('./server/routes/field'));
app.use('/api/admin/site-editor', require('./server/routes/site-editor'));
app.use('/api/admin', require('./server/routes/admin'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use(require('./server/routes/screens'));
// Static assets are the files the browser needs directly, such as images, fonts, and the offline
// service worker. The worker itself is never cached for a week because browsers need updates.
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d',
  setHeaders(res, file) {
    if (path.basename(file) === 'sw.js') res.setHeader('Cache-Control', 'no-cache');
  },
}));

// Unknown addresses get a friendly page with a way back, instead of a bare "Cannot GET".
app.use((req, res) => res.status(404).type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found - Solomon Rise &amp; Care</title>
<body style="font-family:system-ui,Arial,sans-serif;max-width:520px;margin:70px auto;padding:0 20px;color:#1d2b36;line-height:1.55"><img src="/brand/logo/svg/srca-icon-color.svg" alt="" width="56" height="56">
<h1 style="color:#1a5e7a;font-family:Georgia,serif">We can’t find that page</h1><p>The link may be old or mistyped.</p><p><a href="/" style="color:#c8323e;font-weight:700">Go to the home page</a> · <a href="/contact" style="color:#c8323e;font-weight:700">Contact us</a></p></body></html>`));

// Errors: log the details for us, show a plain message to the visitor.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.expose ? err.message : 'Something went wrong. Please try again.' });
});

const port = process.env.PORT || 8080; // Beanstalk's Node platform expects 8080
if (require.main === module) {
  // When tests import this file, they get the configured app without opening a listening port.
  // Running `node index.js` starts the database checks and then the actual web server.
  const listen = () => {
    if (localStart) return app.listen(port, 'localhost', () => console.log(`SR&C running at http://localhost:${port} using the ${scratchStart ? 'development' : 'configured AWS'} database`));
    return app.listen(port, () => console.log(`SR&C running on port ${port}`));
  };
  // Verify access before listening locally. Only the deployed app runs bootstrap/migrations.
  const ready = localStart && !scratchStart ? q('SELECT 1 FROM public.place LIMIT 0') : require('./server/bootstrap')();
  ready.then(listen, async error => {
    console.error('Database startup failed:', error.message);
    // Keep the deployed health endpoint available during transient database outages.
    if (PROD) return listen();
    console.error('Check your AWS sign-in, .env.aws settings, and network access to RDS (VPN or tunnel).');
    await Promise.allSettled([db.destroy(), sessionPool.end()]);
    process.exitCode = 1;
  });
}
module.exports = app;
