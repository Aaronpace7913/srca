const router = require('express').Router();
const { siteOf, urls, meta, PUBLIC_PATHS } = require('../hosts');
const { publicEntries, publicSite } = require('./public');
const { adminFirstLoad } = require('./admin');
const { editorFirstLoad } = require('./site-editor');
const { minifyPage } = require('../minify-page');

// Renders the single-page app and sends it minified.
function sendPage(res, next, locals) {
  res.render('index', locals, async (err, html) => {
    if (err) return next(err);
    res.send(await minifyPage(html));
  });
}

// Public pages carry their data inside the page, so a slow phone draws them without waiting for
// more requests. If the database is slow or down, the page still loads and fetches the data itself.
async function bootData(screen) {
  if (screen === 'checklist') return null;
  try {
    const [entries, site] = await Promise.all([publicEntries(), publicSite()]);
    return { entries, site };
  } catch (e) { return null; }
}
// Safe to place inside a <script>: no '</script>' or line separators can break out of it.
const scriptJson = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const screens = [
  ...PUBLIC_PATHS.filter(screen => screen !== 'home'),
  'conversation', 'thanks', 'admin', 'field', 'checklist',
];

// Sends each address to the right site: /admin and /field on the main site move to their own
// addresses, and public pages asked for on admin. or field. go back to the main site.
function page(screen) {
  return async (req, res, next) => {
    const site = siteOf(req);
    const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    if (site === 'public' && (screen === 'admin' || screen === 'field')) return res.redirect(301, urls[screen] + '/' + q);
    if ((site === 'admin' || site === 'field') && screen !== site) {
      if (screen === 'home') screen = site; // the root of admin. / field. is that app
      else return res.redirect(301, urls.public + (screen === 'home' ? '/' : '/' + screen) + q);
    }
    // Each address sends only the code it uses, so pages load fast on slow 3G: srcasolomon.org has
    // neither the admin nor the field app code, admin. has no field app, field. has no admin.
    // Running locally (no address set) sends everything. The requirements checklist needs both.
    const adminCode = site === null || site === 'admin' || screen === 'checklist';
    const fieldCode = site === null || site === 'field' || screen === 'checklist';
    const boot = scriptJson(await bootData(screen));
    // Signed-in staff opening Staff admin get its first screen's data in the page too.
    let adminData = null;
    if (screen === 'admin') try { adminData = scriptJson(await adminFirstLoad(req)); } catch (e) { adminData = null; }
    // Who is signed in, so the page doesn't have to ask (same answer as GET /api/auth/me). Left out when
    // new backup codes are waiting to be shown; the page then asks the API, which shows them once.
    const me = req.session && !req.session.showCodes ? scriptJson({ staff: req.session.mfaPassed ? req.session.staff : null }) : null;
    res.set('Cache-Control', 'private, no-cache'); // the page can carry the signed-in name: never share it between people
    sendPage(res, next, { screen, site, siteUrls: site ? urls : null, adminCode, fieldCode, boot, me, adminData, publicPages: PUBLIC_PATHS, ...meta(screen, site) });
  };
}

router.get(['/', '/index.html', '/home'], (req, res, next) => page('home')(req, res, next));
router.get('/site-editor', (req, res, next) => {
  const site = siteOf(req);
  if (site === 'public' || site === 'field') return res.redirect(urls.admin + req.originalUrl);
  res.set('Cache-Control', 'no-store');
  // Edit Mode opens with the public data and the person's own draft already in the page.
  Promise.all([bootData('home'), editorFirstLoad(req).catch(() => null)]).then(([boot, editorData]) => {
    const me = req.session && !req.session.showCodes ? scriptJson({ staff: req.session.mfaPassed ? req.session.staff : null }) : null;
    sendPage(res, next, { screen: 'admin', site, siteUrls: site ? urls : null, adminCode: true, fieldCode: site === null, publicPages: PUBLIC_PATHS, ...meta('admin', site), siteEditor: true,
      boot: scriptJson(boot), me, editorData: editorData ? scriptJson(editorData) : null });
  }, next);
});
for (const screen of screens) router.get('/' + screen, (req, res, next) => page(screen)(req, res, next));

router.get('/brand/index.html', (req, res) => res.redirect('/brand/'));
router.get('/brand/', (req, res) => {
  if (req.path === '/brand') return res.redirect('/brand/');
  res.render('screens/brand');
});

// Search engines: index the public pages only.
router.get('/robots.txt', (req, res) => {
  const site = siteOf(req);
  res.type('text/plain').send(site === 'admin' || site === 'field'
    ? 'User-agent: *\nDisallow: /\n'
    : `User-agent: *\nDisallow: /api/\nDisallow: /admin\nDisallow: /field\nDisallow: /conversation\nDisallow: /thanks\nDisallow: /checklist\nSitemap: ${urls.public}/sitemap.xml\n`);
});
router.get('/sitemap.xml', (req, res) => {
  const site = siteOf(req);
  if (site === 'admin' || site === 'field') return res.status(404).end();
  const base = site ? urls.public : `${req.protocol}://${req.get('host')}`;
  const locs = PUBLIC_PATHS.map(p => `<url><loc>${base}${p === 'home' ? '/' : '/' + p}</loc></url>`).join('');
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`);
});

// The field app's install details: on field.srcasolomon.org it opens at "/".
router.get('/manifest.json', (req, res) => {
  const field = siteOf(req) === 'field';
  res.json({
    name: 'SR&C Field', short_name: 'SR&C Field', description: 'Record Solomon Rise & Care field reports, even with no signal.',
    start_url: field ? '/' : '/field', scope: '/', display: 'standalone', background_color: '#ffffff', theme_color: '#0a3a66',
    icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
  });
});

module.exports = router;
