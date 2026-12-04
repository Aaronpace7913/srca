// End-to-end API test. Needs a scratch PostgreSQL database (it is RESET first):
//   DATABASE_URL=postgres://postgres@localhost:5432/srca_test npm test
const assert = require('assert');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { authenticator } = require('otplib');

const env = { ...process.env };
execSync('node server/scripts/db-setup.js', { env, stdio: 'inherit' });
execSync('node -e "require(\'./server/migrate\')().then(()=>require(\'./server/db\').db.destroy())"', { env, stdio: 'inherit' }); // migrations are safe on a fresh schema
execSync('node server/scripts/create-admin.js', { env: { ...env, STAFF_EMAIL: 'admin@test.local', STAFF_NAME: 'Test Admin', STAFF_ROLE: 'admin', STAFF_PASSWORD: 'correct-horse-battery' }, stdio: 'inherit' });
execSync('node server/scripts/create-admin.js', { env: { ...env, STAFF_EMAIL: 'viewer@test.local', STAFF_NAME: 'Test Viewer', STAFF_ROLE: 'viewer', STAFF_PASSWORD: 'correct-horse-battery' }, stdio: 'inherit' });

process.env.AUTH_RATE_LIMIT = '60'; // the tests sign in many times from one address
process.env.API_RATE_LIMIT = process.env.STAFF_WRITE_LIMIT = '100000';
const app = require('../../index');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`, BASE = base;

// Tiny client that keeps the session cookie, like a browser.
function client() {
  const jar = {};
  return async (method, url, body) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const type = r.headers.get('content-type') || '';
    return { status: r.status, body: type.includes('json') ? await r.json() : await r.text() };
  };
}
const SECRETS = {}, CODES = {};
async function signIn(api, email, password = 'correct-horse-battery') {
  let r = await api('POST', '/api/auth/login', { email, password });
  assert.equal(r.status, 200); assert.equal(r.body.next, 'mfa-setup');
  r = await api('POST', '/api/auth/mfa/setup'); assert.ok(r.body.qr.startsWith('data:image/png')); SECRETS[email] = r.body.secret;
  r = await api('POST', '/api/auth/mfa', { code: authenticator.generate(r.body.secret) });
  assert.equal(r.status, 200, 'MFA code accepted');
  assert.equal(r.body.backupCodes.length, 10); CODES[email] = r.body.backupCodes;
}
const ok = m => console.log('  ✓', m);

(async () => {
  const pub = client(), admin = client(), viewer = client();

  // Public totals come from SR&C's baseline reports.
  let r = await pub('GET', '/api/public/entries');
  const sum = k => r.body.reduce((s, e) => s + (e.m[k] || 0), 0);
  assert.equal(sum('children'), 977); assert.equal(sum('wash'), 105); ok('public totals = SR&C figures (977 children, 105 WASH stations)');

  // Wrong password, then no access without MFA.
  r = await admin('POST', '/api/auth/login', { email: 'admin@test.local', password: 'nope' }); assert.equal(r.status, 401); ok('wrong password rejected');
  r = await admin('POST', '/api/auth/login', { email: 'admin@test.local', password: 'correct-horse-battery' });
  r = await admin('GET', '/api/admin/entries'); assert.equal(r.status, 401); ok('password alone is not enough (MFA required)');
  r = await admin('POST', '/api/auth/mfa', { code: '000000' }); assert.equal(r.status, 401); ok('wrong MFA code rejected');
  await signIn(admin, 'admin@test.local'); ok('admin signs in with password + authenticator code');
  await signIn(viewer, 'viewer@test.local');

  // Client acceptance test: 10 reports recorded offline (one with a photo), synced, then the same batch retried.
  const tinyJpeg = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const batch = Array.from({ length: 10 }, (_, i) => ({ cid: crypto.randomUUID(), ref: 'wash', type: 'built', date: '2026-12-01', m: { wash: 1, washPeople: 4 }, note: 'Offline test ' + (i + 1), lat: -9.5, lng: 160.1,
    ...(i === 0 ? { photos: [tinyJpeg], consentBy: 'Home owner (signed form)' } : {}) }));
  r = await admin('POST', '/api/field/entries', { entries: batch });
  assert.equal(r.body.saved.length, 10); ok('10 offline reports synced');
  r = await admin('POST', '/api/field/entries', { entries: batch });
  assert.equal(r.body.saved.length, 0); assert.equal(r.body.duplicates.length, 10); ok('retrying the same batch creates 0 duplicates');
  r = await admin('GET', '/api/admin/entries?status=pending'); assert.equal(r.body.length, 10); assert.equal(r.body[0].photos.length, 1); ok('all 10 appear in the admin review queue (photo included)');

  // Acceptance test as the current app does it: 10 reports with photos made in airplane mode. The reports
  // go first (photosPending), then each photo is sent on its own; one upload is repeated as if the
  // connection dropped. Everything arrives once.
  const realJpeg = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9])]).toString('base64');
  const air = Array.from({ length: 10 }, (_, i) => ({ form: 2, cid: crypto.randomUUID(), ref: 'wash', pillar: 'needs', type: 'served', date: '2026-12-01', m: { wash: 1, washPeople: 5, served: 5 }, note: 'Airplane ' + (i + 1), lat: -9.5, lng: 160.1,
    photosPending: 2, photoStart: 0, ...(i % 2 ? { noPeople: true } : { people: [{ name: 'Mary K.', agreed: true }] }) }));
  r = await admin('POST', '/api/field/entries', { entries: air }); assert.equal(r.body.saved.length, 10);
  for (const e of air) for (const pid of ['p0', 'p1']) { r = await admin('POST', `/api/field/entries/${e.cid}/photos`, { data: realJpeg, photoId: pid }); assert.equal(r.status, 200); }
  r = await admin('POST', `/api/field/entries/${air[0].cid}/photos`, { data: realJpeg, photoId: 'p1' }); assert.ok(r.body.duplicate);
  r = await admin('POST', '/api/field/entries', { entries: air }); assert.equal(r.body.duplicates.length, 10);
  r = await admin('GET', '/api/admin/entries?status=pending'); const mine10 = r.body.filter(e => /^Airplane /.test(e.note || ''));
  assert.equal(mine10.length, 10); assert.ok(mine10.every(e => e.photos.length === 2));
  ok('acceptance: 10 airplane-mode reports with 2 photos each arrive once; a repeated photo upload is ignored');
  r = await admin('POST', `/api/field/entries/${air[0].cid}/photos`, { data: 'data:image/jpeg;base64,' + Buffer.from('<svg>').toString('base64'), photoId: 'p9' }); assert.equal(r.status, 400);
  r = await admin('POST', '/api/field/entries', { entries: [{ form: 2, cid: crypto.randomUUID(), ref: 'wash', pillar: 'needs', type: 'visit', date: '2026-12-01', m: {}, photosPending: 1 }] });
  assert.equal(r.body.rejected.length, 1); ok('photos need each person’s consent, or “no people in these photos”; a fake image is refused');

  // Flexible report: a place we don't list yet, several activities, counts.
  r = await admin('POST', '/api/field/entries', { entries: [{ cid: crypto.randomUUID(), placeLabel: 'Tenaru village', pillar: 'needs', activities: ['visit', 'helped', 'food'], type: 'served', date: '2026-12-02', m: { served: 37 }, lat: -9.42, lng: 160.2 }] });
  assert.equal(r.body.saved.length, 1); ok('report from an unlisted village with 3 activities saved');
  r = await admin('GET', '/api/admin/entries?status=pending'); const tv = r.body.find(e => e.placeLabel === 'Tenaru village');
  assert.ok(tv && tv.pillar === 'needs' && tv.activities.length === 3 && tv.m.served === 37); ok('admin sees the village name, focus area, activities and count');

  // Conflict: two people change the same report before syncing. Nothing is lost: staff see both and choose.
  const cc = air[2].cid;
  r = await admin('GET', '/api/field/mine'); const v1 = r.body.find(e => e.cid === cc).version;
  r = await admin('POST', '/api/field/entries', { entries: [{ ...air[2], edit: true, baseVersion: v1, m: { wash: 1, washPeople: 6, served: 6 }, note: 'Airplane 3 (first fix)' }] });
  assert.equal(r.body.saved.length, 1); assert.equal((r.body.conflicts || []).length, 0);
  r = await admin('POST', '/api/field/entries', { entries: [{ ...air[2], edit: true, baseVersion: v1, m: { wash: 1, washPeople: 8, served: 8 }, note: 'Airplane 3 (second fix)' }] });
  assert.equal(r.body.conflicts.length, 1);
  r = await admin('GET', '/api/admin/entries?status=pending'); let ce = r.body.find(e => e.cid === cc);
  assert.ok(ce.conflict && ce.conflict.length === 2 && ce.conflict[0].note === 'Airplane 3 (first fix)' && ce.conflict[1].note === 'Airplane 3 (second fix)');
  r = await viewer('POST', `/api/admin/entries/${ce.id}/resolve`, { keep: String(ce.conflict[1].id) }); assert.equal(r.status, 403);
  r = await admin('POST', `/api/admin/entries/${ce.id}/resolve`, { keep: String(ce.conflict[1].id) }); assert.equal(r.status, 200);
  r = await admin('GET', '/api/admin/entries?status=pending'); ce = r.body.find(e => e.cid === cc);
  assert.ok(!ce.conflict && ce.m.washPeople === 8 && ce.note === 'Airplane 3 (second fix)');
  ok('two people change the same report: both versions kept, staff choose one, nothing lost');

  // Editing a report after it synced.
  const tvEdit = { cid: tv.cid, edit: true, placeLabel: 'Tenaru village', pillar: 'needs', activities: ['visit', 'food'], type: 'served', date: '2026-12-02', m: { served: 41, food: 12 }, note: 'Counted again', photos: [tinyJpeg], photoStart: 0, story: false, consentBy: 'Village chief' };
  r = await viewer('POST', '/api/field/entries', { entries: [tvEdit] }); assert.deepEqual(r.body.rejected, [tv.cid]); ok("someone else's report can't be edited by a viewer");
  r = await admin('POST', '/api/field/entries', { entries: [tvEdit] }); assert.deepEqual(r.body.saved, [tv.cid]);
  r = await admin('POST', '/api/field/entries', { entries: [tvEdit] }); // retry: still one photo, no duplicate report
  r = await admin('GET', '/api/admin/entries?status=pending'); const tv2 = r.body.filter(e => e.cid === tv.cid);
  assert.equal(tv2.length, 1); assert.ok(tv2[0].edited && tv2[0].m.served === 41 && tv2[0].m.food === 12 && tv2[0].activities.length === 2 && tv2[0].photos.length === 1);
  ok('the writer can edit a synced report; numbers replaced, photo added once, marked Edited');
  r = await admin('GET', '/api/field/mine'); assert.ok(r.body.some(e => e.cid === tv.cid && e.m.served === 41 && e.photoCount === 1)); ok('field app lists your own reports so you can reopen them');

  // SR&C's required field-entry rules (current app sends form: 2).
  const base = { form: 2, ref: 'cafe', pillar: 'jobs', date: '2026-12-01', lat: -9.43, lng: 159.95 };
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: crypto.randomUUID(), type: 'business', m: { employees: 6, hours: 120 } }] });
  assert.equal(r.body.rejected.length, 1); ok('business report without monthly revenue is rejected');
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: crypto.randomUUID(), type: 'business', m: { employees: 6, hours: 120, revenue: 0 } }] });
  assert.equal(r.body.saved.length, 1); ok('business report with employees, hours and revenue (0 allowed) is saved');
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: crypto.randomUUID(), type: 'served', m: {} }] });
  assert.equal(r.body.rejected.length, 1); ok('"people served" report needs the number of people');
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: crypto.randomUUID(), type: 'visit', pillar: '', m: {} }] });
  assert.equal(r.body.rejected.length, 1); ok('pillar is required');
  const noGps = crypto.randomUUID();
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: noGps, type: 'visit', lat: null, lng: null, m: {} }] });
  assert.deepEqual(r.body.rejected, [noGps]); assert.match(r.body.problems[noGps], /GPS/); ok('GPS location is required for current field reports');
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: crypto.randomUUID(), type: 'story', note: 'A story', people: [{ name: 'Mary K.', agreed: false }] }] });
  assert.equal(r.body.rejected.length, 1); ok('story is rejected unless every person shown agreed');
  const voiceCid = crypto.randomUUID();
  const voice = { ...base, cid: voiceCid, type: 'story', voice: 'data:audio/webm;base64,AAAA', people: [{ name: 'Mary K.', agreed: true }] };
  const ordinary = { ...base, cid: crypto.randomUUID(), type: 'visit' };
  const realFetch = global.fetch, previousKey = process.env.OPENAI_API_KEY;
  let transcriptionCalls = 0, unavailable = true;
  process.env.OPENAI_API_KEY = 'synthetic-test-key';
  global.fetch = async (url, options) => {
    if (url !== 'https://api.openai.com/v1/audio/transcriptions') return realFetch(url, options);
    transcriptionCalls++;
    return unavailable ? new Response(null, { status: 503 }) : Response.json({ text: 'A recorded story.' });
  };
  try {
    r = await admin('POST', '/api/field/entries', { entries: [{ ...voice, people: [] }] });
    assert.deepEqual(r.body.rejected, [voiceCid]);
    assert.equal(transcriptionCalls, 0);
    r = await admin('POST', '/api/field/entries', { entries: [voice, ordinary] });
    assert.deepEqual(r.body.retry, [voiceCid]);
    assert.deepEqual(r.body.saved, [ordinary.cid]);
    unavailable = false;
    r = await admin('POST', '/api/field/entries', { entries: [voice] });
    assert.deepEqual(r.body.saved, [voiceCid]);
    r = await admin('POST', '/api/field/entries', { entries: [voice] });
    assert.deepEqual(r.body.duplicates, [voiceCid]);
    assert.equal(transcriptionCalls, 2);
    r = await admin('GET', '/api/field/mine');
    assert.equal(r.body.find(e => e.cid === voiceCid).note, 'A recorded story.');
  } finally {
    global.fetch = realFetch;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
  ok('offline voice reports require consent, retry independently, and save the transcript once');
  const sc = crypto.randomUUID(), two = [{ name: 'Mary K.', agreed: true }, { name: 'Ben K.', agreed: true, child: true, guardian: 'Mary K.' }];
  r = await admin('POST', '/api/field/entries', { entries: [{ ...base, cid: sc, type: 'story', note: 'Mary and Ben now have clean water.', photos: Array(10).fill(tinyJpeg), people: two }] });
  assert.deepEqual(r.body.saved, [sc]);
  r = await admin('GET', '/api/admin/entries?status=pending'); const st = r.body.find(e => e.cid === sc);
  assert.equal(st.people.length, 2); assert.ok(st.people[1].child && st.people[1].guardian === 'Mary K.'); assert.ok(st.by);
  ok('consent recorded for each person shown (name + agreed, guardian for a child); recorded-by set automatically');
  assert.equal(st.photos.length, 10);
  const storyPhotoId = Number(st.photos[0].split('/').at(-1));
  const getPublicStory = async () => (await pub('GET', '/api/public/entries')).body.find(e => e.id === st.id);
  await admin('POST', `/api/admin/entries/${st.id}/review`, { decision: 'approved', mapPhotoIds: [storyPhotoId] });
  let publicStory = await getPublicStory();
  assert.equal(publicStory.postToStories, false);
  assert.equal(publicStory.note, null);
  assert.deepEqual(publicStory.photos, [`/api/public/photo/${storyPhotoId}`]);
  assert.equal((await pub('GET', st.photos[1].replace('/admin/', '/public/'))).status, 404);
  const review = `/api/admin/entries/${st.id}/review`;
  const ids = st.photos.map(url => Number(url.split('/').at(-1)));
  assert.equal((await admin('POST', review, { decision: 'approved', mapPhotoIds: ids.slice(0, 4) })).status, 400);
  assert.equal((await admin('POST', review, { decision: 'approved', postToStories: true, storyPhotoId: 2147483647 })).status, 400);
  assert.equal((await admin('POST', review, { decision: 'approved', postToStories: true, mapPhotoIds: ids.slice(1, 4), storyPhotoId })).status, 200);
  publicStory = await getPublicStory();
  assert.equal(publicStory.postToStories, true);
  assert.equal(publicStory.note, 'Mary and Ben now have clean water.');
  assert.deepEqual(publicStory.photos, ids.slice(1, 4).map(id => `/api/public/photo/${id}`));
  assert.equal(publicStory.storyPhoto, `/api/public/photo/${storyPhotoId}`);
  assert.equal((await pub('GET', publicStory.storyPhoto)).status, 200);
  assert.equal((await admin('GET', '/api/admin/entries?status=approved')).body.find(e => e.id === st.id).storyPhotoId, storyPhotoId);
  assert.equal((await admin('POST', review, { decision: 'approved', postToStories: true, mapPhotoIds: [] })).status, 200);
  publicStory = await getPublicStory();
  assert.equal(publicStory.storyPhoto, null);
  assert.equal((await pub('GET', `/api/public/photo/${storyPhotoId}`)).status, 404);
  ok('10 photos stay available to staff, with up to three on the map and a separate optional story photo');
  r = await admin('POST', `/api/admin/entries/${st.id}/review`, { decision: 'pending' }); assert.equal(r.status, 200);
  r = await admin('GET', '/api/admin/entries?status=pending'); assert.ok(r.body.some(e => e.cid === sc));
  ok('review status can be set to pending, approved or rejected, and changed later');

  // Staff admin on the live site saves everything to the database (no browser-only changes).
  r = await admin('GET', '/api/admin/consents'); assert.ok(r.body.some(c => c.who.includes('Mary K.'))); ok('Consent tab lists real consent records');
  assert.equal((await admin('POST', '/api/admin/site/board', { name: 'Direct write', role: 'Chair' })).status, 404);
  assert.equal((await admin('PUT', '/api/admin/content/mission', { body: 'Direct write', publish: true })).status, 404);
  {
  r = await pub('GET', '/api/public/site');
  assert.ok(r.body.problems.every(p => !p.featured && !p.details.prizes) && r.body.problems[0].details.cover.length === 6 && r.body.problems.length >= 5); ok('project board lists full challenge briefs');
  const postAs = (p, body, source = 1) => fetch(BASE + p, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.8.8.' + source },
    body: JSON.stringify(body),
  }).then(async x => ({ status: x.status, body: await x.json() }));
  const opportunity = { title: 'Improve shop records', why: 'Manual bookkeeping takes time.', pillar: 'jobs',
    eligibility: 'University student teams', work: 'Prototype a ledger', funding: 'Up to USD 3,000',
    requiredMilestones: 'Prototype and handoff', deadline: '2099-12-31', open: true };
  assert.equal((await viewer('POST', '/api/admin/opportunities', opportunity)).status, 403);
  assert.equal((await admin('POST', '/api/admin/opportunities', opportunity)).status, 200);
  r = await pub('GET', '/api/public/site');
  const posted = r.body.problems.find(p => p.title === opportunity.title);
  assert.ok(posted && posted.details.work === opportunity.work);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type /Page>>endobj\n%%EOF').toString('base64');
  const application = { problem: posted.id, team: 'BYU IS team', university: 'BYU', contact: 'team@byu.edu',
    pitch: 'Offline PWA', consent: true, doc: { name: 'Our response.pdf', data: 'data:application/pdf;base64,' + pdf } };
  assert.equal((await postAs('/api/public/applications', {...application, consent: false})).status, 400);
  assert.equal((await postAs('/api/public/applications', {...application, doc: {name:'x.pdf', data:'QQ=='}})).status, 400);
  assert.equal((await postAs('/api/public/applications', application)).status, 200);
  const secondTeam = {...application, team: 'Second team', contact: 'second@byu.edu'};
  assert.equal((await postAs('/api/public/applications', secondTeam, 4)).status, 200);
  assert.equal((await admin('POST', '/api/admin/opportunities', {...opportunity,id:posted.id,open:false})).status, 200);
  assert.equal((await postAs('/api/public/applications', application, 2)).status, 400);
  await require('../migrate')();
  r = await pub('GET', '/api/public/site');
  assert.ok(!r.body.problems.some(p => p.id === posted.id));
  ok('opportunities can be posted and closed, intake checks consent and documents, and closure survives startup sync');

  r = await admin('GET', '/api/admin/applications');
  const ap = r.body.find(a => a.team === application.team);
  assert.ok(ap && ap.status === 'Submitted' && ap.hasDoc && ap.docPages === 1 && !('doc_data' in ap));
  const path = '/api/admin/applications/' + ap.id;
  assert.equal((await admin('DELETE', path)).status, 409);
  assert.equal((await pub('GET', path + '/document')).status, 401);
  assert.equal((await viewer('GET', path + '/document')).status, 404);
  assert.deepEqual((await viewer('GET', '/api/admin/applications')).body, []);
  const staffList = (await admin('GET', '/api/admin/staff')).body;
  const reviewer = staffList.find(person => person.role === 'viewer');
  const score = { 'Real impact': 5, 'Local fit': 4, 'Sustainability & jobs': 4, Feasibility: 4, note: 'Strong local fit.' };
  assert.equal((await viewer('POST', path + '/score', score)).status, 404);
  assert.equal((await admin('POST', path + '/assign', {reviewer: reviewer.id})).status, 200);
  r = await viewer('GET', path + '/document'); assert.ok(String(r.body).startsWith('%PDF'));
  const award = {decision:'Approved', note:'Selected for field fit.', amount:'3000.01',
    milestones:[{name:'Prototype',due:'2099-12-31',deliverable:'Tested ledger',amount:'1000'},
      {name:'Handoff',due:'2100-01-01',deliverable:'Training and documentation',amount:'2000.01'}]};
  assert.equal((await admin('POST', path + '/decision', award)).status, 409);
  r = await viewer('POST', path + '/score', score);
  assert.equal(r.body.total, 17);
  const originalReview = (await admin('GET', '/api/admin/applications')).body.find(a => a.id === ap.id);
  const revisedScore = {...score, Feasibility: 5, note: 'Confirmed the timeline.', reviewedAt: originalReview.reviewedAt};
  r = await admin('POST', path + '/score', revisedScore);
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 18);
  assert.equal((await viewer('POST', path + '/score', revisedScore)).status, 409);
  const updatedReview = (await admin('GET', '/api/admin/applications')).body.find(a => a.id === ap.id);
  assert.equal(updatedReview.score, 18);
  assert.equal(updatedReview.note, revisedScore.note);
  assert.equal(updatedReview.reviewer, 'Test Admin');
  assert.equal((await viewer('POST', path + '/decision', award)).status, 403);
  assert.equal((await admin('POST', path + '/decision', {...award,amount:'3000.00'})).status, 400);
  assert.equal((await admin('POST', path + '/decision', award)).status, 200);
  assert.equal((await admin('POST', path + '/score', {...revisedScore, reviewedAt: updatedReview.reviewedAt})).status, 409);
  assert.deepEqual((await viewer('GET', '/api/admin/applications')).body, []);
  ok('assigned viewer can review the proposal, award decisions require admins and a balanced milestone schedule');

  const approved = (await admin('GET', '/api/admin/applications')).body.find(a => a.id === ap.id);
  const milestone = path + '/milestones/1';
  const progress = {code:approved.milestones[0].code, report:'Prototype was tested.', consent:true};
  const release = {reference:'Transfer 123'};
  assert.equal((await admin('POST', milestone + '/release', release)).status, 409);
  assert.equal((await postAs('/api/public/milestone-reports', progress, 3)).status, 200);
  assert.equal((await postAs('/api/public/milestone-reports', progress, 3)).status, 409);
  assert.equal((await admin('POST', milestone + '/revise', {note:'Add test results.'})).status, 200);
  assert.equal((await postAs('/api/public/milestone-reports', {...progress,report:'Tested with three volunteers.'}, 3)).status, 200);
  assert.equal((await admin('POST', milestone + '/approve', {note:'Deliverable accepted.'})).status, 200);
  assert.equal((await admin('POST', milestone + '/release', release)).status, 200);
  assert.equal((await admin('POST', milestone + '/release', release)).status, 409);
  const finished = (await admin('GET', '/api/admin/applications')).body.find(a => a.id === ap.id).milestones[0];
  assert.ok(finished.releasedAt && finished.approvedAt && finished.reference === release.reference && !finished.code);
  assert.equal(finished.revisions[0].report, progress.report);
  r = await pub('GET', '/api/public/site'); assert.ok(!('funded' in r.body));
  ok('team reports stay private, revisions are retained, and funding release requires report approval');

  const declined = (await admin('GET', '/api/admin/applications')).body.find(a => a.team === secondTeam.team);
  const declinedPath = '/api/admin/applications/' + declined.id;
  assert.equal((await admin('POST', declinedPath + '/score', score)).status, 200);
  assert.equal((await admin('POST', declinedPath + '/decision', {decision:'Declined',note:'Demo decision.'})).status, 200);
  assert.equal((await viewer('DELETE', path)).status, 403);
  assert.equal((await admin('DELETE', path)).status, 200);
  assert.equal((await admin('DELETE', declinedPath)).status, 200);
  assert.equal((await admin('GET', path + '/document')).status, 404);
  assert.deepEqual((await admin('GET', '/api/admin/applications')).body, []);
  const [deleted] = await require('../db').q(`SELECT
    NOT EXISTS (SELECT 1 FROM rubric_score) AND NOT EXISTS (SELECT 1 FROM milestone)
    AND NOT EXISTS (SELECT 1 FROM milestone_report_revision) AS clean`);
  assert.ok(deleted.clean);
  ok('only admins can delete decided proposals, including their rubric scores and milestone records');
  }

  r = await viewer('POST', '/api/auth/password', { current: 'wrong-password-123', next: 'a-brand-new-password' }); assert.equal(r.status, 401);
  r = await viewer('POST', '/api/auth/password', { current: 'correct-horse-battery', next: 'short' }); assert.equal(r.status, 400);
  r = await viewer('POST', '/api/auth/password', { current: 'correct-horse-battery', next: 'a-brand-new-password' }); assert.equal(r.status, 200);
  const v2 = client(); r = await v2('POST', '/api/auth/login', { email: 'viewer@test.local', password: 'a-brand-new-password' }); assert.equal(r.status, 200);
  r = await pub('POST', '/api/auth/password', { current: 'x', next: 'y'.repeat(12) }); assert.equal(r.status, 401);
  ok('staff can change their own password (needs current password; 12+ characters; not without signing in)');

  // Consent rules.
  r = await admin('POST', '/api/field/entries', { entries: [{ cid: crypto.randomUUID(), ref: 'school', type: 'story', date: '2026-12-01', note: 'A story', child: true, consentBy: 'Parent' }] });
  assert.equal(r.body.rejected.length, 1); ok('a story showing a child without a guardian name is rejected');

  // Public site doesn't change until a manager approves.
  r = await pub('GET', '/api/public/entries'); assert.equal(r.body.length, 4); ok('pending reports are not public');
  const first = (await admin('GET', '/api/admin/entries?status=pending')).body.find(e => e.photos.length);
  r = await viewer('POST', `/api/admin/entries/${first.id}/review`, { decision: 'approved' }); assert.equal(r.status, 403); ok('viewer cannot approve');
  r = await admin('POST', `/api/admin/entries/${first.id}/review`, { decision: 'approved', mapPhotoIds: [Number(first.photos[0].split('/').at(-1))] }); assert.equal(r.status, 200);
  r = await pub('GET', '/api/public/entries'); assert.equal(sum('wash'), 106); ok('after approval the public WASH total is 106');
  const photoUrl = r.body.find(e => e.id === first.id).photos[0];
  const reusablePhotoId = Number(photoUrl.split('/').at(-1));
  assert.equal((await pub('GET', '/api/admin/site-editor/photos')).status, 401);
  assert.ok((await viewer('GET', '/api/admin/site-editor/photos')).body.photos.some(photo => photo.id === reusablePhotoId));
  assert.equal((await pub('GET', '/api/public/site-photo/' + reusablePhotoId)).status, 200);
  r = await pub('GET', photoUrl); assert.equal(r.status, 200); ok('consented photo is public once approved');
  await admin('POST', `/api/admin/consent/${first.id}/withdraw`);
  r = await pub('GET', photoUrl); assert.equal(r.status, 404); ok('withdrawing consent removes the photo from the public site');
  assert.equal((await pub('GET', '/api/public/site-photo/' + reusablePhotoId)).status, 404);
  assert.ok(!(await viewer('GET', '/api/admin/site-editor/photos')).body.photos.some(photo => photo.id === reusablePhotoId));

  r = await admin('GET', '/api/admin/entries?status=all');
  assert.ok(r.body.some(e => e.id === first.id && e.status === 'approved'));
  assert.ok(r.body.some(e => e.status === 'pending') && r.body.every(e => e.type !== 'baseline'));
  ok('staff report grid includes pending and reviewed reports and excludes baseline totals');

  // Inquiry form, repeat matching, private conversation link, staff reply.
  r = await pub('POST', '/api/public/inquiries', { type: 'donor', name: 'Sam', email: 'sam@example.com', message: 'Hi', country: 'United States', pillars: ['education'], support: ['funding'], giving: 'Under $100', consent: true, newsletter: true });
  assert.ok(r.body.token); const token = r.body.token; ok('inquiry saved; private conversation link issued');
  r = await pub('POST', '/api/public/inquiries', { type: 'donor', name: 'Sam', email: 'SAM@example.com', message: 'Again', country: 'United States', pillars: ['education'], support: ['funding'], giving: 'Under $100', consent: true });
  r = await pub('POST', '/api/public/inquiries', { type: 'donor', name: 'Bot', email: 'b@x.com', message: 'x', country: 'United States', pillars: ['education'], support: ['funding'], giving: 'Under $100', consent: true, hp: 'spam', typedMs: 300 });
  r = await admin('GET', '/api/admin/inquiries'); assert.equal(r.body.filter(x => !x.spam).length, 2); assert.equal(r.body.find(x => x.email === 'sam@example.com').repeat, 2); assert.ok(r.body.find(x => x.email === 'b@x.com').spam); ok('repeat submitter matched by email; honeypot bot saved as spam, not lost');
  r = await pub('POST', '/api/public/inquiries', { type: 'donor', name: 'X', email: 'x@example.com', message: 'Hi' }); assert.equal(r.status, 429); ok('rate limit: max 3 form posts per minute');
  const qid = (await admin('GET', '/api/admin/inquiries')).body.find(i => i.thread[0].text === 'Hi').id;
  await admin('POST', `/api/admin/inquiries/${qid}/reply`, { text: 'Thanks Sam!' });
  r = await pub('GET', `/api/public/conversation/${token}`); assert.ok(r.body.thread.some(m => m.from === 'staff')); ok('donor sees the staff reply on their private link');

  // Export is admin-only and logged.
  r = await viewer('GET', '/api/admin/inquiries.csv'); assert.equal(r.status, 403);
  r = await admin('GET', '/api/admin/inquiries.csv'); assert.ok(r.body.startsWith('id,type')); ok('CSV export: admins only');
  r = await admin('GET', '/api/admin/audit'); assert.ok(r.body.some(a => a.what.startsWith('Exported inquiries'))); ok('exports and approvals are in the audit log');

  r = await pub('GET', '/index.html'); assert.equal(r.status, 200);
  r = await pub('GET', '/server/db.js'); assert.notEqual(r.status, 200); ok('website served; server code is not');

  // Weak-signal sign-in: backup codes, trusted phones, field-only accounts, admin reset.
  let p = client();
  await p('POST', '/api/auth/login', { email: 'admin@test.local', password: 'correct-horse-battery' });
  r = await p('POST', '/api/auth/mfa', { code: CODES['admin@test.local'][0].toLowerCase() }); assert.equal(r.status, 200); assert.equal(r.body.backupLeft, 9);
  ok('a paper backup code signs you in without the phone');
  p = client(); await p('POST', '/api/auth/login', { email: 'admin@test.local', password: 'correct-horse-battery' });
  r = await p('POST', '/api/auth/mfa', { code: CODES['admin@test.local'][0] }); assert.equal(r.status, 401); ok('each backup code works only once');
  const phone = client();
  await phone('POST', '/api/auth/login', { email: 'viewer@test.local', password: 'a-brand-new-password', remember: true });
  r = await phone('POST', '/api/auth/mfa', { code: authenticator.generate(SECRETS['viewer@test.local']), trust: true }); assert.equal(r.status, 200);
  await phone('POST', '/api/auth/logout');
  r = await phone('POST', '/api/auth/login', { email: 'viewer@test.local', password: 'a-brand-new-password' }); assert.equal(r.body.next, 'done');
  r = await phone('GET', '/api/admin/staff'); assert.equal(r.status, 200); ok('a trusted phone skips the code step');
  r = await phone('POST', '/api/auth/login', { email: 'viewer@test.local', password: 'wrong' }); assert.equal(r.status, 401); ok('a trusted phone still needs the password');
  r = await viewer('POST', '/api/admin/staff', { name: 'X', email: 'x1', role: 'field', password: 'long-enough-pass' }); assert.equal(r.status, 403);
  r = await admin('POST', '/api/admin/staff', { name: 'Field Officer', email: 'fo.one', role: 'field', password: 'field-pass-12345' }); assert.equal(r.status, 200); const foId = r.body.id;
  ok('only admins can add staff');
  for (const role of ['viewer', 'editor']) {
    r = await admin('POST', '/api/admin/staff', { name: `New ${role}`, email: `new.${role}`, role, password: 'role-test-pass-123' });
    assert.equal(r.status, 200);
  }
  ok('admins can create the required viewer and editor roles');
  const fo = client(); await signIn(fo, 'fo.one', 'field-pass-12345');
  r = await fo('GET', '/api/admin/entries?status=pending'); assert.equal(r.status, 403);
  r = await fo('POST', '/api/field/entries', { entries: [{ cid: crypto.randomUUID(), ref: 'wash', type: 'built', date: '2026-12-03', m: { wash: 1, washPeople: 3 }, lat: -9.5, lng: 160.1 }] }); assert.equal(r.body.saved.length, 1);
  ok('field-only account can send reports but not open Staff admin');
  r = await admin('POST', `/api/admin/staff/${foId}/reset-mfa`); assert.equal(r.status, 200);
  const fo2 = client(); r = await fo2('POST', '/api/auth/login', { email: 'fo.one', password: 'field-pass-12345' }); assert.equal(r.body.next, 'mfa-setup');
  ok('admin can reset two-step sign-in for someone who lost their phone');

  // Email sign-in and making your own account with a work email.
  const mail = require('../mail');
  r = await client()('GET', '/api/auth/signup-info'); assert.equal(r.body.open, false);
  process.env.MAIL_TRANSPORT = 'memory';
  const lastMail = () => mail.outbox[mail.outbox.length - 1];
  const codeOf = m => m.text.match(/\n {4}(\d{6})\n/)[1];
  const linkOf = m => new URL(m.text.match(/https?:\/\/\S+approve\S+/)[0]);
  let jd = client();
  r = await jd('POST', '/api/auth/signup', { name: 'John Doe', email: 'johndoe@gmail.com', password: 'a-long-password-1' }); assert.equal(r.status, 400);
  ok('sign-up refuses emails that are not @srcasolomon.org');
  r = await jd('POST', '/api/auth/signup', { name: 'John Doe', email: 'JohnDoe@srcasolomon.org', password: 'a-long-password-1' });
  assert.equal(r.status, 200); assert.equal(r.body.next, 'email'); assert.equal(lastMail().to, 'johndoe@srcasolomon.org');
  r = await jd('GET', '/api/admin/staff'); assert.equal(r.status, 401);
  r = await jd('POST', '/api/auth/mfa', { code: '000000' }); assert.equal(r.status, 401);
  r = await jd('POST', '/api/auth/mfa', { code: codeOf(lastMail()), trust: true }); assert.equal(r.status, 200);
  assert.equal(r.body.staff.role, 'field'); assert.equal(r.body.backupCodes.length, 10);
  r = await jd('POST', '/api/field/entries', { entries: [{ cid: crypto.randomUUID(), ref: 'wash', type: 'built', date: '2026-12-03', m: { wash: 1, washPeople: 2 }, lat: -9.5, lng: 160.1 }] }); assert.equal(r.body.saved.length, 1);
  ok('a new account is confirmed by the code emailed to it, and starts as field app only');
  r = await client()('POST', '/api/auth/signup', { name: 'X', email: 'johndoe@srcasolomon.org', password: 'another-long-pass' }); assert.equal(r.status, 400);
  ok('nobody can sign up again with an email that already has an account');
  await jd('POST', '/api/auth/logout');
  r = await jd('POST', '/api/auth/login', { email: 'johndoe@srcasolomon.org', password: 'a-long-password-1' }); assert.equal(r.body.next, 'done');
  ok('a trusted phone skips the email check');
  const other = client();
  r = await other('POST', '/api/auth/login', { email: 'johndoe@srcasolomon.org', password: 'a-long-password-1', remember: true });
  assert.equal(r.body.next, 'email'); assert.match(r.body.to, /^jo•+@srcasolomon\.org$/);
  const link = linkOf(lastMail());
  r = await other('POST', '/api/auth/mfa/check', {}); assert.equal(r.body.approved, false);
  const scanner = await fetch(BASE + link.pathname + link.search); assert.equal(scanner.status, 200);
  r = await other('POST', '/api/auth/mfa/check', {}); assert.equal(r.body.approved, false);
  ok('just opening the email link does not let anyone in (email scanners open links)');
  const yes = await fetch(BASE + '/api/auth/approve', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: link.searchParams.toString(), redirect: 'manual' });
  assert.equal(yes.status, 200);
  r = await other('POST', '/api/auth/mfa/check', {}); assert.equal(r.body.approved, true);
  r = await other('GET', '/api/admin/staff'); assert.equal(r.status, 403); // field-only
  r = await other('GET', '/api/auth/me'); assert.equal(r.body.staff.email, 'johndoe@srcasolomon.org');
  const again = await fetch(BASE + '/api/auth/approve', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: link.searchParams.toString() });
  assert.equal(again.status, 400);
  ok('tapping “Yes, it’s me” in the email signs in the waiting phone, and the link works once');
  // Contact form → staff inbox → ticket → email chat with the donor.
  mail.outbox.length = 0;
  const fromIp = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.' + Math.floor(Math.random() * 200) }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  r = await fromIp('/api/public/inquiries', { type: 'donor', name: 'Dana Donor', email: 'dana@srcasolomon.org', message: 'How can I sponsor school fees?', country: 'Solomon Islands', pillars: ['education'], support: ['funding'], giving: '$100–$499', consent: true, newsletter: true });
  const ttok = r.body.token, tqid = r.body.id; assert.ok(ttok);
  await new Promise(ok => setTimeout(ok, 300));
  assert.ok(mail.outbox.some(m => m.to === 'dana@srcasolomon.org' && /conversation\?c=/.test(m.text)), 'donor gets a confirmation with their private link');
  ok('the contact form emails the person their private conversation link');
  r = await pub('GET', '/api/public/conversation/' + ttok); assert.ok(r.body.thread.length === 2 && r.body.thread[1].from === 'staff' && /2 business days/.test(r.body.thread[1].text));
  r = await admin('GET', '/api/admin/inquiries'); assert.ok(r.body.find(x => x.id === tqid).thread.some(m => m.auto && m.emailed));
  ok('an automatic “we got your message” reply is saved in the conversation and emailed');
  r = await fromIp('/api/public/inquiries', { type: 'donor', name: 'Dana Donor', email: 'dana@srcasolomon.org', message: 'How can I sponsor school fees?', country: 'Solomon Islands', pillars: ['education'], support: ['funding'], giving: '$100–$499', consent: true });
  assert.ok(r.body.duplicate); ok('the same message sent twice is only saved once');
  r = await admin('POST', `/api/admin/inquiries/${tqid}/claim`, {}); assert.equal(r.status, 200);
  r = await viewer('POST', `/api/admin/inquiries/${tqid}/claim`, {}); assert.equal(r.status, 403);
  r = await admin('GET', '/api/admin/inquiries'); let iq = r.body.find(x => x.id === tqid); assert.ok(iq.owner && iq.claimed); assert.equal(iq.status, 'In conversation');
  ok('staff can take an inquiry as a ticket; everyone sees who has it');
  mail.outbox.length = 0;
  r = await admin('POST', `/api/admin/inquiries/${tqid}/reply`, { text: 'Thank you! Here is how sponsoring works.' }); assert.equal(r.body.emailed, true);
  const sent = mail.outbox.find(m => m.to === 'dana@srcasolomon.org'); assert.ok(sent && /Here is how sponsoring works/.test(sent.text) && /conversation\?c=/.test(sent.text));
  ok('a staff reply is emailed to the donor with a button to answer');
  mail.outbox.length = 0;
  r = await fromIp('/api/public/conversation/' + ttok, { text: 'Great, I would like to give $50 a month.' }); assert.equal(r.status, 200);
  await new Promise(ok => setTimeout(ok, 300));
  r = await admin('GET', '/api/admin/inquiries'); iq = r.body.find(x => x.id === tqid);
  assert.equal(iq.thread[iq.thread.length - 1].from, 'donor'); assert.ok(iq.thread.some(m => m.from === 'staff' && m.emailed));
  assert.ok(mail.outbox.some(m => m.to === 'admin@test.local' && /replied/.test(m.subject)), 'the person handling it gets an email');
  ok('the donor’s answer shows up in the staff chat and the ticket owner is emailed');
  r = await admin('POST', `/api/admin/inquiries/${tqid}/draft`, {}); assert.ok(r.body.draft.includes('Dana'));
  ok('AI draft returns a draft (template when no AI key)');
  r = await admin('POST', `/api/admin/inquiries/${tqid}/triage`, {});
  assert.ok(['donor','funder','university','business','volunteer/mentor','other'].includes(r.body.type));
  assert.ok(['low','medium','high'].includes(r.body.likelyValue));
  r = await admin('PATCH', `/api/admin/inquiries/${tqid}`, { type: r.body.type, ...(r.body.pillar ? { pillar: r.body.pillar } : {}), ...(r.body.ownerId ? { owner: r.body.ownerId } : {}), spam: r.body.spam, aiSuggestion: r.body });
  assert.equal(r.status, 200); ok('AI triage is shown for human review and the reviewed decision is logged');
  r = await admin('POST', `/api/admin/inquiries/${tqid}/release`); assert.equal(r.status, 200);
  r = await admin('PATCH', `/api/admin/inquiries/${tqid}`, { status: 'Closed' }); assert.equal(r.status, 200);
  r = await admin('GET', '/api/admin/inquiries'); assert.equal(r.body.find(x => x.id === tqid).status, 'Closed');
  r = await admin('PATCH', `/api/admin/inquiries/${tqid}`, { status: 'In conversation' }); assert.equal(r.status, 200);
  ok('staff can close and reopen a conversation');
  // Donor updates: test to yourself, then an admin sends to every donor; each email can unsubscribe.
  process.env.NEWSLETTER_GAP_MS = '1';
  r = await admin('GET', '/api/admin/newsletters'); const donors = r.body.recipients; assert.equal(donors, 2);
  r = await admin('POST', '/api/admin/newsletters/draft', { days: 90 });
  assert.ok(r.body.body.includes('Sources (approved field reports):') && r.body.sources.every(s => /report=E-\d+/.test(s.url)));
  assert.ok(!/Mary K\.|Village chief/.test(r.body.body));
  ok('donor-update draft uses approved numeric data, links every source, and excludes beneficiary consent data');
  r = await viewer('POST', '/api/admin/newsletters', { subject: 'Hi', body: 'x', expect: donors }); assert.equal(r.status, 403);
  mail.outbox.length = 0;
  r = await admin('POST', '/api/admin/newsletters/test', { subject: 'December update', body: 'Dear {first},\n\n- 10 tanks built' }); assert.equal(r.status, 200);
  assert.ok(mail.outbox.some(m => m.to === 'admin@test.local' && m.subject === '[Test] December update' && /<li>10 tanks built<\/li>/.test(m.html)));
  r = await admin('POST', '/api/admin/newsletters', { subject: 'December update', body: 'Dear {first},\n\nThank you.', expect: donors + 1 }); assert.equal(r.status, 409);
  mail.outbox.length = 0;
  r = await admin('POST', '/api/admin/newsletters', { subject: 'December update', body: 'Dear {first},\n\nThank you.', expect: donors }); assert.equal(r.status, 200);
  await new Promise(ok => setTimeout(ok, 400));
  const dana = mail.outbox.find(m => m.to === 'dana@srcasolomon.org'); assert.ok(dana && /Dear Dana/.test(dana.text));
  r = await admin('GET', '/api/admin/newsletters'); assert.ok(r.body.history[0].done && r.body.history[0].sent === donors);
  const unsub = new URL(dana.text.match(/https?:\/\/\S+unsubscribe\S+/)[0]);
  r = await pub('GET', '/api/public/unsubscribe' + unsub.search); assert.ok(/unsubscribed/.test(r.body));
  r = await admin('GET', '/api/admin/newsletters'); assert.equal(r.body.recipients, donors - 1);
  ok('donor update: test email, sent to every donor with their name, one-click unsubscribe removes them');
  delete process.env.MAIL_TRANSPORT;

  // One app, three addresses: srcasolomon.org, admin.srcasolomon.org, field.srcasolomon.org
  const http = require('http');
  const viaHost = (host, p) => new Promise((ok, bad) => http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers: { host } }, res => {
    let b = ''; res.on('data', d => b += d); res.on('end', () => ok({ status: res.statusCode, location: res.headers.location, body: b }));
  }).on('error', bad));
  let h = await viaHost('srcasolomon.org', '/admin'); assert.equal(h.status, 301); assert.equal(h.location, 'https://admin.srcasolomon.org/');
  h = await viaHost('srcasolomon.org', '/field'); assert.equal(h.location, 'https://field.srcasolomon.org/');
  h = await viaHost('admin.srcasolomon.org', '/'); assert.equal(h.status, 200); assert.match(h.body, /<title>Staff admin \| Solomon Rise &amp; Care<\/title>/); assert.match(h.body, /noindex/);
  h = await viaHost('field.srcasolomon.org', '/'); assert.equal(h.status, 200); assert.match(h.body, /rel="manifest"/);
  h = await viaHost('admin.srcasolomon.org', '/about'); assert.equal(h.location, 'https://srcasolomon.org/about');
  h = await viaHost('srcasolomon.org', '/about'); assert.match(h.body, /<title>About us \| Solomon Rise &amp; Care<\/title>/); assert.doesNotMatch(h.body, /noindex/); assert.doesNotMatch(h.body, /Prototype:/);
  h = await viaHost('srcasolomon.org', '/sitemap.xml'); assert.match(h.body, /<loc>https:\/\/srcasolomon\.org\/about<\/loc>/); assert.doesNotMatch(h.body, /admin/);
  h = await viaHost('admin.srcasolomon.org', '/robots.txt'); assert.match(h.body, /Disallow: \//);
  h = await viaHost('field.srcasolomon.org', '/manifest.json'); assert.equal(JSON.parse(h.body).start_url, '/');
  ok('each site has its own address, page titles, and search-engine settings; no prototype bar');
  r = await admin('GET', '/api/admin/staff/all'); assert.ok(r.body.find(x => x.email === 'fo.one' && x.role === 'field'));

  const editor = '/api/admin/site-editor';
  const query = require('../db').q;
  const [editorSchema] = await query("SELECT to_regclass('site_draft') AS draft, to_regclass('site_release') AS release");
  assert.deepEqual(editorSchema, { draft: null, release: null }, 'works with the existing app tables');
  await query("INSERT INTO page_version (content_key,body) VALUES ('mission','Earlier mission text')");
  const heading = 'home/section-0/div-0/h1-0/text-0/text';
  const color = 'home/section-0/div-0/h1-0/text-0/color';
  const draft = (as, revision, key, value, baseline = null) => as('PUT', editor + '/draft/mine', {
    revision, key, value, baseline, action: 'edit', label: 'Home heading',
  });
  assert.equal((await pub('GET', editor)).status, 401);
  const reviewer = (await viewer('GET', editor)).body.staffId;
  assert.equal((await draft(viewer, 0, heading, 'Viewer’s heading')).status, 200);
  assert.equal((await draft(viewer, 0, heading, 'Stale tab')).status, 409);
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], undefined);
  assert.equal((await viewer('POST', editor + '/publish/mine', { revision: 1 })).status, 403);
  assert.equal((await admin('GET', editor + '/draft/' + reviewer)).status, 404);
  assert.equal((await viewer('POST', editor + '/submit', { revision: 1 })).status, 200);
  const editorHome = (await admin('GET', editor)).body;
  assert.ok(editorHome.drafts.some(d => d.id === reviewer));
  assert.equal(editorHome.mission.history[0].text, 'Earlier mission text');
  assert.equal((await viewer('GET', '/api/admin/content/visual-site')).status, 404);
  assert.equal((await draft(admin, 0, 'navigation/home/link', 'javascript:alert(1)')).status, 400);
  assert.equal((await draft(admin, 0, heading, 'Editor’s heading')).status, 200);
  assert.equal((await draft(admin, 1, color, 'navy')).status, 200);
  assert.equal((await admin('POST', editor + '/publish/mine', { revision: 2, title: '   ' })).status, 400);
  assert.equal((await admin('POST', editor + '/publish/mine', { revision: 2, title: 'Homepage draft' })).status, 200);
  r = await admin('POST', editor + '/publish/' + reviewer, { revision: 2, title: 'Reviewed heading' });
  assert.equal(r.status, 409);
  assert.equal(r.body.review[0].current, 'Editor’s heading');
  assert.equal((await admin('PUT', editor + '/draft/' + reviewer, {
    action: 'rebase', revision: 2, key: heading, value: 'Combined heading', expected: 'Editor’s heading',
  })).status, 200);
  r = await admin('POST', editor + '/publish/' + reviewer, { revision: 3, title: '  Reviewed heading  ' });
  assert.equal(r.status, 200);
  const version = r.body.version;
  r = await pub('GET', '/api/public/site');
  assert.equal(r.body.content.values[heading], 'Combined heading');
  assert.equal(r.body.content.values[color], 'navy');
  const [release, previousRelease] = (await admin('GET', editor)).body.history;
  assert.equal(release.title, 'Reviewed heading');
  assert.equal(release.date, version.date);
  assert.ok(Number.isFinite(Date.parse(release.date)));
  assert.equal(release.author, 'Test Viewer'); assert.equal(release.publisher, 'Test Admin');
  r = await admin('POST', editor + '/restore/' + previousRelease.id, { revision: 3 });
  assert.equal(r.status, 200); assert.equal(r.body.added, 1);
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], 'Combined heading');
  const baselineReport = (await pub('GET', '/api/public/entries')).body.find(e => e.type === 'baseline' && e.m.children);
  assert.equal((await draft(admin, 4, 'result/' + baselineReport.id + '/children', 978, 977)).status, 200);
  r = await admin('POST', editor + '/publish/mine', { revision: 5, title: 'Correct school total' });
  assert.equal(r.status, 200); assert.equal(r.body.count, 2);
  assert.equal((await pub('GET', '/api/public/entries')).body.find(e => e.id === baselineReport.id).m.children, 978);
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], 'Editor’s heading');
  assert.equal((await draft(admin, 6, 'navigation/root/order', ['home', 'section-1'])).status, 400);
  const contact = { name: 'Draft Contact', role: 'Intake', email: 'contact@test.local', for: ['donor', 'other'] };
  r = await admin('POST', editor + '/records/contacts', { revision: 6, value: contact });
  assert.equal(r.status, 200);
  const recordKey = Object.keys(r.body.changes)[0];
  assert.ok(!(await pub('GET', '/api/public/site')).body.contacts.some(c => c.name === contact.name));
  assert.equal((await draft(viewer, 4, heading, 'A draft to discard', 'Editor’s heading')).status, 200);
  assert.equal((await draft(viewer, 5, color, 'green', 'navy')).status, 200);
  assert.equal((await viewer('POST', editor + '/submit', { revision: 6 })).status, 200);
  assert.equal((await viewer('POST', editor + '/discard', { revision: 6 })).status, 409);
  r = await viewer('POST', editor + '/discard', { revision: 7 });
  assert.deepEqual(r.body, { revision: 8, submitted: false, changes: {} });
  assert.deepEqual((await viewer('GET', editor + '/draft/mine')).body.changes, {});
  const inlineEdits = [
    { key: heading, value: 'Inline heading', baseline: 'Editor’s heading', action: 'edit' },
    ...Object.entries({ size: 12, bold: false, underline: true, color: '#125084' }).map(([name, value]) => ({
      key: heading.replace(/\/text$/, '/' + name), value, baseline: name === 'color' ? 'navy' : null, action: 'edit',
    })),
  ];
  r = await viewer('PUT', editor + '/draft/mine', { revision: 8, edits: [...inlineEdits.slice(0, -1),
    { ...inlineEdits.at(-1), value: 'red;background:black' }] });
  assert.equal(r.status, 400);
  assert.deepEqual((await viewer('GET', editor + '/draft/mine')).body.changes, {});
  r = await viewer('PUT', editor + '/draft/mine', { revision: 8, edits: inlineEdits });
  assert.equal(r.status, 200);
  assert.equal(r.body.revision, 9);
  for (const edit of inlineEdits) assert.equal(r.body.changes[edit.key].value, edit.value);
  const about = 'about/section-0/div-0/p-0/text-0/text';
  for (const [revision, previous, value] of [[9, 'About us', 'This also changed'], [10, 'This also changed', 'About Us']]) {
    assert.equal((await viewer('PUT', editor + '/draft/mine', {
      revision, key: about, value, previous, baseline: null, displayBase: 'About us', action: 'edit',
    })).status, 200);
  }
  const aboutReview = (await viewer('GET', editor + '/draft/mine')).body.review.find(row => row.key === about);
  assert.equal(aboutReview.previous, 'This also changed');
  assert.equal(aboutReview.displayBase, 'About us');
  assert.equal(aboutReview.base, null);
  assert.equal(aboutReview.value, 'About Us');
  assert.ok(!(await admin('GET', editor)).body.drafts.some(d => d.id === reviewer));
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], 'Editor’s heading');
  assert.equal((await admin('POST', editor + '/publish/mine', { revision: 7, title: 'Add contact' })).status, 200);
  assert.deepEqual((await pub('GET', '/api/public/site')).body.contacts.find(c => c.name === contact.name).for, contact.for);
  assert.equal((await draft(admin, 8, recordKey, null, contact)).status, 200);
  assert.equal((await admin('POST', editor + '/publish/mine', { revision: 9, title: 'Remove contact' })).status, 200);
  assert.ok(!(await pub('GET', '/api/public/site')).body.contacts.some(c => c.name === contact.name));
  assert.equal((await viewer('GET', editor)).body.namedDrafts, true);
  assert.equal((await viewer('POST', editor + '/submit', { revision: 11, title: '   ' })).status, 400);
  r = await viewer('POST', editor + '/submit', { revision: 11, title: '  Homepage revisions  ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.title, 'Homepage revisions');
  assert.equal(r.body.submitted, true);
  for (const as of [viewer, admin]) {
    const saved = (await as('GET', editor)).body.drafts.find(d => d.id === reviewer);
    assert.equal(saved.title, 'Homepage revisions');
    assert.ok(Number.isFinite(Date.parse(saved.date)));
  }
  assert.equal((await admin('GET', editor + '/draft/' + reviewer)).body.title, 'Homepage revisions');
  assert.equal((await draft(viewer, 12, heading, 'More draft edits', 'Editor’s heading')).status, 200);
  assert.equal((await viewer('GET', editor + '/draft/mine')).body.title, 'Homepage revisions');
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], 'Editor’s heading');
  const imageKey = 'home/images/slide-hero-mother/image';
  const crop = { photoId: reusablePhotoId, x: 76, y: 25, alt: 'A photo of program work' };
  assert.equal((await draft(admin, 10, imageKey, crop)).status, 409);
  assert.equal((await draft(admin, 10, imageKey, { ...crop, x: 101 })).status, 400);
  const photoReport = { ...batch[0], cid: crypto.randomUUID(), note: 'Photo library test' };
  await admin('POST', '/api/field/entries', { entries: [photoReport] });
  const libraryReport = (await admin('GET', '/api/admin/entries?status=pending')).body.find(e => e.cid === photoReport.cid);
  assert.ok(libraryReport);
  assert.equal((await admin('POST', '/api/admin/entries/' + libraryReport.id + '/review', { decision: 'approved', mapPhotoIds: [Number(libraryReport.photos[0].split('/').at(-1))] })).status, 200);
  crop.photoId = Number((await pub('GET', '/api/public/entries')).body.find(e => e.id === libraryReport.id).photos[0].split('/').at(-1));
  assert.equal((await draft(admin, 10, imageKey, crop)).status, 200);
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[imageKey], undefined);
  assert.equal((await admin('POST', editor + '/publish/mine', { revision: 11, title: 'Crop home banner' })).status, 200);
  assert.deepEqual((await pub('GET', '/api/public/site')).body.content.values[imageKey], crop);
  assert.equal((await admin('POST', '/api/admin/consent/' + libraryReport.id + '/withdraw')).status, 200);
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[imageKey], undefined);
  const websiteImage = 'website-hero-mother';
  const libraryEndpoint = editor+'/photos';
  assert.equal((await pub('GET', '/api/public/site-photo/'+websiteImage)).status, 404);
  assert.equal((await viewer('POST', libraryEndpoint+'/import-website', {})).status, 403);
  r = await admin('POST', libraryEndpoint+'/import-website', {});
  assert.equal(r.status, 200);
  assert.ok(r.body.added > 1);
  assert.equal((await admin('POST', libraryEndpoint+'/import-website', {})).body.added, 0);
  const library=(await viewer('GET', libraryEndpoint)).body.photos;
  assert.ok(library.some(photo => photo.id === websiteImage));
  assert.ok(library.some(photo => photo.id === 'website-founders'));
  assert.equal((await pub('GET', '/api/public/site-photo/'+websiteImage)).status, 200);
  const websiteCrop={...crop,photoId:websiteImage};
  const savedBefore=(await admin('GET',editor+'/draft/mine')).body;
  assert.equal((await draft(admin,savedBefore.revision,imageKey,websiteCrop,savedBefore.live.values[imageKey])).status, 200);
  assert.equal((await admin('POST', editor + '/publish/mine', {revision:savedBefore.revision+1,title:'Use library photo'})).status,200);
  assert.deepEqual((await pub('GET','/api/public/site')).body.content.values[imageKey],websiteCrop);

  const releases = (await admin('GET', editor)).body.history;
  const restore = (id, revision) => admin('POST', editor + '/restore/' + id, { revision });
  const metricKey = 'result/' + baselineReport.id + '/children';
  let revision = savedBefore.revision + 2;
  r = await restore(releases[0].id, revision);
  assert.deepEqual([r.status, r.body.added, r.body.revision], [200, 0, revision]);
  r = await restore(releases.find(v => v.title === 'Crop home banner').id, revision);
  assert.deepEqual([r.status, r.body.added, r.body.revision, r.body.skipped.length], [200, 0, revision, 1]);

  assert.equal((await draft(admin, revision++, heading, 'Keep my draft', 'Editor’s heading')).status, 200);
  r = await restore(release.id, revision++);
  assert.equal(r.status, 200);
  assert.equal(r.body.changes[heading].value, 'Keep my draft');
  assert.deepEqual(r.body.skipped, ['Home heading']);
  assert.equal(r.body.added, 2);
  assert.equal((await admin('POST', editor + '/discard', { revision: revision++ })).status, 200);

  r = await restore(release.id, revision++);
  assert.deepEqual([r.status, r.body.added, r.body.skipped], [200, 3, []]);
  const restored = (await admin('GET', editor + '/draft/mine')).body.review;
  assert.deepEqual(Object.fromEntries(restored.map(row => [row.key, [row.current, row.value, row.conflict]])), {
    [heading]: ['Editor’s heading', 'Combined heading', false],
    [metricKey]: [978, 977, false],
    [imageKey]: [websiteCrop, null, false],
  });
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], 'Editor’s heading');
  assert.equal((await admin('POST', editor + '/submit/mine', { revision: revision++, title: 'Restore reviewed homepage' })).status, 200);
  r = await admin('POST', editor + '/publish/mine', { revision, title: 'Restore reviewed homepage' });
  assert.deepEqual([r.status, r.body.count], [200, 3]);
  assert.equal((await pub('GET', '/api/public/site')).body.content.values[heading], 'Combined heading');
  assert.equal((await pub('GET', '/api/public/entries')).body.find(e => e.id === baselineReport.id).m.children, 977);

  h = await viaHost('admin.srcasolomon.org', '/site-editor');
  const previewLink = await viaHost('srcasolomon.org', '/site-editor?page=projects');
  assert.equal(previewLink.location, 'https://admin.srcasolomon.org/site-editor?page=projects');
  const { PUBLIC_PATHS } = require('../hosts');
  assert.ok(h.body.includes(JSON.stringify(PUBLIC_PATHS)), 'editor includes the public page list after minification');
  const { valid } = require('../site-content');
  for (const page of PUBLIC_PATHS) assert.ok(valid(page+'/section-0/h1-0/text-0/text', 'Heading'), page);
  assert.ok(valid('projects/challenge-u1/section-0/h1-0/text-0/text', 'Challenge heading'));
  assert.equal(h.status, 200); assert.match(h.body, /\bSITE_EDIT\s*=\s*(?:true|!0)/);
  for (const script of h.body.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(script[1]);
  ok('site editor guards drafts, resolves concurrent changes, versions releases, and corrects source results');

  let problemDraft = (await admin('GET', editor + '/draft/mine')).body;
  const newProblems = ['jobs','needs','education'].map(pillar=>({
    title: 'Editor challenge ' + pillar, why: 'Short board description.', pillar, deadline: '2099-12-31',
    featured: pillar === 'jobs', details: {
      eligibility:'University teams',work:'Build a prototype',funding:'Up to USD 500',requiredMilestones:'Prototype and handoff',
      person:'The project team',problem:'Records are hard to collect',constraints:['Works offline'],prizes:['Mentoring'],
    },
  }));
  r = await admin('POST', editor + '/records/problems', {
    revision:problemDraft.revision, value:{...newProblems[0], deadline:'2099-02-30'},
  });
  assert.deepEqual([r.status,r.body.field],[400,'deadline']);
  r = await admin('POST', editor + '/records/problems', {
    revision:problemDraft.revision, value:{...newProblems[0], title:'   '},
  });
  assert.deepEqual([r.status,r.body.field],[400,'title']);
  for (const [field,blank] of [['person',' '],['problem',''],['constraints',[]]]) {
    r = await admin('POST', editor + '/records/problems', {
      revision:problemDraft.revision,value:{...newProblems[0],details:{...newProblems[0].details,[field]:blank}},
    });
    assert.deepEqual([r.status,r.body.field],[400,field]);
  }
  for(const value of newProblems){
    r = await admin('POST', editor + '/records/problems', {revision:problemDraft.revision,value});
    assert.equal(r.status, 200);
    problemDraft = r.body;
  }
  assert.equal(Object.keys(problemDraft.changes).filter(key=>key.startsWith('record/problems/')).length, 3);
  const matchingProblems = problems => problems.filter(p=>newProblems.some(created=>p.title===created.title));
  assert.deepEqual(matchingProblems((await pub('GET','/api/public/site')).body.problems), []);
  r = await admin('POST', editor + '/publish/mine', {revision:problemDraft.revision,title:'Publish three challenges'});
  assert.deepEqual([r.status,r.body.count],[200,3]);
  await require('../migrate')();
  const liveProblems = matchingProblems((await pub('GET','/api/public/site')).body.problems);
  const { COVER, JUDGED } = require('../challenges');
  assert.equal(liveProblems.length,3);
  for(const expected of newProblems){
    const {id,...value} = liveProblems.find(p=>p.title===expected.title);
    assert.match(id,/^u\d+$/);
    assert.deepEqual(value,{...expected,details:{...expected.details,cover:COVER,judged:JUDGED}});
  }
  ok('editor draft problems stay private until published and retain their full brief across startup sync');

  const seededProblem = (await pub('GET','/api/public/site')).body.problems.find(p=>p.title==='Keep every WASH station working for years');
  const seededId = Number(seededProblem.id.slice(1));
  await query(`INSERT INTO university_application (problem_id,team_name,contact_email,pitch)
    VALUES ($1,'Existing team','existing@example.edu','Proposal to preserve')`, [seededId]);
  let removalDraft = (await admin('GET',editor+'/draft/mine')).body;
  const removalKey = 'record/problems/'+seededId;
  r = await admin('PUT',editor+'/draft/mine',{
    revision:removalDraft.revision,key:removalKey,value:null,action:'remove-problem',label:seededProblem.title,
  });
  assert.equal(r.status,200);
  removalDraft = r.body;
  assert.equal(removalDraft.changes[removalKey].base.title,seededProblem.title);
  assert.ok((await pub('GET','/api/public/site')).body.problems.some(p=>p.id===seededProblem.id));
  r = await admin('POST',editor+'/publish/mine',{revision:removalDraft.revision,title:'Close a project board challenge'});
  assert.deepEqual([r.status,r.body.count],[200,1]);
  await require('../migrate')();
  assert.ok(!(await pub('GET','/api/public/site')).body.problems.some(p=>p.id===seededProblem.id));
  const [closedProblem] = await query(`SELECT is_open, EXISTS (
    SELECT 1 FROM university_application a WHERE a.problem_id=up.problem_id) AS has_application
    FROM university_problem up WHERE problem_id=$1`, [seededId]);
  assert.deepEqual(closedProblem,{is_open:false,has_application:true});
  ok('published problem removal survives startup sync and preserves existing proposals');

    // No SESSION_SECRET is set in these tests: the app made its own and stored it once.
  const secrets = await require('../db').q(`SELECT setting_value FROM app_setting WHERE setting_key='session_secret'`);
  assert.equal(secrets.length, 1); assert.ok(secrets[0].setting_value.length >= 64);
  assert.equal(await require('../secrets').sessionSecret(), secrets[0].setting_value);
  ok('session secret made automatically, stored once in the database, reused on restart');
  const staffId = (await viewer('GET', '/api/auth/me')).body.staff.id;
  assert.equal((await viewer('GET', '/api/admin/entries')).status, 200);
  assert.equal((await admin('PATCH', '/api/admin/staff/' + staffId, { role: 'field' })).status, 200);
  assert.equal((await viewer('GET', '/api/admin/entries')).status, 403);
  assert.equal((await viewer('GET', '/api/auth/me')).body.staff.role, 'field');
  assert.equal((await admin('PATCH', '/api/admin/staff/' + staffId, { active: false })).status, 200);
  assert.equal((await viewer('GET', '/api/admin/entries')).status, 401);
  assert.equal((await viewer('GET', '/api/auth/me')).body.staff, null);
  ok('existing staff sessions use current roles and lose access when disabled');
console.log('\nAll API tests passed.');
  server.close(); process.exit(0);
})().catch(e => { console.error('✗', e); server.close(); process.exit(1); });
