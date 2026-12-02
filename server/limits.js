// Rate limits that protect the whole site from floods, scraping and guessing.
// Each visitor is counted by their own IP address (Express trusts the load balancer and nginx, see
// index.js). Signed-in staff are counted by their account instead, so an office sharing one
// internet connection doesn't share one limit. Numbers can be raised with settings if ever needed.
const rateLimit = require('express-rate-limit');

const n = (name, fallback) => +process.env[name] || fallback;
const byPerson = req => (req.session && req.session.staff ? 'staff:' + req.session.staff.id : rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip);
const make = (windowMin, limit, message, key) => rateLimit({
  windowMs: windowMin * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false,
  message: { error: message }, ...(key ? { keyGenerator: key } : {}),
});

module.exports = {
  // Every API request: generous for real people, stops scripts hammering the server.
  api: make(1, n('API_RATE_LIMIT', 300), 'Too many requests. Please wait a minute and try again.', byPerson),
  // Staff changes (approve, reply, edit, score...): per person.
  staffWrites: make(1, n('STAFF_WRITE_LIMIT', 90), 'You’re going very fast. Please wait a minute and try again.', byPerson),
  // A donor's private conversation link: stops anyone guessing links.
  conversation: make(15, n('CONVERSATION_RATE_LIMIT', 60), 'Too many tries. Please wait a few minutes.'),
  // Reading a conversation: the page checks for new messages every 10 seconds while it's open.
  conversationRead: make(15, n('CONVERSATION_READ_LIMIT', 240), 'Too many tries. Please wait a few minutes.'),
  // Field app sync: phones retry by themselves, so allow plenty but not unlimited.
  field: make(1, n('FIELD_RATE_LIMIT', 60), 'Too many tries. Your reports are safe on the phone and will send soon.', byPerson),
};
