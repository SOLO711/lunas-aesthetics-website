// POST /api/public/pro-auth/verify  { email, code }
//
// Checks the emailed code and, if it matches, issues the professional-shop
// session cookie. Verifying proves the caller owns the mailbox - it does NOT
// mean they may buy. Approval is separate, and the reply reports the account
// status so the page can explain what happens next.
import { fsRead, fsMutate, json, bad, clean, isEmail, rateLimited, safeEqual,
         normEmail, hashLoginCode, issueProSession, proCookie } from '../../../_lib.js';

const MAX_ATTEMPTS = 5;

export async function onRequestPost({ request, env }) {
  if (rateLimited(request, 'proverify', 20)) {
    return bad('Too many attempts from this connection. Please wait a few minutes.', 429);
  }

  let body;
  try { body = await request.json(); } catch { return bad('Malformed request'); }

  const email = normEmail(body.email);
  const code = clean(body.code, 12).replace(/\s+/g, '');
  if (!isEmail(email)) return bad('Please enter a valid email address.');
  if (!/^\d{6}$/.test(code)) return bad('Enter the 6-digit code from your email.');

  const now = Date.now();
  const wanted = await hashLoginCode(env, email, code);

  // Burn the attempt inside the mutate, so guesses cannot be run in parallel
  // to dodge the counter.
  let verdict = 'no-code';
  const res = await fsMutate(env, 'pro_login_codes', doc => {
    verdict = 'no-code';                       // fsMutate retries - start clean
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
    const rec = doc[email];
    if (!rec) return false;
    if ((Number(rec.exp) || 0) < now) { verdict = 'expired'; delete doc[email]; return; }
    if ((Number(rec.attempts) || 0) >= MAX_ATTEMPTS) { verdict = 'locked'; return false; }

    if (safeEqual(String(rec.hash || ''), wanted)) {
      verdict = 'ok';
      delete doc[email];                       // single use
      return;
    }
    rec.attempts = (Number(rec.attempts) || 0) + 1;
    verdict = rec.attempts >= MAX_ATTEMPTS ? 'locked' : 'wrong';
  }, { emptyValue: {} });

  if (!res.ok) {
    return json({ ok: false, error: "We couldn't check that code just now. Please try again in a moment." }, 503);
  }
  if (verdict === 'expired') return bad('That code has expired. Please request a new one.', 410);
  if (verdict === 'locked')  return bad('Too many wrong codes. Please request a new one.', 429);
  if (verdict !== 'ok')      return bad('That code is not right. Please check and try again.', 401);

  // Record the verification and read back the status in one write.
  let status = 'pending', name = '';
  const upd = await fsMutate(env, 'pro_accounts', acc => {
    if (!acc || typeof acc !== 'object' || Array.isArray(acc)) return false;
    const cur = acc[email];
    if (!cur) {
      acc[email] = { email, name: '', business: '', licence: '', phone: '',
        status: 'pending', created: new Date().toISOString(),
        verifiedAt: new Date().toISOString(), approvedAt: null, lastLogin: new Date().toISOString() };
      return;
    }
    if (!cur.verifiedAt) cur.verifiedAt = new Date().toISOString();
    cur.lastLogin = new Date().toISOString();
  }, { emptyValue: {} });

  const read = await fsRead(env, 'pro_accounts');
  if (read.ok && read.data && read.data[email]) {
    status = read.data[email].status || 'pending';
    name = read.data[email].name || '';
  }
  if (status === 'blocked') {
    return bad('This account cannot be used. Please contact the salon on 1(868) 463-9306.', 403);
  }
  if (!upd.ok) console.error('[pro-auth] verified but could not update the account record', email);

  const token = await issueProSession(env, email);
  return json({ ok: true, email, name, status }, 200, { 'Set-Cookie': proCookie(token) });
}
