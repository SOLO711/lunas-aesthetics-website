// POST /api/public/pro-auth/certificate
// A signed-in professional uploads their licence or training certificate so
// Chel-C can check it before approving the account.
//
// The upload deliberately happens AFTER the email code has been verified, not
// on the sign-up form. Accepting files from anyone who can type an address
// would let a stranger push documents at the site without owning the address
// at all, and would leave files attached to accounts that never existed.
//
// The address comes from the signed cookie. Nothing in the request body says
// who the uploader is, so one account can never overwrite another's document.
import { json, bad, verifyProSession, rateLimited, fsMutate, sha256Hex } from '../../../_lib.js';
import { storagePut, sniffType, MAX_CERT_BYTES } from '../../../_storage.js';
import { sendMail, mailProvider } from '../../../_mail.js';

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function onRequestPost({ request, env, waitUntil }) {
  const email = await verifyProSession(request, env);
  if (!email) return json({ ok: false, error: 'Please sign in first.' }, 401);

  // Uploads are far more expensive than a normal request, so the ceiling is low.
  if (rateLimited(request, 'cert', 6, 10 * 60 * 1000)) {
    return json({ ok: false, error: 'Too many uploads just now. Please wait a few minutes and try again.' }, 429);
  }

  let file;
  try {
    const form = await request.formData();
    file = form.get('file');
  } catch (e) {
    return bad('That upload did not arrive properly. Please try again.');
  }
  if (!file || typeof file.arrayBuffer !== 'function') return bad('Please choose a file to upload.');
  if (file.size === 0) return bad('That file is empty.');
  if (file.size > MAX_CERT_BYTES) {
    return bad('That file is too big to store. If it is a PDF, take a photo of the certificate instead - a phone photo works fine.');
  }

  const bytes = await file.arrayBuffer();
  const kind = sniffType(bytes);
  if (!kind) {
    return bad('That file is not a PDF, JPG or PNG. Please upload a photo of your certificate or a PDF.');
  }

  // The stored name is a hash, so the bucket never carries anybody's email
  // address in a path, and a replacement overwrites cleanly.
  const stamp = await sha256Hex('cert:' + email);
  const path = 'certificates/' + stamp.slice(0, 32) + '.' + kind.ext;

  const put = await storagePut(env, path, bytes, kind.type);
  if (!put.ok) {
    return json({ ok: false, error: "We couldn't save that just now. Please try again in a moment." }, 503);
  }

  const cert = {
    path,
    type: kind.type,
    ext: kind.ext,
    size: file.size,
    originalName: String(file.name || '').trim().slice(0, 120) || null,
    uploadedAt: new Date().toISOString(),
  };

  let who = null;
  const saved = await fsMutate(env, 'pro_accounts', doc => {
    const acc = doc[email];
    // No account record means the session outlived the account - do not
    // invent one, or a deleted sign-up quietly reappears.
    if (!acc) return false;
    acc.certificate = cert;
    who = { business: acc.business || '', name: acc.name || '', status: acc.status || 'pending' };
  }, { emptyValue: {} });

  if (!who) return json({ ok: false, error: 'That account no longer exists. Please sign in again.' }, 409);
  if (!saved.ok) {
    return json({ ok: false, error: "We saved your file but couldn't attach it to your account. Please try again." }, 503);
  }

  // Chel-C has no other signal that a document has landed, so tell her.
  if (mailProvider(env)) {
    const to = (env.MAIL_TO_SALON && String(env.MAIL_TO_SALON).trim()) || 'lunasesthetics@gmail.com';
    const label = who.business || who.name || email;
    const notify = sendMail(env, {
      to,
      subject: 'Certificate uploaded - ' + label,
      text: label + ' (' + email + ') has uploaded a certificate for their KRX professional account.\n\n' +
        'Open the admin, go to Shop & Stock, and use View certificate on their row to check it before approving.',
      html: '<p><strong>' + esc(label) + '</strong> (' + esc(email) + ') has uploaded a certificate for their ' +
        'KRX professional account.</p><p>Open the admin, go to <strong>Shop &amp; Stock</strong>, and use ' +
        '<strong>View certificate</strong> on their row to check it before approving.</p>',
    }).catch(e => console.error('[cert] notify failed:', e && e.message));
    if (typeof waitUntil === 'function') waitUntil(notify);
  }

  return json({ ok: true, certificate: { ext: cert.ext, size: cert.size, uploadedAt: cert.uploadedAt } });
}
