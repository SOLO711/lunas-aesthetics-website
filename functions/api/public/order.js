// POST /api/public/order
// Places a Professionals-shop order. Prices and shipping are recalculated here
// from the server's own price list, so a tampered browser cannot set its own
// totals, and the invoice number is allocated atomically.
import { fsRead, fsMutate, fsWrite, json, bad, clean, isEmail, isPhone , rateLimited, verifyProSession } from '../../_lib.js';
import { PRO_PRICES } from '../../_proPrices.js';
import { sendMail, mailProvider, proOrderClientEmail, proOrderBusinessEmail } from '../../_mail.js';
import { checkDiscount, discountAmount, normCode } from '../../_discounts.js';

// How the customer intends to pay. Nothing is charged here - the salon
// arranges payment afterwards - so this only records what they chose.
const PAYMENT_METHODS = new Set(['cash', 'transfer', 'card']);

// Storefronts closed to new orders. Refused here as well as on the page,
// because a cached page, a stale tab or a direct POST would otherwise still
// store an order that nobody is watching for. Remove a brand to reopen it.
const CLOSED_BRANDS = new Set(['bushbalm']);
const SHOP_CLOSED_MESSAGE =
  'Our wholesale shop is closed to new orders just now. Please call us on ' +
  '1(868) 463-9306 or use the contact page and we will look after your order directly.';

const SHIP_TRINIDAD = 50;
const SHIP_TOBAGO = 70;

// Invoice prefix per storefront. The order counter is deliberately SHARED, so
// two brands can never be issued the same invoice number. Anything the browser
// sends that is not listed here falls back to bushbalm.
const BRAND_PREFIX = {
  bushbalm: 'INV-LEABUSH',
  krx: 'INV-LEAKRX',
};

// Storefronts that only an APPROVED professional account may order from.
// The KRX range is wholesale and deliberately not open to the public.
const GATED_BRANDS = new Set(['krx']);

