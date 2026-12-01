// Solomon Rise & Care web server.
// One Node app serves three things: the public website, the staff admin site, and the field app's
// sync API. Keeping them in one app means one deployment, one database and one login system.
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const { sessionPool } = require('./server/db');

const app = express();
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');
app.locals.siteTitle = 'Solomon Rise & Care';
const PROD = process.env.NODE_ENV === 'production';

// Elastic Beanstalk puts a load balancer in front of the app. Trusting it lets Express see the
// real visitor IP (for rate limits) and know the original request was HTTPS (for secure cookies).
app.set('trust proxy', 1);

// Security headers. The page uses inline scripts and Google Fonts, so the content security policy
// allows exactly those and nothing else.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
    },
  },
}));
app.use(compression()); // smaller downloads matter on slow, expensive connections

// Redirect any plain-HTTP request to HTTPS (the load balancer also does this; belt and braces).
app.use((req, res, next) => {
  if (PROD && req.get('x-forwarded-proto') === 'http') return res.redirect(301, 'https://' + req.get('host') + req.originalUrl);
  next();
});

// Field reports can carry a few photos that were already shrunk to ~100 KB each on the phone.
app.use(express.json({ limit: '8mb' }));

app.get('/api/health', (req, res) => res.json({ ok: true })); // used by Beanstalk's health check (no database needed)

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
        cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 8 * 60 * 60 * 1000 }, // 8 hours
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
app.use('/api/auth', require('./server/routes/auth'));
app.use('/api/public', require('./server/routes/public'));
app.use('/api/field', require('./server/routes/field'));
app.use('/api/admin', require('./server/routes/admin'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use(require('./server/routes/screens'));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d',
  setHeaders(res, file) {
    if (path.basename(file) === 'sw.js') res.setHeader('Cache-Control', 'no-cache');
  },
}));

// Errors: log the details for us, show a plain message to the visitor.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.expose ? err.message : 'Something went wrong. Please try again.' });
});

const port = process.env.PORT || 8080; // Beanstalk's Node platform expects 8080
if (require.main === module) {
  // Set up an empty database (first deploy) before taking traffic; keep running even if the DB is briefly unreachable.
  require('./server/bootstrap')().catch(e => console.error('Database bootstrap failed:', e.message))
    .finally(() => app.listen(port, () => console.log(`SR&C running on port ${port}`)));
}
module.exports = app;
