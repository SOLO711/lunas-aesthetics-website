// POST /api/public/pro-auth/logout - clears the professional-shop cookie.
import { json, clearProCookie } from '../../../_lib.js';

export async function onRequestPost() {
  return json({ ok: true }, 200, { 'Set-Cookie': clearProCookie() });
}
