// Server-side email, provider-agnostic.
//
// Resend is used when RESEND_API_KEY is set, otherwise EmailJS. The two are
// shaped completely differently - Resend takes subject and HTML, EmailJS takes
// a stored template id and a bag of variables - so a message carries both and
// each adapter takes what it needs.
//
// Why Resend is preferred here: EmailJS is built to send from the browser and
// has to be put in "Hybrid" mode before a server may call it at all, and its
// free plan allows only two stored templates. Writing the HTML in this file
// means no template slots, and nothing to configure in a dashboard.
import { sendEmail as sendViaEmailJs } from './_lib.js';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

// Resend will only accept a From address on a domain verified in the account.
const DEFAULT_FROM = "Luna's Esthetics <noreply@lunas-esthetics.com>";
const SALON_PHONE = '1(868) 463-9306';

export function mailProvider(env) {
  if (env && env.RESEND_API_KEY && String(env.RESEND_API_KEY).trim()) return 'resend';
  if (env && env.EMAILJS_SERVICE_ID && env.EMAILJS_PUBLIC_KEY && env.EMAILJS_PRIVATE_KEY) return 'emailjs';
  return null;
}

async function sendViaResend(env, msg) {
  const key = String(env.RESEND_API_KEY).trim();
  const from = (env.MAIL_FROM && String(env.MAIL_FROM).trim()) || DEFAULT_FROM;
  if (!msg.to) return { ok: false, reason: 'no-recipient' };
  if (!msg.subject || !msg.html) return { ok: false, reason: 'no-content' };

  const body = {
    from,
    to: [msg.to],
    subject: msg.subject,
    html: msg.html,
  };
  if (msg.text) body.text = msg.text;
  // So a professional can simply hit reply and reach the salon.
  const replyTo = (env.MAIL_REPLY_TO && String(env.MAIL_REPLY_TO).trim()) || null;
  if (replyTo) body.reply_to = replyTo;

  let res;
  try {
    res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, reason: 'network: ' + (e && e.message) };
  }
  if (res.ok) return { ok: true, provider: 'resend' };

  let detail = 'HTTP ' + res.status;
  try { const t = await res.text(); if (t) detail += ' ' + t.slice(0, 200); } catch (e) {}
  // Never log the message body - a sign-in code travels in it.
  console.error('[mail] resend send failed', detail);
  return { ok: false, reason: detail, status: res.status };
}

export async function sendMail(env, msg) {
  const provider = mailProvider(env);
  if (!provider) return { ok: false, reason: 'not-configured' };
  if (provider === 'resend') return sendViaResend(env, msg);

  const ej = msg.emailjs || {};
  if (!ej.templateId) return { ok: false, reason: 'no-template' };
  const r = await sendViaEmailJs(env, ej.templateId, ej.params || {});
  return r.ok ? { ok: true, provider: 'emailjs' } : r;
}

/* ──────────────────────────── templates ──────────────────────────── */

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Email clients are not browsers: no external stylesheet, no custom font, and
// tables rather than flexbox. Everything below is inline and deliberately plain.
function shell(heading, inner) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#FBF5EC;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF5EC;padding:28px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border:1px solid #E0CEAD;">
  <tr><td style="padding:26px 32px 18px;border-bottom:1px solid #E0CEAD;">
    <div style="font:700 17px/1.2 Helvetica,Arial,sans-serif;letter-spacing:.14em;color:#1E0E00;">
      LUNA'S <span style="color:#9A7A28;">ESTHETICS</span>
    </div>
  </td></tr>
  <tr><td style="padding:30px 32px 10px;">
    <h1 style="margin:0 0 16px;font:700 22px/1.3 Helvetica,Arial,sans-serif;color:#2C1800;">${esc(heading)}</h1>
    ${inner}
  </td></tr>
  <tr><td style="padding:18px 32px 28px;border-top:1px solid #E0CEAD;">
    <p style="margin:0;font:400 12px/1.6 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      Luna's Esthetics &amp; Academy &middot; Chaguanas, Trinidad &amp; Tobago<br>
      ${esc(SALON_PHONE)}
    </p>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
}

