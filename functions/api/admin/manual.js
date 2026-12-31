// /api/admin/manual
//   GET    - list the manuals currently on file
//   POST   - upload or replace one, identified by slug
//   DELETE - take one down
//
// A manual is a paid training asset, so it must not be a file anybody can
// fetch. That rules out committing the PDF: this repository is public on
// GitHub, and anything in it is downloadable from there no matter what the
// site does. They therefore live in the database like certificates, and the
// only ways in or out are this endpoint and the approved-student one.
//
// This began as a single manual at a single fixed path. A second course now
// has its own, so each one is keyed by a slug instead. The old record is
// still honoured on read - see legacyEntry below - so the manual that is
// live right now keeps working until it has been re-uploaded under a slug.
import { requireAdmin, json, fsRead, fsWrite } from '../../_lib.js';
import { storagePut, storageGet, storageDelete, sniffType, MAX_CERT_BYTES } from '../../_storage.js';

const META_KEY = 'pro_manuals';

// What the single-manual version wrote. Read-only from here on: nothing
// below ever writes these again.
const LEGACY_KEY = 'pro_manual';
const LEGACY_SLUG = 'krx-student-manual';
const LEGACY_PATH = 'manual/krx-student-manual.pdf';

// The slug is interpolated into a storage path, so it is checked rather than
// trusted. Without this, a slug of "../pro_accounts" would reach straight out
// of the manual folder.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function validSlug(s) {
  return typeof s === 'string' && SLUG_RE.test(s) && !s.includes('..');
}

export function manualPath(slug) {
  return slug === LEGACY_SLUG ? LEGACY_PATH : 'manual/' + slug + '.pdf';
}

// The pre-slug record, presented as if it had always been one of a set. This
// is what stops the live manual disappearing between this deploy and the
// re-upload. Once both manuals exist under slugs the map is non-empty and
// this is never reached again.
export async function legacyEntry(env) {
  const r = await fsRead(env, LEGACY_KEY);
  const d = r.ok && r.data && r.data.name ? r.data : null;
  if (!d) return null;
  return {
    slug: LEGACY_SLUG,
    title: 'KRX Product Knowledge Manual',
    name: d.name,
    size: d.size || 0,
    uploadedAt: d.uploadedAt || null,
    legacy: true,
  };
}

// Every manual on file, newest-looking first, with the legacy record folded
// in only when the map itself holds nothing.
export async function listManuals(env) {
  const r = await fsRead(env, META_KEY);
  const map = r.ok && r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {};
  const out = Object.keys(map)
    .filter(validSlug)
    .map(slug => ({ slug, ...map[slug] }))
    .filter(m => m && m.name);
  if (out.length) return out;
  const legacy = await legacyEntry(env);
  return legacy ? [legacy] : [];
}

export async function onRequestPost({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  let form;
  try { form = await request.formData(); }
  catch (e) { return json({ ok: false, error: "That upload didn't arrive in one piece. Please try again." }, 400); }

  const slug = String(form.get('slug') || '').trim().toLowerCase();
  if (!validSlug(slug)) {
    return json({ ok: false, error: 'That manual id is not one we recognise.' }, 400);
  }

  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return json({ ok: false, error: 'No file was attached.' }, 400);
  }

  const buf = new Uint8Array(await file.arrayBuffer());
  if (!buf.byteLength) return json({ ok: false, error: 'That file is empty.' }, 400);
  if (buf.byteLength > MAX_CERT_BYTES) {
    return json({
      ok: false,
      error: 'That PDF is ' + Math.round(buf.byteLength / 1024) + 'KB. The limit is ' +
             Math.round(MAX_CERT_BYTES / 1024) + 'KB - please save it at a smaller size and try again.',
    }, 400);
  }

  // Magic bytes, not the filename. Renaming something to .pdf proves nothing.
  const kind = sniffType(buf);
  if (!kind || kind.ext !== 'pdf') {
    return json({ ok: false, error: 'The manual has to be a PDF.' }, 400);
  }

  const put = await storagePut(env, manualPath(slug), buf, kind.type);
  if (!put.ok) {
    return json({ ok: false, error: "That didn't save just now. Please try again." }, 503);
  }

  // Read the map itself, NOT listManuals: the legacy entry must never be
  // written into the map, or removing it later would leave the old bytes
  // orphaned under a path this endpoint no longer uses.
  const cur = await fsRead(env, META_KEY);
  const map = cur.ok && cur.data && typeof cur.data === 'object' && !Array.isArray(cur.data) ? { ...cur.data } : {};

  const entry = {
    title: String(form.get('title') || map[slug]?.title || 'Course manual').slice(0, 80),
    name: String(file.name || 'manual.pdf').slice(0, 120),
    size: buf.byteLength,
    uploadedAt: new Date().toISOString(),
  };
  map[slug] = entry;

  const w = await fsWrite(env, META_KEY, map);
  if (!w.ok) return json({ ok: false, error: "Saved the file but couldn't record it. Please try again." }, 503);

  return json({ ok: true, manual: { slug, ...entry } });
}

export async function onRequestDelete({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  const slug = String(new URL(request.url).searchParams.get('slug') || '').trim().toLowerCase();
  if (!validSlug(slug)) {
    return json({ ok: false, error: 'That manual id is not one we recognise.' }, 400);
  }

  await storageDelete(env, manualPath(slug));

  if (slug === LEGACY_SLUG) {
    // Clearing the old single-manual record, not an entry in the map.
    const w = await fsWrite(env, LEGACY_KEY, null);
    if (!w.ok) return json({ ok: false, error: "Couldn't remove it just now. Please try again." }, 503);
    return json({ ok: true });
  }

  const cur = await fsRead(env, META_KEY);
  const map = cur.ok && cur.data && typeof cur.data === 'object' && !Array.isArray(cur.data) ? { ...cur.data } : {};
  delete map[slug];
  const w = await fsWrite(env, META_KEY, map);
  if (!w.ok) return json({ ok: false, error: "Couldn't remove it just now. Please try again." }, 503);
  return json({ ok: true });
}

// So the admin panel can show what is currently on file.
export async function onRequestGet({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  const manuals = await listManuals(env);
  // Report a manual as missing if its record survived but the bytes did not,
  // rather than promising students a download that would fail.
  const out = [];
  for (const m of manuals) {
    const got = await storageGet(env, manualPath(m.slug));
    out.push({ ...m, present: !!(got.ok && got.bytes) });
  }
  return json({ ok: true, manuals: out });
}
