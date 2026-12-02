// One app, three web addresses:
//   srcasolomon.org        - the public website (search engines index this)
//   admin.srcasolomon.org  - Staff admin
//   field.srcasolomon.org  - the field app (works offline)
// SITE_DOMAIN changes the main domain. On any other host (localhost, the Elastic Beanstalk
// address) everything stays on one host with the old /admin and /field paths.
const DOMAIN = (process.env.SITE_DOMAIN || 'srcasolomon.org').toLowerCase();
const HOSTS = { admin: `admin.${DOMAIN}`, field: `field.${DOMAIN}` };
const urls = { public: `https://${DOMAIN}`, admin: `https://${HOSTS.admin}`, field: `https://${HOSTS.field}` };

// Which site this request is for: 'public', 'admin', 'field', or null when not on our domain.
function siteOf(req) {
  const h = String(req.hostname || '').toLowerCase();
  if (h === HOSTS.admin) return 'admin';
  if (h === HOSTS.field) return 'field';
  if (h === DOMAIN || h === `www.${DOMAIN}`) return 'public';
  return null;
}

// Page titles and descriptions, so each page shows up clearly in search results.
const PAGES = {
  home: ['Solomon Rise & Care', 'Solomon Rise & Care uplifts families in the Solomon Islands through education, clean water and shelter, and job creation.'],
  about: ['About us', 'Who Solomon Rise & Care is: a Solomon Islands charity founded by Corey and Janis Lindley, run by a local team in Honiara.'],
  work: ['Our work', 'Education, clean water and shelter, and job creation: how Solomon Rise & Care helps families in the Solomon Islands.'],
  'work-education': ['Education', 'School fees and support that keep Solomon Islands children in class.'],
  'work-needs': ['Clean water & shelter', 'WASH stations, water tanks and safe homes for families in the Solomon Islands.'],
  'work-jobs': ['Job creation', 'Local jobs and new SR&C-owned businesses in the Solomon Islands.'],
  businesses: ['SR&C businesses', 'SR&C-owned business pilots: a café, farming and gardens, and the HER Project.'],
  map: ['Projects map', 'Where Solomon Rise & Care works across Honiara and Makira.'],
  accountability: ['Accountability', 'How Solomon Rise & Care uses every donation, with reports and sources.'],
  contact: ['Contact us', 'Get in touch with Solomon Rise & Care. A real person replies within 2 business days.'],
  involved: ['Get involved', 'Give, volunteer or partner with Solomon Rise & Care.'],
  projects: ['University projects', 'Student and university projects with Solomon Rise & Care.'],
  privacy: ['Privacy', 'How Solomon Rise & Care looks after your information.'],
  admin: ['Staff admin', 'Staff sign-in for Solomon Rise & Care.'],
  field: ['SR&C Field', 'Send Solomon Rise & Care field reports, even with no signal.'],
};
const PRIVATE = new Set(['admin', 'field', 'conversation', 'thanks', 'checklist']); // kept out of search engines
const PUBLIC_PATHS = Object.keys(PAGES).filter(k => !PRIVATE.has(k));

function meta(screen, site) {
  const [t, d] = PAGES[screen] || PAGES.home;
  const path = screen === 'home' || (site && screen === site) ? '/' : '/' + screen;
  const base = site === 'admin' || site === 'field' ? urls[site] : urls.public;
  return {
    pageTitle: screen === 'home' ? t : `${t} | Solomon Rise & Care`,
    pageDescription: d,
    canonical: base + path,
    noindex: PRIVATE.has(screen),
  };
}

module.exports = { DOMAIN, HOSTS, urls, siteOf, meta, PUBLIC_PATHS, PRIVATE };