export function loginCodeEmail({ code, name, minutes }) {
  const who = name ? esc(name.split(' ')[0]) : 'there';
  const html = shell('Your sign-in code', `
    <p style="margin:0 0 18px;font:400 15px/1.65 Helvetica,Arial,sans-serif;color:#2C1800;">
      Hi ${who}, here is the code to sign in to the KRX professional shop.
    </p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">
      <tr><td style="background:#FDF4DC;border:1px solid #C9A84C;padding:14px 26px;">
        <span style="font:700 30px/1 Helvetica,Arial,sans-serif;letter-spacing:.3em;color:#8B4F1C;">${esc(code)}</span>
      </td></tr>
    </table>
    <p style="margin:0 0 14px;font:400 14px/1.65 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      It expires in ${esc(minutes)} minutes and can only be used once.
    </p>
    <p style="margin:0;font:400 13px/1.65 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      If you didn't ask to sign in, you can ignore this email - nobody can use
      the code without it, and no account was changed.
    </p>`);
  const text = `Your sign-in code for the KRX professional shop is ${code}.\n\n`
    + `It expires in ${minutes} minutes and can only be used once.\n\n`
    + `If you didn't ask to sign in, you can ignore this email.\n\n`
    + `Luna's Esthetics & Academy, Chaguanas - ${SALON_PHONE}`;
  return { subject: `${code} is your Luna's Esthetics sign-in code`, html, text };
}

function itemRows(items) {
  return (items || []).map(i => `
    <tr>
      <td style="padding:7px 0;border-bottom:1px solid #F0DCC4;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#2C1800;">
        ${esc(i.name)}${i.size ? `<br><span style="font-size:12px;color:#7A5A3A;">${esc(i.size)}</span>` : ''}
      </td>
      <td style="padding:7px 0;border-bottom:1px solid #F0DCC4;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#7A5A3A;text-align:center;white-space:nowrap;">
        &times;${esc(i.qty)}
      </td>
      <td style="padding:7px 0;border-bottom:1px solid #F0DCC4;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#2C1800;text-align:right;white-space:nowrap;">
        TTD ${(Number(i.price) * Number(i.qty)).toFixed(2)}
      </td>
    </tr>`).join('');
}

const PAYMENT_LABEL = {
  cash: 'Cash on pick-up',
  transfer: 'Bank transfer',
  card: 'Card payment',
};

function totalsBlock(order) {
  const ship = Number(order.shipping) || 0;
  const disc = Number(order.discount) || 0;
  const sub = (order.items || []).reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
  return `
    <tr><td colspan="2" style="padding:9px 0 0;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#7A5A3A;">Subtotal</td>
        <td style="padding:9px 0 0;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#2C1800;text-align:right;">TTD ${sub.toFixed(2)}</td></tr>
    ${disc > 0 ? `<tr><td colspan="2" style="padding:4px 0;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#7A5A3A;">Discount${order.discountCode ? ' (' + esc(order.discountCode) + ')' : ''}</td>
        <td style="padding:4px 0;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#8B4F1C;text-align:right;">- TTD ${disc.toFixed(2)}</td></tr>` : ''}
    <tr><td colspan="2" style="padding:4px 0;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#7A5A3A;">${ship ? 'Delivery' : 'Pickup'}</td>
        <td style="padding:4px 0;font:400 14px/1.4 Helvetica,Arial,sans-serif;color:#2C1800;text-align:right;">${ship ? 'TTD ' + ship.toFixed(2) : 'Free'}</td></tr>
    <tr><td colspan="2" style="padding:9px 0 0;border-top:1px solid #E0CEAD;font:700 15px/1.4 Helvetica,Arial,sans-serif;color:#2C1800;">Total</td>
        <td style="padding:9px 0 0;border-top:1px solid #E0CEAD;font:700 15px/1.4 Helvetica,Arial,sans-serif;color:#8B4F1C;text-align:right;">TTD ${(Number(order.total) || 0).toFixed(2)}</td></tr>`;
}

