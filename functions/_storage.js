// Firebase Storage, used for the licence/certificate a professional uploads.
//
// These are identity documents belonging to real people, so they are kept out
// of Firestore (where every admin read would drag them along) and out of any
// public path. The bucket rules allow ONLY the service account: nothing is
// readable by URL, and the file reaches Chel-C through an admin endpoint that
// checks her session on every request.
import { getIdToken, FB_PROJECT_DEFAULT } from './_lib.js';

export const MAX_CERT_BYTES = 8 * 1024 * 1024;

// Type is decided by the bytes, never by the filename or the declared MIME
// type. A browser will report whatever it is told; a file that merely claims
// to be a PDF is exactly the file we do not want to keep.
const SIGNATURES = [
  { ext: 'pdf', type: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // %PDF-
  { ext: 'jpg', type: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  { ext: 'png', type: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
];

export function sniffType(bytes) {
  const b = new Uint8Array(bytes);
  for (const s of SIGNATURES) {
    if (b.length >= s.magic.length && s.magic.every((v, i) => b[i] === v)) return s;
  }
  return null;
}

function bucketOf(env) {
  const explicit = env && env.FB_STORAGE_BUCKET && String(env.FB_STORAGE_BUCKET).trim();
  if (explicit) return explicit;
  return ((env && env.FB_PROJECT) || FB_PROJECT_DEFAULT) + '.firebasestorage.app';
}

// Firebase Storage carries the whole object name in a single path segment, so
// every slash has to be escaped or the upload lands somewhere else entirely.
const enc = p => encodeURIComponent(p);

export async function storagePut(env, path, bytes, contentType) {
  const token = await getIdToken(env);
  if (!token) return { ok: false, error: 'not-authenticated' };
  const url = 'https://firebasestorage.googleapis.com/v0/b/' + bucketOf(env) +
    '/o?uploadType=media&name=' + enc(path);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': contentType },
      body: bytes,
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      let reason = 'HTTP ' + res.status;
      try { const e = await res.json(); reason = (e.error && e.error.message) || reason; } catch (x) {}
      console.error('[storage] upload failed', reason);
      return { ok: false, error: reason };
    }
    return { ok: true, path };
  } catch (e) {
    console.error('[storage] upload error', e && e.message);
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

export async function storageGet(env, path) {
  const token = await getIdToken(env);
  if (!token) return { ok: false, error: 'not-authenticated' };
  const url = 'https://firebasestorage.googleapis.com/v0/b/' + bucketOf(env) +
    '/o/' + enc(path) + '?alt=media';
  try {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(30000),
    });
    if (res.status === 404) return { ok: true, bytes: null };
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
    return { ok: true, bytes: await res.arrayBuffer() };
  } catch (e) {
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

export async function storageDelete(env, path) {
  const token = await getIdToken(env);
  if (!token) return { ok: false };
  try {
    const res = await fetch(
      'https://firebasestorage.googleapis.com/v0/b/' + bucketOf(env) + '/o/' + enc(path),
      { method: 'DELETE', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) }
    );
    return { ok: res.ok || res.status === 404 };
  } catch (e) { return { ok: false }; }
}
