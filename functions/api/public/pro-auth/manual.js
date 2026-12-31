// GET /api/public/pro-auth/manual?slug=<id>
// Hands an approved student one of the KRX course manuals.
//
// Approval is the gate, exactly as it is for ordering. Verifying an email
// address only proves somebody owns a mailbox; it is Chel-C approving the
// account that says they are a real student entitled to the training
// material. That check is made here, on the server, never in the page.
//
// Every approved account may download every manual. There is no per-course
// entitlement: enrolment and the wholesale account are separate things, and
// inventing a link between them here would lock out students whose enrolment
// has not been typed in yet.
import { fsRead, json, verifyProSession } from '../../../_lib.js';
import { storageGet } from '../../../_storage.js';
import { listManuals, manualPath, validSlug } from '../../admin/manual.js';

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

  const slug = String(new URL(request.url).searchParams.get('slug') || '').trim().toLowerCase();
  if (!validSlug(slug)) return json({ ok: false, error: 'That manual is not available.' }, 404);

  // Resolve against the list rather than building a path from the slug alone:
  // a slug that passes the pattern but names nothing on file must 404 here,
  // not reach storage.
  const known = (await listManuals(env)).find(m => m.slug === slug);
  if (!known) return json({ ok: false, error: 'That manual is not available.' }, 404);

  const got = await storageGet(env, manualPath(slug));
  if (!got.ok) return json({ ok: false, error: "Couldn't fetch the manual just now. Please try again." }, 503);
  if (!got.bytes) return json({ ok: false, error: 'That manual is not available.' }, 404);

  // Strip anything that could break out of the header or rename the file to
  // something executable on the way down.
  const safe = (known.name || 'manual.pdf').replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 120) || 'manual.pdf';

  return new Response(got.bytes, {
    headers: {
      'Content-Type': 'application/pdf',
      // attachment: this is a document to keep, not something to read in a tab
      'Content-Disposition': 'attachment; filename="' + safe + '"',
      'X-Content-Type-Options': 'nosniff',
      // never cached by a shared proxy - the whole point is that it is gated
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
