// Storage for the licence/certificate a professional uploads.
//
// These are identity documents belonging to real people, so each one lives in
// its OWN database record, never inside pro_accounts: the accounts document is
// read on nearly every admin screen and there is no reason to drag a megabyte
// of scanned paperwork along with it. The per-certificate keys are deliberately
// absent from ALL_KEYS, so /api/data cannot reach them at all - the only way in
// is the admin endpoint, which checks Chel-C's session on every request.
//
// Firebase Storage would be the natural home, but it requires a billing
// account. The record ceiling below is the reason images are shrunk in the
// browser before they are sent. The three functions here are the whole
// surface, so moving to Storage later is a change to this file alone.
import { fsRead, fsWrite } from './_lib.js';

// A database record tops out at 1 MiB. Base64 costs a third on top, so the
// raw file has to stay under about 786KB; 700KB leaves room for the wrapper.
export const MAX_CERT_BYTES = 700 * 1024;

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

// The caller hands us 'certificates/<hash>.<ext>'. One record per certificate.
const keyFor = path => 'pro_cert_' + String(path || '').replace(/[^a-zA-Z0-9]/g, '_');

// btoa needs a binary string, and spreading a big array blows the call stack,
// so the bytes are walked in chunks.
function toBase64(bytes) {
  const b = new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromBase64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function storagePut(env, path, bytes, contentType) {
  if (bytes.byteLength > MAX_CERT_BYTES) return { ok: false, error: 'too-large' };
  let b64;
  try { b64 = toBase64(bytes); } catch (e) { return { ok: false, error: 'encode' }; }
  const w = await fsWrite(env, keyFor(path), { type: contentType, size: bytes.byteLength, b64 });
  if (!w.ok) {
    console.error('[cert] write failed', w.error || 'unknown');
    return { ok: false, error: w.error || 'write-failed' };
  }
  return { ok: true, path };
}

export async function storageGet(env, path) {
  const r = await fsRead(env, keyFor(path));
  if (!r.ok) return { ok: false, error: r.error || 'read-failed' };
  if (!r.data || !r.data.b64) return { ok: true, bytes: null };
  try {
    return { ok: true, bytes: fromBase64(r.data.b64), type: r.data.type || null };
  } catch (e) {
    return { ok: false, error: 'decode' };
  }
}

export async function storageDelete(env, path) {
  // Writing an empty record rather than deleting: the Firestore rules forbid
  // deletes outright, which is what protects the booking history.
  const w = await fsWrite(env, keyFor(path), null);
  return { ok: !!w.ok };
}
