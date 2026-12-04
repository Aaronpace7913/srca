// Validation and database adapters for the visual site editor's draft/publish workflow.
const { isDeepStrictEqual: equal } = require('node:util');
const { q } = require('./db');
const { eligiblePhoto, libraryPhotoId } = require('./site-photos');
const { PUBLIC_PATHS } = require('./hosts');

const empty = { values: {} };
// Read the currently published visual overrides, optionally locking them during a publish transaction.
async function published(query = q, lock = false) {
  const [row] = await query(`SELECT live_body FROM page_content WHERE content_key='visual-site'${lock ? ' FOR UPDATE' : ''}`);
  return row ? JSON.parse(row.live_body) : empty;
}

// Key patterns define the exact visual properties and database-backed source fields editors may change.
const palette = ['ink', 'navy', 'teal', 'green', 'red'];
const pages = PUBLIC_PATHS.join('|');
const visualKey = new RegExp(`^(?:${pages}|navigation|footer)/(?:[a-z0-9_-]+/)*[a-z0-9_-]+/(text|color|size|bold|underline|order|link|image|hidden)$`);
const navItems = ['home', 'about', 'work-menu', 'businesses', 'map', 'accountability', 'contact', 'involved'];
const sourceKey = /^(?:mission\/text|place\/[a-z0-9_-]+\/(?:name|blurb|status|startDate|stage)|story\/E-\d+\/note|result\/E-\d+\/[a-zA-Z]+|(?:board|contacts|docs|spend)\/\d+\/(?:name|role|email|title|year|url|label|amount))$/;
const recordKey = /^record\/(board|contacts|docs|spend|problems)\/([1-9]\d{0,9})$/;
const problemDetails = ['eligibility','work','funding','requiredMilestones','person','problem'];
const problemLists = ['constraints','judged','prizes'];
function invalidProblemField(value, { requireBrief = false } = {}) {
  // Return the first invalid challenge field so the API can give a specific correction message.
  const text = (v, max) => typeof v === 'string' && v.length <= max;
  const list = (v, check) => Array.isArray(v) && v.length <= 15 && v.every(check);
  const details = value?.details;
  if (!['jobs','needs','education'].includes(value?.pillar)) return 'pillar';
  if (!text(value.title, 200) || !value.title.trim()) return 'title';
  if (!text(value.why, 2000) || !value.why.trim()) return 'why';
  if (requireBrief) {
    for (const key of ['person','problem']) {
      if (!text(details?.[key], 2000) || !details[key].trim()) return key;
    }
    if (!list(details?.constraints, item => text(item, 500) && !!item.trim()) || !details.constraints.length) return 'constraints';
  }
  if (value.deadline !== null) {
    if (typeof value.deadline !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value.deadline)) return 'deadline';
    const deadline = new Date(value.deadline);
    if (!Number.isFinite(+deadline) || deadline.toISOString().slice(0,10) !== value.deadline) return 'deadline';
  }
  if (typeof value.featured !== 'boolean') return 'featured';
  for (const key of problemDetails) if (!text(details?.[key], 2000)) return key;
  for (const key of ['constraints','cover','judged','prizes']) {
    const validItem = key === 'cover'
      ? item => Array.isArray(item) && item.length === 2 && text(item[0], 150) && !!item[0].trim()
          && text(item[1], 500) && !!item[1].trim()
      : item => text(item, 500) && !!item.trim();
    if (!list(details?.[key], validItem)) return key;
  }
  return null;
}
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 999999999999 && Math.round(value * 100) / 100 === value;
const link = value => /^(?:\/(?![\/\\])[^\\\s]*|#[\w-]+|https?:\/\/[^\s\\]+|mailto:[^\s]+|tel:[+\d -]+)$/.test(value);
// Accept only known keys and tightly bounded values before a draft can be stored or published.
function valid(key, value) {
  if (key.length > 280) return false;
  const record = recordKey.exec(key);
  if (record) {
    const [, kind, id] = record;
    if (Number(id) > 2147483647) return false;
    if (value === null) return true;
    if (kind === 'problems') return !invalidProblemField(value) && Object.keys(value).length === 6 && Object.keys(value.details).length === 10;
    const fields = Object.keys(lists[kind][2]);
    return value && typeof value === 'object' && Object.keys(value).length === fields.length &&
      fields.every(field => Object.hasOwn(value, field) && (field === 'for'
        ? Array.isArray(value.for) && value.for.length <= contactTypes.length && new Set(value.for).size === value.for.length &&
          value.for.every(type => contactTypes.includes(type))
        : valid(`${kind}/${id}/${field}`, value[field])));
  }
  const match = visualKey.exec(key);
  if (match) {
    if (value === null) return true;
    if (match[1] === 'image') return !!value && typeof value === 'object' && Object.keys(value).length === 4 &&
      libraryPhotoId(value.photoId) && [value.x,value.y].every(n=>Number.isInteger(n)&&n>=0&&n<=100) &&
      typeof value.alt === 'string' && !!value.alt.trim() && value.alt.length <= 240;
    if (match[1] === 'hidden') return value === true;
    if (match[1] === 'color') return typeof value === 'string' && (palette.includes(value) || /^#[0-9a-f]{6}$/i.test(value));
    if (match[1] === 'size') return Number.isInteger(value) && value >= 7 && value <= 20;
    if (match[1] === 'bold' || match[1] === 'underline') return typeof value === 'boolean';
    if (match[1] === 'order') return Array.isArray(value) && value.length <= 400 &&
      value.every(item => typeof item === 'string' && /^[a-z0-9_-]{1,100}$/.test(item)) && new Set(value).size === value.length &&
      (key !== 'navigation/root/order' || value.every(item => navItems.includes(item)));
    if (match[1] === 'link') return typeof value === 'string' && value.length <= 1000 && link(value);
    return typeof value === 'string' && value.length <= 5000;
  }
  if (!sourceKey.test(key)) return false;
  if (/^(result|story|board|contacts|docs|spend)\//.test(key)) {
    const id = Number(key.split('/')[1].replace(/^E-/, ''));
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) return false;
  }
  if (key.startsWith('result/') || key.endsWith('/amount')) return number(value);
  if (key.endsWith('/stage')) return Number.isInteger(value) && value >= 0 && value <= 3;
  if (typeof value !== 'string' || value.length > 5000) return false;
  if (key.endsWith('/url')) return value === '' || (value.length <= 1000 && /^https?:\/\/[^\s\\]+$/.test(value));
  if (key.endsWith('/email')) return value === '' || (value.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
  return !!value.trim() || /\/(status|startDate|year|role)$/.test(key);
}

// List-editor names map public field names to their normalized database tables and columns.
const lists = {
  board: ['board_member', 'board_member_id', { name: 'full_name', role: 'role' }],
  contacts: ['site_contact', 'site_contact_id', { name: 'full_name', role: 'role', email: 'email', for: 'handles' }],
  docs: ['document', 'document_id', { title: 'title', year: 'doc_year', url: 'url' }],
  spend: ['spending_line', 'spending_line_id', { label: 'label', amount: 'amount' }],
};
const contactTypes = ['donor', 'funder', 'university', 'business', 'other'];
async function reserveRecord(query, kind) {
  // Allocate a stable database identity before a newly drafted list item is published.
  const config = kind === 'problems' ? ['university_problem', 'problem_id'] : Object.hasOwn(lists, kind) && lists[kind];
  if (!config) return null;
  const [row] = await query('SELECT nextval(pg_get_serial_sequence($1,$2))::int AS id', config.slice(0, 2));
  return row.id;
}
const placeFields = { name: 'name', blurb: 'blurb', status: 'status_label', startDate: 'start_note', stage: 'stage' };
// Resolve one source key to its current value plus a writer bound to the same record type.
async function source(query, key, lock) {
  const [kind, id, field] = key.split('/');
  const suffix = lock ? ' FOR UPDATE' : '';
  if (kind === 'record' && id === 'problems') {
    const [row] = await query(`SELECT up.title, up.why, p.code AS pillar, up.deadline::text AS deadline,
      up.featured, up.details, up.is_open FROM university_problem up JOIN pillar p USING (pillar_id)
      WHERE up.problem_id=$1${lock ? ' FOR UPDATE OF up' : ''}`, [field]);
    const { is_open: open, details, ...value } = row || {};
    // Seeded challenges predate the editor and omit empty brief fields.
    const brief = Object.fromEntries([
      ...problemDetails.map(key => [key, details?.[key] ?? '']),
      ...[...problemLists, 'cover'].map(key => [key, details?.[key] ?? []]),
    ]);
    return {
      value: open ? { ...value, details: brief } : null,
      write(next) {
        if (next === null) return query('UPDATE university_problem SET is_open=FALSE, managed_by_staff=TRUE WHERE problem_id=$1', [field]);
        return query(`INSERT INTO university_problem (problem_id,title,why,pillar_id,deadline,featured,details,is_open,managed_by_staff)
          OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,(SELECT pillar_id FROM pillar WHERE code=$4),$5,$6,$7,TRUE,TRUE)
          ON CONFLICT (problem_id) DO UPDATE SET title=EXCLUDED.title, why=EXCLUDED.why, pillar_id=EXCLUDED.pillar_id,
          deadline=EXCLUDED.deadline, featured=EXCLUDED.featured, details=EXCLUDED.details, is_open=TRUE, managed_by_staff=TRUE`,
        [field,next.title,next.why,next.pillar,next.deadline,next.featured,JSON.stringify(next.details)]);
      },
    };
  }
  if (kind === 'record') {
    const [table, pk, fields] = lists[id];
    const names = Object.keys(fields);
    const columns = Object.values(fields);
    const [row] = await query(`SELECT ${names.map((name, i) => `${columns[i]} AS "${name}"`).join(',')}
      FROM ${table} WHERE ${pk}=$1${suffix}`, [field]);
    const value = row ? Object.fromEntries(names.map(name => [name, name === 'amount' ? Number(row[name]) : row[name] ?? ''])) : null;
    return {
      value,
      write(next) {
        if (next === null) return query(`DELETE FROM ${table} WHERE ${pk}=$1`, [field]);
        return query(`INSERT INTO ${table} (${pk},${columns.join(',')}) OVERRIDING SYSTEM VALUE
          VALUES ($1,${columns.map((_, i) => '$' + (i + 2)).join(',')})
          ON CONFLICT (${pk}) DO UPDATE SET ${columns.map(col => `${col}=EXCLUDED.${col}`).join(',')}`,
        [field, ...names.map(name => next[name])]);
      },
    };
  }
  if (kind === 'result' || kind === 'story') {
    const entryId = Number(id.slice(2));
    const [entry] = await query(`SELECT note, entry_type FROM field_entry WHERE entry_id=$1 AND review_status='approved'${suffix}`, [entryId]);
    if (!entry) return null;
    if (entry.entry_type === 'story') {
      const [consent] = await query(`SELECT entry_id FROM consent WHERE entry_id=$1 AND withdrawn_at IS NULL AND (NOT is_child OR guardian_name IS NOT NULL)${suffix}`, [entryId]);
      if (!consent) return null;
    }
    if (kind === 'story') return entry.entry_type === 'story' ? {
      value: entry.note ?? '',
      write: value => query('UPDATE field_entry SET note=$2 WHERE entry_id=$1', [entryId, value]),
    } : null;
    const [metric] = await query(`SELECT em.metric_id, em.value FROM entry_metric em JOIN metric m USING (metric_id)
      WHERE entry_id=$1 AND m.code=$2 AND m.is_public${lock ? ' FOR UPDATE OF em' : ''}`, [entryId, field]);
    return metric ? {
      value: Number(metric.value),
      write: value => query('UPDATE entry_metric SET value=$3 WHERE entry_id=$1 AND metric_id=$2', [entryId, metric.metric_id, value]),
    } : null;
  }
  const config = kind === 'mission' ? ['page_content', 'content_key', { text: 'live_body' }] :
    kind === 'place' ? ['place', 'code', placeFields] : lists[kind];
  if (!config) return null;
  const [table, pk, fields] = config;
  const column = fields[kind === 'mission' ? 'text' : field];
  if (!column) return null;
  const pkValue = kind === 'mission' ? 'mission' : id;
  const [row] = await query(`SELECT ${column} AS value FROM ${table} WHERE ${pk}=$1${suffix}`, [pkValue]);
  if (!row) return null;
  return {
    value: field === 'amount' || field === 'stage' ? Number(row.value) : row.value ?? '',
    write: value => query(`UPDATE ${table} SET ${column}=$2 WHERE ${pk}=$1`, [pkValue, value]),
  };
}

async function inspect(query, changes, live, lock = false) {
  // Compare every draft change with its base and current values to identify missing data and conflicts.
  const checked = [];
  for (const [key, change] of Object.entries(changes).sort(([a], [b]) => a.localeCompare(b))) {
    const visual = visualKey.test(key);
    const record = visual ? null : await source(query, key, lock);
    const current = visual ? (live.values[key] ?? null) : (record?.value ?? null);
    const unavailablePhoto = key.endsWith('/image') && change.value !== null && !await eligiblePhoto(query, change.value.photoId, lock);
    const missing = (!visual && !record) || unavailablePhoto;
    checked.push({
      key, change, current, missing, record, unavailablePhoto,
      conflict: missing || (!equal(current, change.base) && !equal(current, change.value)),
    });
  }
  return checked;
}

module.exports = { equal, published, valid, visualKey, inspect, reserveRecord, invalidProblemField };
