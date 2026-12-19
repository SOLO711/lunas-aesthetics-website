// GET /api/public/pro-auth/me
// Who is signed in to the professional shop, and may they order yet.
// The email comes from the signed cookie, never from the request.
import { fsRead, json, verifyProSession } from '../../../_lib.js';

export async function onRequestGet({ request, env }) {
  const email = await verifyProSession(request, env);
  if (!email) return json({ ok: true, signedIn: false });

  const r = await fsRead(env, 'pro_accounts');
  const acc = r.ok && r.data && typeof r.data === 'object' ? r.data[email] : null;
  if (!acc) return json({ ok: true, signedIn: true, email, status: 'pending', name: '', canOrder: false });

  const status = acc.status || 'pending';
  // Only whether a document is on file and when - never its storage path,
  // which is the server's business alone.
  const c = acc.certificate;
  return json({
    ok: true, signedIn: true, email,
    name: acc.name || '', business: acc.business || '',
    status,
    canOrder: status === 'approved',
    certificate: c && c.path ? { ext: c.ext || null, uploadedAt: c.uploadedAt || null } : null,
  });
}
