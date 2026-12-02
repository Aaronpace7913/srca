// Emails about inquiries: the donor's copy of each staff reply (with a link to answer), and a
// heads-up to staff when a donor writes. Sending never blocks saving: if an email fails, the
// message is still saved and the error is shown next to it in Staff admin.
const mail = require('./mail');
const { q } = require('./db');
const { urls } = require('./hosts');

const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const para = t => esc(t).split(/\n{2,}/).map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
const convLink = token => `${urls.public}/conversation?c=${encodeURIComponent(token)}`;
const shell = inner => `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.55;color:#1d2b36;max-width:560px">${inner}
<p style="color:#5b6b75;font-size:13px;margin-top:28px">Solomon Rise &amp; Care · Honiara, Solomon Islands · srcasolomon.org</p></div>`;
const button = (href, label) => `<p style="margin:22px 0"><a href="${esc(href)}" style="display:inline-block;background:#c8323e;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:24px">${label}</a></p>`;

// The automatic reply saved in every new conversation (and sent by email below).
const autoReplyText = name => `Hi ${String(name || '').split(' ')[0] || 'there'}, thank you for contacting Solomon Rise & Care. Your message reached us, and a real person from our team will reply within 2 business days. You can read our reply and write back here any time.`;

// "We got your message" to the person who used the contact form: a button that opens their private
// conversation, and the same link written out in case the button doesn't show.
async function inquiryReceived({ to, name, token }) {
  const first = String(name || '').split(' ')[0] || 'there', link = convLink(token);
  await mail.send({
    to, subject: 'We got your message - Solomon Rise & Care',
    text: `Hi ${first},\n\nThank you for contacting Solomon Rise & Care. A real person will reply within 2 business days.\n\nOpen your private conversation to read our reply and write back any time:\n${link}\n\nSolomon Rise & Care`,
    html: shell(`<p>Hi ${esc(first)},</p><p>Thank you for contacting Solomon Rise &amp; Care. A real person will reply within 2 business days.</p>${button(link, 'Open my conversation')}<p style="color:#5b6b75;font-size:14px">Or copy this private link: <a href="${esc(link)}" style="color:#1a5e7a;word-break:break-all">${esc(link)}</a><br>Keep this email. Only people with the link can see your conversation.</p>`),
  });
}

// A staff reply, emailed to the donor.
async function staffReply({ to, name, staffName, text, token }) {
  const first = String(name || '').split(' ')[0] || 'there';
  await mail.send({
    to, subject: `${staffName || 'Solomon Rise & Care'} replied to your message`,
    text: `Hi ${first},\n\n${text}\n\n${staffName ? staffName + '\n' : ''}Solomon Rise & Care\n\nTo answer, open your private conversation link:\n${convLink(token)}`,
    html: shell(`<p>Hi ${esc(first)},</p>${para(text)}<p>${staffName ? esc(staffName) + '<br>' : ''}Solomon Rise &amp; Care</p>${button(convLink(token), 'Reply to ' + esc((staffName || 'SR&C').split(' ')[0]))}`),
  });
}

// Tell staff a donor wrote: the person handling the ticket, or (if nobody has it yet) editors and admins.
async function notifyStaff(inquiryId, { subject, text }) {
  const [i] = await q('SELECT owner_id FROM inquiry WHERE inquiry_id=$1', [inquiryId]);
  const to = await q(i && i.owner_id
    ? `SELECT email FROM staff_user WHERE staff_id=$1 AND is_active AND email LIKE '%@%'`
    : `SELECT email FROM staff_user WHERE is_active AND role IN ('admin','editor') AND email LIKE '%@%' AND $1::int IS NULL`, [i && i.owner_id ? i.owner_id : null]);
  const link = `${urls.admin}/?ticket=Q-${inquiryId}`;
  for (const { email } of to) {
    await mail.send({ to: email, subject, text: `${text}\n\nOpen it in Staff admin: ${link}`, html: shell(`<p>${esc(text)}</p>${button(link, 'Open ticket Q-' + inquiryId)}`) })
      .catch(e => console.warn('Staff notification failed:', e.message));
  }
}

// A donor update (newsletter). Plain text from Staff admin becomes simple paragraphs and bullet lists.
const textToHtml = t => esc(t).split(/\n{2,}/).map(block => {
  const lines = block.split('\n');
  return lines.every(l => /^\s*[-•*]\s+/.test(l))
    ? `<ul>${lines.map(l => `<li>${l.replace(/^\s*[-•*]\s+/, '')}</li>`).join('')}</ul>`
    : `<p>${lines.join('<br>')}</p>`;
}).join('');
async function donorUpdate({ to, name, subject, body, unsubLink }) {
  const first = String(name || '').split(' ')[0] || 'friend';
  const greet = body.replace(/\{first\}/g, first);
  await mail.send({
    to, subject,
    text: `${greet}\n\n—\nSolomon Rise & Care · Honiara, Solomon Islands\nDon't want these updates? Unsubscribe: ${unsubLink}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.55;color:#1d2b36;max-width:600px">${textToHtml(greet)}
<p style="color:#5b6b75;font-size:13px;margin-top:28px;border-top:1px solid #e4e0d6;padding-top:12px">Solomon Rise &amp; Care · Honiara, Solomon Islands · <a href="${esc(urls.public)}" style="color:#5b6b75">srcasolomon.org</a><br>You get this because you contacted us about giving. <a href="${esc(unsubLink)}" style="color:#5b6b75">Unsubscribe</a></p></div>`,
  });
}

module.exports = { donorUpdate, textToHtml, autoReplyText, inquiryReceived, staffReply, notifyStaff, convLink, ready: mail.ready };
