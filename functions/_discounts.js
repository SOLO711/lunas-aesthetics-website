// Discount code rules, shared by the order endpoint and the admin panel.
//
// A code is only ever applied on the server. The browser may show what it
// expects the discount to be, but the figure that reaches the invoice is
// calculated here from the stored code, because anything the page sends can
// be edited by the shopper.

export const DISCOUNT_TYPES = ['percent', 'fixed'];

export const normCode = s => String(s == null ? '' : s).trim().toUpperCase().slice(0, 40);

// Discounts come off the goods, never off the delivery charge - the courier
// has to be paid either way.
export function discountAmount(entry, subtotal) {
  if (!entry) return 0;
  const v = Number(entry.value) || 0;
  if (v <= 0) return 0;
  const raw = entry.type === 'percent' ? (subtotal * v) / 100 : v;
  // Never let a discount exceed the goods, which would make the order negative.
  return Math.round(Math.min(Math.max(raw, 0), subtotal) * 100) / 100;
}

// Returns { ok: true, entry } or { ok: false, reason } with wording that is
// safe to show a customer: it says why their code will not work, without
// revealing anything about codes they did not type.
export function checkDiscount(doc, code, subtotal, now = Date.now()) {
  const key = normCode(code);
  if (!key) return { ok: false, reason: 'Please enter a discount code or leave the box empty.' };
  const entry = doc && typeof doc === 'object' ? doc[key] : null;
  if (!entry) return { ok: false, reason: "That discount code wasn't recognised." };
  if (entry.active === false) return { ok: false, reason: 'That discount code is no longer active.' };

  if (entry.expires) {
    // Stored as a plain date. Treat it as valid through the end of that day.
    const end = Date.parse(String(entry.expires) + 'T23:59:59');
    if (!isNaN(end) && now > end) return { ok: false, reason: 'That discount code has expired.' };
  }

  const min = Number(entry.minOrder) || 0;
  if (min > 0 && subtotal < min) {
    return { ok: false, reason: `That code needs an order of at least TTD ${min.toFixed(2)} before delivery.` };
  }

  const max = Number(entry.maxUses) || 0;
  if (max > 0 && (Number(entry.used) || 0) >= max) {
    return { ok: false, reason: 'That discount code has already been fully used.' };
  }

  const amount = discountAmount(entry, subtotal);
  if (amount <= 0) return { ok: false, reason: "That code doesn't apply to this order." };

  return { ok: true, entry, code: key, amount };
}

export const describeDiscount = e =>
  e && e.type === 'percent' ? `${Number(e.value) || 0}% off` : `TTD ${(Number(e && e.value) || 0).toFixed(2)} off`;
