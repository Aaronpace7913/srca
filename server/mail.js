// Sends staff emails (sign-in codes, new-account checks).
//
// Two ways to send, set on Elastic Beanstalk (Configuration → Environment properties):
//  A. Amazon SES (what SR&C uses): MAIL_TRANSPORT=ses, MAIL_FROM=no-reply@srcasolomon.org.
//     No password: the server's AWS role needs permission for ses:SendEmail. SES_REGION is
//     optional (defaults to AWS_REGION). The srcasolomon.org domain must be verified in SES.
//  B. Any SMTP provider: SMTP_HOST, SMTP_PORT (587 or 465), SMTP_USER, SMTP_PASS, MAIL_FROM.
// Until one of these is set, email sign-in stays off and staff keep using the authenticator app.
// Tests use MAIL_TRANSPORT=memory, which keeps messages in `outbox` instead of sending them.
const nodemailer = require('nodemailer');

const outbox = [];
let transport, transportKey;

const ready = () => ['memory', 'ses'].includes(process.env.MAIL_TRANSPORT) || !!process.env.SMTP_HOST;

let ses;
async function sendSes({ to, subject, text, html }) {
  // Use the AWS SDK transport so deployed instances authenticate through their IAM role.
  if (!ses) {
    const { SESv2Client } = require('@aws-sdk/client-sesv2');
    ses = new SESv2Client({ region: process.env.SES_REGION || process.env.AWS_REGION || 'us-west-2' });
  }
  const { SendEmailCommand } = require('@aws-sdk/client-sesv2');
  const from = process.env.MAIL_FROM || 'Solomon Rise & Care <no-reply@srcasolomon.org>';
  await ses.send(new SendEmailCommand({
    FromEmailAddress: from,
    Destination: { ToAddresses: [to] },
    Content: { Simple: { Subject: { Data: subject, Charset: 'UTF-8' }, Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } } } },
  }));
}

function getTransport() {
  // Lazily create and reuse the selected memory, SES, or SMTP transport.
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
  // Refuse silently when mail is unconfigured; callers can keep the underlying workflow successful.
  if (process.env.MAIL_TRANSPORT === 'memory') {
    outbox.push({ to, subject, text, html });
    if (process.env.MAIL_LOG) console.log(`[mail to ${to}] ${subject}\n${text}`); // local testing only
    return;
  }
  if (process.env.MAIL_TRANSPORT === 'ses') return sendSes({ to, subject, text, html });
  if (!process.env.SMTP_HOST) throw new Error('Email is not set up.');
  const from = process.env.MAIL_FROM || `Solomon Rise & Care <${process.env.SMTP_USER || 'no-reply@srcasolomon.org'}>`;
  await getTransport().sendMail({ from, to, subject, text, html });
}

module.exports = { ready, send, outbox };
