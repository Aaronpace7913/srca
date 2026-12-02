// Sends staff emails (sign-in codes, new-account checks).
//
// Set these on Elastic Beanstalk (Configuration → Environment properties):
//   SMTP_HOST, SMTP_PORT (587 or 465), SMTP_USER, SMTP_PASS  - any email provider's SMTP settings
//     (Google Workspace / Zoho app password, or Amazon SES SMTP credentials)
//   MAIL_FROM   - who the email is from, e.g. "SR&C Staff <no-reply@srcasolomon.org>"
// Until SMTP_HOST is set, email sign-in stays off and staff keep using the authenticator app.
// Tests use MAIL_TRANSPORT=memory, which keeps messages in `outbox` instead of sending them.
const nodemailer = require('nodemailer');

const outbox = [];
let transport, transportKey;

const ready = () => process.env.MAIL_TRANSPORT === 'memory' || !!process.env.SMTP_HOST;

function getTransport() {
  const key = [process.env.SMTP_HOST, process.env.SMTP_PORT, process.env.SMTP_USER].join('|');
  if (!transport || key !== transportKey) {
    const port = +process.env.SMTP_PORT || 587;
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST, port, secure: port === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    });
    transportKey = key;
  }
  return transport;
}

async function send({ to, subject, text, html }) {
  if (process.env.MAIL_TRANSPORT === 'memory') {
    outbox.push({ to, subject, text, html });
    if (process.env.MAIL_LOG) console.log(`[mail to ${to}] ${subject}\n${text}`); // local testing only
    return;
  }
  if (!process.env.SMTP_HOST) throw new Error('Email is not set up.');
  const from = process.env.MAIL_FROM || `Solomon Rise & Care <${process.env.SMTP_USER || 'no-reply@srcasolomon.org'}>`;
  await getTransport().sendMail({ from, to, subject, text, html });
}

module.exports = { ready, send, outbox };
