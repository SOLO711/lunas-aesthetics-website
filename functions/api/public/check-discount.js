// POST /api/public/check-discount  { items:[{id,qty}], deliveryMethod?, island?, code }
//
// Previews a discount so the checkout can show it before the order is sent.
// This changes nothing: the figure that ends up on the invoice is worked out
// again by the order endpoint from the stored code.
//
// Signed-in professionals only, and rate limited, because an open endpoint
// that says yes or no to a guessed code is a way to find codes by brute force.
import { json, bad, rateLimited, verifyProSession, fsRead } from '../../_lib.js';
import { PRO_PRICES } from '../../_proPrices.js';
import { checkDiscount, normCode } from '../../_discounts.js';

const SHIP_TRINIDAD = 50, SHIP_TOBAGO = 70;

export async function onRequestPost({ request, env }) {
  if (rateLimited(request, 'discount', 20, 60000)) {
    return json({ ok: false, error: 'Too many attempts. Please wait a moment.' }, 429);
  }
  const who = await verifyProSession(request, env);
  if (!who) return json({ ok: false, error: 'Please sign in first.' }, 401);

  let body;
  try { body = await request.json(); } catch (e) { return bad('Bad request.'); }

  const code = normCode(body && body.code);
  if (!code) return bad('Please enter a discount code.');

  const raw = Array.isArray(body.items) ? body.items : [];
  let subtotal = 0;
  for (const it of raw) {
    const p = PRO_PRICES[String(it && it.id)];
    const qty = Math.max(0, Math.min(999, parseInt(it && it.qty, 10) || 0));
    if (p && qty) subtotal += Number(p.price) * qty;
  }
  subtotal = Math.round(subtotal * 100) / 100;
  if (subtotal <= 0) return bad('Add something to your cart before applying a code.');

  const r = await fsRead(env, 'pro_discounts');
  if (!r.ok) return json({ ok: false, error: "We couldn't check that code just now. Please try again." }, 503);

  const verdict = checkDiscount(r.data, code, subtotal);
  if (!verdict.ok) return json({ ok: false, error: verdict.reason }, 400);

  const shipping = body.deliveryMethod === 'delivery' ? (body.island === 'tobago' ? SHIP_TOBAGO : SHIP_TRINIDAD) : 0;
  return json({
    ok: true,
    code: verdict.code,
    discount: verdict.amount,
    subtotal,
    shipping,
    total: Math.round((subtotal - verdict.amount + shipping) * 100) / 100,
  });
}
