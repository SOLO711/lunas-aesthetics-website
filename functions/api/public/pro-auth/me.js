// GET /api/public/pro-auth/me
// Who is signed in to the professional shop, and may they order yet.
// The email comes from the signed cookie, never from the request.
import { fsRead, json, verifyProSession } from '../../../_lib.js';
import { listManuals } from '../../admin/manual.js';

// Only what the page needs to decide which downloads to offer: the slug to
// ask for, and a title and size to label the row. Never where they are kept.
async function manualList(env, approved) {
  if (!approved) return [];
  const all = await listManuals(env);
  return all.map(m => ({ slug: m.slug, title: m.title || 'Course manual', size: m.size || 0 }));
}

export async function onRequestGet({ request, env }) {
  const email = await verifyProSession(request, env);
  if (!email) return json({ ok: true, signedIn: false });

  const r = await fsRead(env, 'pro_accounts');
  const acc = r.ok && r.data && typeof r.data === 'object' ? r.data[email] : null;
  if (!acc) return json({ ok: true, signedIn: true, email, status: 'pending', name: '', canOrder: false, manuals: [] });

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
    manuals: await manualList(env, status === 'approved'),
  });
}