export async function onRequestPost({ request, env, waitUntil }) {
  if (rateLimited(request, 'order', 6)) return bad('Too many requests. Please wait a few minutes and try again.', 429);

  let body;
  try { body = await request.json(); } catch { return bad('Malformed request'); }

  const name = clean(body.name, 120);
  const email = clean(body.email, 160);
  const phone = clean(body.phone, 40);
  const deliveryMethod = body.deliveryMethod === 'delivery' ? 'delivery' : 'pickup';
  const island = body.island === 'tobago' ? 'tobago' : 'trinidad';
  const address = clean(body.address, 500);
  const paymentMethod = PAYMENT_METHODS.has(body.paymentMethod) ? body.paymentMethod : null;
  const discountCode = normCode(body.discountCode);
  const agreed = body.agreed === true || body.agreed === 'true';
  const brand = Object.prototype.hasOwnProperty.call(BRAND_PREFIX, body.brand) ? body.brand : 'bushbalm';

  if (CLOSED_BRANDS.has(brand)) {
    return json({ ok: false, closed: true, error: SHOP_CLOSED_MESSAGE }, 503);
  }

  // Gate the wholesale shop HERE. The page hides prices from signed-out
  // visitors, but that is only a courtesy - this is the control, because a
  // browser can be told anything. The address is taken from the signed cookie,
  // never from the request body.
  let accountEmail = null;
  if (GATED_BRANDS.has(brand)) {
    const who = await verifyProSession(request, env);
    if (!who) {
      return json({ ok: false, needsAuth: true,
        error: 'Please sign in to your professional account before placing this order.' }, 401);
    }
    const r = await fsRead(env, 'pro_accounts');
    if (!r.ok) {
      return json({ ok: false, error: "We couldn't check your account just now - nothing was ordered. Please try again in a moment." }, 503);
    }
    const acc = (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) ? r.data[who] : null;
    const status = (acc && acc.status) || 'pending';
    if (status !== 'approved') {
      return json({ ok: false, needsApproval: true, status,
        error: status === 'blocked'
          ? 'This account cannot place orders. Please contact the salon on 1(868) 463-9306.'
          : 'Your account is still waiting to be approved by the salon. We will email you the moment it is.' }, 403);
    }
    accountEmail = who;
  }

  if (!name) return bad('Please enter your name.');
  if (!isPhone(phone)) return bad('Please enter a valid phone number.');
  if (!isEmail(email)) return bad('Please enter a valid email address.');
  if (deliveryMethod === 'delivery' && !address) return bad('Please enter a shipping address.');
  if (!paymentMethod) return bad('Please choose how you would like to pay.');
  // Cash on pick-up cannot apply to an order that is being delivered.
  if (paymentMethod === 'cash' && deliveryMethod !== 'pickup') {
    return bad('Cash on pick-up is only available if you are collecting the order.');
  }
  if (!agreed) return bad('Please confirm you have read the ordering policies and terms.');

  const raw = Array.isArray(body.items) ? body.items.slice(0, 60) : [];
  if (!raw.length) return bad('Your cart is empty.');

  // Reprice from the server's own list; ignore whatever the browser claimed.
  const byName = {};
  for (const [id, p] of Object.entries(PRO_PRICES)) byName[p.name] = { id, ...p };

  const items = [];
  for (const it of raw) {
    // Prefer the id; fall back to an exact name match so carts saved in a
    // visitor's browser before this change still check out correctly.
    let ref = PRO_PRICES[String(it && it.id)];
    let id = it && it.id;
    if (!ref && it && it.name && byName[it.name]) { ref = byName[it.name]; id = byName[it.name].id; }
    if (!ref) return bad('One of the items in your cart is no longer available.');
    const qty = Math.max(1, Math.min(99, parseInt(it.qty, 10) || 1));
    items.push({ id: Number(id), name: ref.name, price: ref.price, qty });
  }

  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const shipping = deliveryMethod === 'delivery' ? (island === 'tobago' ? SHIP_TOBAGO : SHIP_TRINIDAD) : 0;

  // Claim the discount atomically, the same way stock is claimed: the check
  // and the usage increment happen in one callback, so a code limited to one
  // use cannot be spent twice by two people submitting together. Released
  // again further down if anything after this point fails.
  let discount = 0, discountEntry = null, discountFailed = null, discountClaimed = false;
  if (discountCode) {
    const claim = await fsMutate(env, 'pro_discounts', doc => {
      discountFailed = null;              // fsMutate retries - never keep a stale verdict
      const verdict = checkDiscount(doc, discountCode, subtotal);
      if (!verdict.ok) { discountFailed = verdict.reason; return false; }
      discount = verdict.amount;
      discountEntry = { type: verdict.entry.type, value: verdict.entry.value };
      doc[verdict.code].used = (Number(doc[verdict.code].used) || 0) + 1;
    }, { emptyValue: {} });

    if (discountFailed) return json({ ok: false, badDiscount: true, error: discountFailed }, 400);
    if (!claim.ok) {
      return json({ ok: false, error: "We couldn't apply that discount just now - nothing was ordered. Please try again." }, 503);
    }
    discountClaimed = true;
  }

  const total = Math.round((subtotal - discount + shipping) * 100) / 100;

  // Hand a claimed discount back if the order does not go through, so the
  // customer is not left with a code that counts as spent on nothing.
  const releaseDiscount = async () => {
    if (!discountClaimed) return;
    discountClaimed = false;
    await fsMutate(env, 'pro_discounts', doc => {
      if (!doc || !doc[discountCode]) return false;
      doc[discountCode].used = Math.max(0, (Number(doc[discountCode].used) || 0) - 1);
    }, { emptyValue: {} });
  };

  // Reserve stock FIRST, before an invoice number is burned or an order saved.
  // The check and the decrement happen inside ONE fsMutate callback, which
  // re-runs on a write conflict, so two shoppers racing for the last unit can
  // never both pass the check. A product with no entry in levels is untracked
  // and sells without limit, which is what keeps the shop working for every
  // product Chel-C has not counted yet.
  let shortfall = null;
  const reserved = await fsMutate(env, 'pro_stock', st => {
    shortfall = null; // fsMutate retries - never carry a stale verdict forward
    if (!st || typeof st !== 'object' || Array.isArray(st)) {
      // Malformed document. Fail OPEN: refusing every sale would be worse than
      // not enforcing stock, and this is our own document, not user input.
      console.error('[stock] pro_stock is malformed - selling without limits');
      return false;
    }
    if (!st.levels || typeof st.levels !== 'object') st.levels = {};
    const levels = st.levels;

    for (const it of items) {
      const have = levels[String(it.id)];
      if (have === undefined || have === null) continue; // untracked
      const n = Number(have);
      if (!Number.isFinite(n) || n < it.qty) {
        shortfall = (Number.isFinite(n) && n > 0)
          ? `Only ${n} left of "${it.name}" - please lower the quantity.`
          : `"${it.name}" has just sold out.`;
        return false;
      }
    }
    for (const it of items) {
      const k = String(it.id);
      if (levels[k] !== undefined && levels[k] !== null) levels[k] = Number(levels[k]) - it.qty;
    }
    st.updated = new Date().toISOString();
  }, { emptyValue: { levels: {}, lowAt: 5 } });

  if (shortfall) { await releaseDiscount(); return bad(shortfall + ' Nothing was ordered.', 409); }
  if (!reserved.ok) {
    await releaseDiscount();
    return json({ ok: false, error: "We couldn't check stock with our server - nothing was ordered. Please try again." }, 503);
  }

  // Hand the reserved units back if a later step fails, so a crash between here
  // and the saved order cannot quietly eat stock that was never sold.
  const releaseStock = async () => {
    if (reserved.noop) return; // nothing was taken
    await fsMutate(env, 'pro_stock', st => {
      if (!st || typeof st !== 'object' || !st.levels) return false;
      let touched = false;
      for (const it of items) {
        const k = String(it.id);
        if (st.levels[k] !== undefined && st.levels[k] !== null) {
          st.levels[k] = Number(st.levels[k]) + it.qty;
          touched = true;
        }
      }
      if (!touched) return false;
      st.updated = new Date().toISOString();
    });
  };

  // Allocate the invoice number atomically - two simultaneous orders must never
  // be handed the same number.
  let invoiceNo = null;
  const counter = await fsMutate(env, 'pro_order_counter', () => false, { emptyValue: 0 });
  if (!counter.ok) {
    await releaseStock();
    await releaseDiscount();
    return json({ ok: false, error: "We couldn't reach our server to raise your invoice — nothing was ordered. Please try again." }, 503);
  }
  for (let attempt = 0; attempt < 4 && invoiceNo === null; attempt++) {
    const cur = await fsRead(env, 'pro_order_counter');
    if (!cur.ok) break;
    const next = (typeof cur.data === 'number' && !isNaN(cur.data) ? cur.data : 0) + 1;
    const w = await fsWrite(env, 'pro_order_counter', next, cur.updateTime);
    if (w.ok) invoiceNo = next;
    else if (!w.conflict) break;
  }
  if (invoiceNo === null) {
    await releaseStock();
    await releaseDiscount();
    return json({ ok: false, error: "We couldn't reach our server to raise your invoice — nothing was ordered. Please try again." }, 503);
  }

  const order = {
    id: Date.now(),
    invoiceId: BRAND_PREFIX[brand] + String(invoiceNo).padStart(6, '0'),
    brand,
    name, email, phone,
    deliveryMethod,
    island: deliveryMethod === 'delivery' ? island : null,
    address: deliveryMethod === 'delivery' ? address : null,
    items, subtotal, shipping, total,
    paymentMethod,
    discountCode: discountCode || null,
    discount,
    discountKind: discountEntry,
    accountEmail,
    // Recorded because the policies say an order confirms the customer had
    // the chance to read them. Worth being able to show when they agreed.
    agreedAt: new Date().toISOString(),
    status: 'pending',
    created: new Date().toISOString(),
  };

  const res = await fsMutate(env, 'pro_orders', list => { list.push(order); });
  if (!res.ok) {
    await releaseStock();
    await releaseDiscount();
    return json({ ok: false, error: "We couldn't confirm your order with our server — nothing was saved. Please try again, or call 1(868) 463-9306." }, 503);
  }

  // Hand back the levels that changed so the browser can show the new
  // availability immediately instead of waiting for the next page load.
  const stockAfter = {};
  const lv = (reserved.value && reserved.value.levels) || {};
  for (const it of items) if (lv[String(it.id)] !== undefined) stockAfter[it.id] = lv[String(it.id)];

  // Notify from here rather than from the browser. The old arrangement fired
  // the two emails from the shopper's page after checkout, so closing the tab
  // lost them. These are still best-effort: the order is already saved, and
  // the admin panel is the record that matters, so a mail failure is logged
  // and never shown to the shopper or allowed to fail the order.
  let emailed = false;
  if (mailProvider(env)) {
    emailed = true;
    const notify = (async () => {
      const to = (env.MAIL_TO_SALON && String(env.MAIL_TO_SALON).trim()) || 'lunasesthetics@gmail.com';
      const biz = proOrderBusinessEmail(order);
      const r1 = await sendMail(env, { to, subject: biz.subject, html: biz.html, text: biz.text });
      if (!r1.ok) console.error('[order] salon notification failed:', r1.reason);
      if (order.email) {
        const cl = proOrderClientEmail(order);
        const r2 = await sendMail(env, { to: order.email, subject: cl.subject, html: cl.html, text: cl.text });
        if (!r2.ok) console.error('[order] customer confirmation failed:', r2.reason);
      }
    })().catch(e => console.error('[order] notification error:', e && e.message));
    if (typeof waitUntil === 'function') waitUntil(notify);
  }

  // emailed tells the browser the server has this covered, so it does not
  // also send its own copy through EmailJS and double up.
  return json({ ok: true, order, stock: stockAfter, emailed });
}
