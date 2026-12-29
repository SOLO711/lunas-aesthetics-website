// /api/admin/manual
//   POST   - upload or replace the student course manual
//   DELETE - take it down
//
// The manual is a paid training asset, so it must not be a file anybody can
// fetch. That rules out committing the PDF: this repository is public on
// GitHub, and anything in it is downloadable from there no matter what the
// site does. It therefore lives in the database like a certificate, and the
// only ways in or out are this endpoint and the approved-student one.
import { requireAdmin, json, fsRead, fsWrite } from '../../_lib.js';
import { storagePut, storageGet, storageDelete, sniffType, MAX_CERT_BYTES } from '../../_storage.js';

// One fixed path: there is only ever one current manual, and a replacement
// should overwrite rather than leave the old one orphaned in storage.
const MANUAL_PATH = 'manual/krx-student-manual.pdf';
const META_KEY = 'pro_manual';

export async function onRequestPost({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  let form;
  try { form = await request.formData(); }
  catch (e) { return json({ ok: false, error: "That upload didn't arrive in one piece. Please try again." }, 400); }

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

  const put = await storagePut(env, MANUAL_PATH, buf, kind.type);
  if (!put.ok) {
    return json({ ok: false, error: "That didn't save just now. Please try again." }, 503);
  }

  const meta = {
    name: String(file.name || 'KRX Student Manual.pdf').slice(0, 120),
    size: buf.byteLength,
    uploadedAt: new Date().toISOString(),
  };
  const w = await fsWrite(env, META_KEY, meta);
  if (!w.ok) return json({ ok: false, error: "Saved the file but couldn't record it. Please try again." }, 503);

  return json({ ok: true, manual: meta });
}

export async function onRequestDelete({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  await storageDelete(env, MANUAL_PATH);
  const w = await fsWrite(env, META_KEY, null);
  if (!w.ok) return json({ ok: false, error: "Couldn't remove it just now. Please try again." }, 503);
  return json({ ok: true });
}

// So the admin panel can show what is currently on file.
export async function onRequestGet({ request, env }) {
  const nope = await requireAdmin(request, env);
  if (nope) return nope;

  const r = await fsRead(env, META_KEY);
  const meta = r.ok && r.data && r.data.name ? r.data : null;
  if (!meta) return json({ ok: true, manual: null });

  // Report it as missing if the record survived but the bytes did not, rather
  // than promising students a download that would fail.
  const got = await storageGet(env, MANUAL_PATH);
  return json({ ok: true, manual: meta, present: !!(got.ok && got.bytes) });
}
