// GET /api/admin/certificate?email=...
// Hands Chel-C the certificate a professional uploaded.
//
// The file is never public. The bucket rules allow only the service account,
// so there is no URL anybody could share or guess; this endpoint is the single
// way in and it checks the admin session on every single request.
import { requireAdmin, json, fsRead, normEmail } from '../../_lib.js';
import { storageGet } from '../../_storage.js';

export async function onRequestGet({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  const email = normEmail(new URL(request.url).searchParams.get('email') || '');
  if (!email) return json({ ok: false, error: 'Which account?' }, 400);

  const r = await fsRead(env, 'pro_accounts');
  if (!r.ok) return json({ ok: false, error: "Couldn't read the accounts just now." }, 503);
  const acc = r.data && typeof r.data === 'object' ? r.data[email] : null;
  const cert = acc && acc.certificate;
  if (!cert || !cert.path) return json({ ok: false, error: 'No certificate on file for that account.' }, 404);

  // The path is read from our own record, never from the query string, so a
  // crafted request cannot walk the bucket.
  const got = await storageGet(env, cert.path);
  if (!got.ok) return json({ ok: false, error: "Couldn't fetch that file just now." }, 503);
  if (!got.bytes) return json({ ok: false, error: 'That file is no longer in storage.' }, 404);

  const name = 'certificate-' + email.replace(/[^a-z0-9]+/g, '-') + '.' + (cert.ext || 'bin');
  return new Response(got.bytes, {
    headers: {
      'Content-Type': cert.type || 'application/octet-stream',
      // inline so she can just look at it, but with a sandbox-ish posture:
      // no scripts run from a PDF or image response, and it is never cached
      // by a shared proxy because it is somebody's identity document.
      'Content-Disposition': 'inline; filename="' + name + '"',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; object-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
