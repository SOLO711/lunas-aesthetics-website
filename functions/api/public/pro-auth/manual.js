// GET /api/public/pro-auth/manual
// Hands an approved student the KRX course manual.
//
// Approval is the gate, exactly as it is for ordering. Verifying an email
// address only proves somebody owns a mailbox; it is Chel-C approving the
// account that says they are a real student entitled to the training
// material. That check is made here, on the server, never in the page.
import { fsRead, json, verifyProSession } from '../../../_lib.js';
import { storageGet } from '../../../_storage.js';

const MANUAL_PATH = 'manual/krx-student-manual.pdf';

export async function onRequestGet({ request, env }) {
  const email = await verifyProSession(request, env);
  if (!email) return json({ ok: false, error: 'Please sign in to download the manual.' }, 401);

  const r = await fsRead(env, 'pro_accounts');
  if (!r.ok) return json({ ok: false, error: "We couldn't check your account just now. Please try again in a moment." }, 503);

  // No record means the session outlived the account - treat it as not
  // approved rather than letting a deleted sign-up keep its access.
  const acc = (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) ? r.data[email] : null;
  const status = (acc && acc.status) || 'pending';
  if (status !== 'approved') {
    return json({
      ok: false, needsApproval: true, status,
      error: status === 'blocked'
        ? 'This account cannot access the manual. Please contact the salon on 1(868) 463-9306.'
        : 'Your account is still waiting to be approved. We will email you the moment it is, and the manual will be here.',
    }, 403);
  }

  const meta = await fsRead(env, 'pro_manual');
  const info = meta.ok && meta.data && meta.data.name ? meta.data : null;
  if (!info) return json({ ok: false, error: 'The manual is not available yet.' }, 404);

  const got = await storageGet(env, MANUAL_PATH);
  if (!got.ok) return json({ ok: false, error: "Couldn't fetch the manual just now. Please try again." }, 503);
  if (!got.bytes) return json({ ok: false, error: 'The manual is not available yet.' }, 404);

  return new Response(got.bytes, {
    headers: {
      'Content-Type': 'application/pdf',
      // attachment: this is a document to keep, not something to read in a tab
      'Content-Disposition': 'attachment; filename="KRX Student Manual.pdf"',
      'X-Content-Type-Options': 'nosniff',
      // never cached by a shared proxy - the whole point is that it is gated
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
