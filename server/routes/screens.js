const router = require('express').Router();

router.get(['/', '/index.html', '/home'], (req, res) => res.render('index', { screen: 'home' }));

router.get('/brand/index.html', (req, res) => res.redirect('/brand/'));
router.get('/brand/', (req, res) => {
  if (req.path === '/brand') return res.redirect('/brand/');
  res.render('screens/brand');
});

const screens = [
  'about', 'work', 'work-education', 'work-needs', 'work-jobs', 'businesses',
  'map', 'accountability', 'contact', 'involved', 'projects', 'privacy',
  'conversation', 'thanks', 'admin', 'field', 'checklist',
];

for (const screen of screens) {
  router.get('/' + screen, (req, res) => res.render('index', { screen }));
}

module.exports = router;
