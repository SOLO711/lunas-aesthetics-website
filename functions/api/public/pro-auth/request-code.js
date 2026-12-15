// POST /api/public/pro-auth/request-code  { email, name?, business?, licence?, phone? }
//
// Starts sign-in for the professional shop. Creates the account on first ask
// (status "pending"), then emails a six-digit code.
//
// The reply is deliberately the SAME whether or not the address has an account,
// and whatever that account's status is. Otherwise this endpoint becomes a way
// to ask "is this person a customer?" - and for a client list that is itself
// private information. The real state is only revealed after the code proves
// the caller owns the mailbox.
import { fsMutate, json, bad, clean, isEmail, isPhone, rateLimited,
         normEmail, hashLoginCode, newLoginCode } from '../../../_lib.js';
import { sendMail, loginCodeEmail } from '../../../_mail.js';

const CODE_TTL_MS = 10 * 60 * 1000;   // 10 minutes
const RESEND_GAP_MS = 60 * 1000;      // no more than one code a minute per address
const MAX_PER_HOUR = 5;               // per address, regardless of IP

// Same shape for every outcome, success or quiet refusal.
const OK = () => json({
  ok: true,
  message: 'If that address can be used here, a 6-digit code is on its way. It expires in 10 minutes.',
});

export async function onRequestPost({ request, env }) {
  if (rateLimited(request, 'procode', 10)) {
    return bad('Too many attempts from this connection. Please wait a few minutes.', 429);
  }

  let body;
  try { body = await request.json(); } catch { return bad('Malformed request'); }

  const email = normEmail(body.email);
  if (!isEmail(email) || email.length > 160) return bad('Please enter a valid email address.');

  const name     = clean(body.name, 120);
  const business = clean(body.business, 140);
  const licence  = clean(body.licence, 80);
  const phone    = clean(body.phone, 40);
  if (phone && !isPhone(phone)) return bad('Please enter a valid phone number.');

  const now = Date.now();
  const code = newLoginCode();
  const codeHash = await hashLoginCode(env, email, code);

  // Decide and record in one pass so two rapid clicks cannot both send.
  let quiet = null;   // set when we intend to return OK without sending
  const stored = await fsMutate(env, 'pro_login_codes', doc => {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;

    // Drop anything long dead, so this document cannot grow without bound.
    for (const k of Object.keys(doc)) {
      const e = doc[k];
      if (!e || typeof e !== 'object' || (Number(e.windowStart) || 0) < now - 60 * 60 * 1000) {
        if (!e || (Number(e.exp) || 0) < now - 60 * 60 * 1000) delete doc[k];
      }
    }

    const prev = doc[email];
    if (prev) {
      if (now - (Number(prev.sentAt) || 0) < RESEND_GAP_MS) { quiet = 'too-soon'; return false; }
      const windowStart = Number(prev.windowStart) || 0;
      const fresh = now - windowStart < 60 * 60 * 1000;
      if (fresh && (Number(prev.sentCount) || 0) >= MAX_PER_HOUR) { quiet = 'hourly-cap'; return false; }
      doc[email] = {
        hash: codeHash, exp: now + CODE_TTL_MS, attempts: 0, sentAt: now,
        windowStart: fresh ? windowStart : now,
        sentCount: (fresh ? (Number(prev.sentCount) || 0) : 0) + 1,
      };
    } else {
      doc[email] = { hash: codeHash, exp: now + CODE_TTL_MS, attempts: 0, sentAt: now, windowStart: now, sentCount: 1 };
    }
  }, { emptyValue: {} });

  if (quiet) return OK();                       // silently throttled
  if (!stored.ok) {
    return json({ ok: false, error: "We couldn't start sign-in just now. Please try again in a moment." }, 503);
  }

  // Create the account on first contact. Never downgrade an existing one, and
  // never let a later request blank out details the salon has already seen.
  let blocked = false;
  let knownName = name;
  await fsMutate(env, 'pro_accounts', acc => {
    if (!acc || typeof acc !== 'object' || Array.isArray(acc)) return false;
    const cur = acc[email];
    if (cur && cur.status === 'blocked') { blocked = true; return false; }
    if (!knownName && cur && cur.name) knownName = cur.name;
    if (!cur) {
      acc[email] = {
        email, name, business, licence, phone,
        status: 'pending', created: new Date().toISOString(),
        verifiedAt: null, approvedAt: null, lastLogin: null,
      };
    } else {
      if (name && !cur.name) cur.name = name;
      if (business && !cur.business) cur.business = business;
      if (licence && !cur.licence) cur.licence = licence;
      if (phone && !cur.phone) cur.phone = phone;
    }
  }, { emptyValue: {} });

  if (blocked) return OK();                     // say nothing to a blocked address

  const minutes = String(CODE_TTL_MS / 60000);
  const built = loginCodeEmail({ code, name: knownName || '', minutes });
  const sent = await sendMail(env, {
    to: email,
    toName: name || email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    // Only used if the account is still on EmailJS rather than Resend.
    emailjs: {
      templateId: env.EMAILJS_CODE_TEMPLATE_ID,
      params: { to_email: email, to_name: name || email, code, expires_minutes: minutes },
    },
  });

  if (!sent.ok) {
    // Do not leave a code sitting in the database that nobody can ever receive.
    await fsMutate(env, 'pro_login_codes', doc => {
      if (!doc || typeof doc !== 'object' || !doc[email]) return false;
      delete doc[email];
    }, { emptyValue: {} });

    if (sent.reason === 'not-configured' || sent.reason === 'no-template') {
      console.error('[pro-auth] email is not configured - cannot send login codes');
      return json({ ok: false, error: 'Sign-in by email is not switched on yet. Please contact the salon on 1(868) 463-9306.' }, 503);
    }
    return json({ ok: false, error: "We couldn't send your code just now. Please try again in a moment." }, 503);
  }

  return OK();
}
