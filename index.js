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

// Login sessions are stored in PostgreSQL so they survive restarts and work across
// several servers behind the load balancer.
app.use(session({
  store: new PgSession({ pool: sessionPool, tableName: 'session' }),
  name: 'srca.sid',
  secret: process.env.SESSION_SECRET || 'dev-only-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 8 * 60 * 60 * 1000 }, // 8 hours
}));

// ---------- API ----------
app.get('/api/health', (req, res) => res.json({ ok: true })); // used by Beanstalk's health check
app.use('/api/auth', require('./server/routes/auth'));
app.use('/api/public', require('./server/routes/public'));
app.use('/api/field', require('./server/routes/field'));
app.use('/api/admin', require('./server/routes/admin'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- website ----------
// Only these files and folders are public. The server code and database scripts are never served.
const root = __dirname;
const pub = ['sw.js', 'manifest.json', 'favicon.ico', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];
pub.forEach(f => app.get('/' + f, (req, res) => res.sendFile(path.join(root, f), { maxAge: f === 'sw.js' ? 0 : '7d' })));
app.use('/img', express.static(path.join(root, 'img'), { maxAge: '30d' }));
app.use('/fonts', express.static(path.join(root, 'fonts'), { maxAge: '365d', immutable: true }));
app.use('/brand', express.static(path.join(root, 'brand'), { maxAge: '7d', index: 'index.html' }));
app.get(['/', '/index.html'], (req, res) => res.render('index'));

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