const deliveryLine = o => o.deliveryMethod === 'delivery'
  ? `Delivery to ${esc(o.address || '')}${o.island === 'tobago' ? ' (Tobago)' : ''}`
  : 'Collection from the salon in Chaguanas';

export function proOrderClientEmail(order) {
  const who = order.name ? esc(String(order.name).split(' ')[0]) : 'there';
  const html = shell('We have your order', `
    <p style="margin:0 0 18px;font:400 15px/1.65 Helvetica,Arial,sans-serif;color:#2C1800;">
      Thank you ${who}. Your wholesale order is in and we will be in touch to confirm it.
    </p>
    <p style="margin:0 0 16px;font:400 14px/1.6 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      Order <strong style="color:#8B4F1C;">${esc(order.invoiceId)}</strong><br>${deliveryLine(order)}${order.paymentMethod ? '<br>Paying by: ' + esc(PAYMENT_LABEL[order.paymentMethod] || order.paymentMethod) : ''}
    </p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">
      ${itemRows(order.items)}${totalsBlock(order)}
    </table>
    <p style="margin:0;font:400 13px/1.65 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      This is confirmation that we received the order, not a payment receipt.
      Any questions, call us on ${esc(SALON_PHONE)}.
    </p>`);
  const text = `Thank you - we have your wholesale order ${order.invoiceId}.\n\n`
    + (order.items || []).map(i => `${i.qty} x ${i.name} - TTD ${(Number(i.price) * Number(i.qty)).toFixed(2)}`).join('\n')
    + `\n\nTotal: TTD ${(Number(order.total) || 0).toFixed(2)}\n`
    + `${order.deliveryMethod === 'delivery' ? 'Delivery to ' + (order.address || '') : 'Collection from the salon in Chaguanas'}\n\n`
    + `We will be in touch to confirm. Luna's Esthetics - ${SALON_PHONE}`;
  return { subject: `Your KRX order ${order.invoiceId}`, html, text };
}

export function proOrderBusinessEmail(order) {
  const units = (order.items || []).reduce((s, i) => s + (Number(i.qty) || 0), 0);
  const html = shell('New professional order', `
    <p style="margin:0 0 16px;font:400 15px/1.65 Helvetica,Arial,sans-serif;color:#2C1800;">
      <strong style="color:#8B4F1C;">${esc(order.invoiceId)}</strong> &middot; ${units} unit${units === 1 ? '' : 's'}
    </p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">
      ${itemRows(order.items)}${totalsBlock(order)}
    </table>
    <p style="margin:0 0 6px;font:700 14px/1.5 Helvetica,Arial,sans-serif;color:#2C1800;">${esc(order.name)}</p>
    <p style="margin:0 0 16px;font:400 14px/1.6 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      ${esc(order.phone || '')}${order.email ? ' &middot; ' + esc(order.email) : ''}<br>
      ${order.accountEmail ? 'Account: ' + esc(order.accountEmail) + '<br>' : ''}
      ${deliveryLine(order)}${order.paymentMethod ? '<br><strong>Paying by: ' + esc(PAYMENT_LABEL[order.paymentMethod] || order.paymentMethod) + '</strong>' : ''}
    </p>
    <p style="margin:0;font:400 13px/1.65 Helvetica,Arial,sans-serif;color:#7A5A3A;">
      Stock has already been reduced. Confirm or cancel it in the admin panel.
    </p>`);
  const text = `New professional order ${order.invoiceId}\n\n`
    + (order.items || []).map(i => `${i.qty} x ${i.name} - TTD ${(Number(i.price) * Number(i.qty)).toFixed(2)}`).join('\n')
    + `\n\nTotal: TTD ${(Number(order.total) || 0).toFixed(2)}\n\n`
    + `${order.name}\n${order.phone || ''}${order.email ? ' / ' + order.email : ''}\n`
    + (order.accountEmail ? `Account: ${order.accountEmail}\n` : '')
    + `${order.deliveryMethod === 'delivery' ? 'Delivery to ' + (order.address || '') : 'Collection from the salon'}\n`;
  return { subject: `New KRX order ${order.invoiceId} - TTD ${(Number(order.total) || 0).toFixed(2)}`, html, text };
}
