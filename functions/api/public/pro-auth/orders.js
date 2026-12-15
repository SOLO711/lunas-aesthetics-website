// GET /api/public/pro-auth/orders
// The signed-in professional's own order history, newest first.
//
// The address comes from the signed cookie and orders are matched on the
// accountEmail the server itself recorded at checkout - never on the email
// typed into the order form, which the browser controls. pro_orders is an
// admin-only document, so this endpoint exists precisely to hand back one
// account's slice of it and nothing else.
import { fsRead, json, verifyProSession, normEmail } from '../../../_lib.js';

const MAX_ORDERS = 25;

export async function onRequestGet({ request, env }) {
  const email = await verifyProSession(request, env);
  if (!email) return json({ ok: false, error: 'Not signed in.' }, 401);

  const r = await fsRead(env, 'pro_orders');
  if (!r.ok) {
    return json({ ok: false, error: "We couldn't load your orders just now. Please try again in a moment." }, 503);
  }
  const all = Array.isArray(r.data) ? r.data : [];

  const mine = all
    .filter(o => o && normEmail(o.accountEmail) === email)
    .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
    .slice(0, MAX_ORDERS)
    // Hand back only what the page shows. No other customer's data is in
    // scope here, but there is no reason to ship the whole record either.
    .map(o => ({
      invoiceId: o.invoiceId || null,
      created: o.created || null,
      status: o.status || 'pending',
      total: Number(o.total) || 0,
      shipping: Number(o.shipping) || 0,
      deliveryMethod: o.deliveryMethod || 'pickup',
      items: (Array.isArray(o.items) ? o.items : []).map(i => ({
        id: i.id == null ? null : i.id,
        name: i.name || '',
        qty: Number(i.qty) || 0,
        price: Number(i.price) || 0,
      })),
    }));

  return json({ ok: true, orders: mine });
}
