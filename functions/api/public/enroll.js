// POST /api/public/enroll
// Records a course enrolment from the contact form. The fee is looked up from
// the course catalogue server side rather than trusted from the browser.
import { fsRead, fsMutate, json, bad, clean, isEmail, isPhone , rateLimited } from '../../_lib.js';

// Trinidad dollars are the reporting currency: every revenue total in the admin
// panel (dashboard, analytics, enrolments) sums `amount` as TTD. A course priced
// in another currency is converted HERE so those totals stay in one currency and
// need no special cases. Update this one constant if the rate moves.
const USD_TO_TTD = 6.80;

// Pulls the number out of a free-text price like "TTD 5,000" or "USD 1,300".
// Note it strips every non-digit, so a price string must contain exactly ONE
// number - "USD 1,300 (approx TTD 8,840)" would parse as 13008840.
function parseAmount(str) {
  const n = parseFloat(String(str == null ? '' : str).replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : n;
}

// Works out what to record for a course fee. Returns the TTD figure used for
// reporting plus what was actually quoted, so a USD course is never silently
// flattened into TTD at 1:1.
function priceEnrolment(priceStr) {
  const raw = parseAmount(priceStr);
  const isUSD = /USD|US\$|(?:^|[^A-Z])\$/i.test(String(priceStr || ''));
  if (!isUSD || !raw) {
    return { amount: raw, currency: 'TTD', amountOriginal: raw, note: '' };
  }
  return {
    amount: Math.round(raw * USD_TO_TTD * 100) / 100,
    currency: 'USD',
    amountOriginal: raw,
    note: `Quoted USD ${raw.toLocaleString()} — recorded in TTD at ${USD_TO_TTD}`,
  };
}

export async function onRequestPost({ request, env }) {
  if (rateLimited(request, 'enroll', 6)) return bad('Too many requests. Please wait a few minutes and try again.', 429);

  let body;
  try { body = await request.json(); } catch { return bad('Malformed request'); }

  if (clean(body.website)) return json({ ok: true, ignored: true }); // honeypot

  const name = clean(body.name, 120);
  const phone = clean(body.phone, 40);
  const email = clean(body.email, 160);
  const course = clean(body.course, 200) || 'Unknown Course';
  // Which price tier the student picked, for the two master classes sold at
  // two prices. Recorded for Chel-C only - it never sets the fee, which is
  // still looked up from the course record below, so a tampered value cannot
  // change what anybody is charged.
  const option = clean(body.option, 120);

  if (!name) return bad('Please enter your name.');
  if (phone && !isPhone(phone)) return bad('Please enter a valid phone number.');
  if (email && !isEmail(email)) return bad('Please enter a valid email address.');

  const courses = await fsRead(env, 'courses');
  if (!courses.ok) return json({ ok: false, error: 'Unable to record your enrolment right now — please try again.' }, 503);
  // Match on the exact name first, then fall back to a normalised comparison.
  // Course names are typed by hand in the admin panel and used verbatim in the
  // ?course= links, so a stray trailing space or a hyphen typed where an em dash
  // belongs would otherwise silently record the enrolment with no fee at all.
  const norm = t => String(t || '')
    .replace(/[‐-―−]/g, '-')   // any dash-like character -> hyphen
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const list = courses.data || [];
  const matched = list.find(c => c && c.name === course)
               || list.find(c => c && norm(c.name) === norm(course));

  // A course with no record used to price silently at zero, so the enrolment
  // was taken and the money never showed up anywhere. Still accept it - never
  // turn a paying student away - but label it so it cannot be missed.
  const priced = matched
    ? priceEnrolment(matched.price)
    : {
        amount: 0, currency: 'TTD', amountOriginal: 0,
        note: 'ACTION NEEDED: no course record named "' + course + '", so the fee '
            + 'was not recorded. Set the amount on this row, then mark it paid.',
        unpriced: true,
      };

  const enrollment = {
    id: 'ce_' + Date.now(),
    name, phone, email,
    course,
    amount: priced.amount,               // always TTD - what the revenue totals use
    currency: priced.currency,           // what the student was actually quoted
    amountOriginal: priced.amountOriginal,
    enrolledDate: new Date().toISOString().split('T')[0],
    status: 'pending',
    option,
    // Put it at the front of the notes too. The admin table already shows
    // notes, so the choice is visible without a new column, and it survives
    // any export that takes the notes field.
    notes: [option ? 'Option chosen: ' + option : '', priced.note].filter(Boolean).join(' — '),
    unpriced: !!priced.unpriced,         // surfaced as a warning in the admin table
    source: 'website',
  };

  // Seat cap. A course with a numeric `seats` takes that many students and no
  // more; a course without one is uncapped, which is every other course, so
  // nothing changes for them.
  //
  // The count happens INSIDE the mutator on purpose. fsMutate re-reads the
  // document, applies this callback and writes with an updateTime precondition,
  // retrying on conflict - so counting here means the tally and the append see
  // the same snapshot. Checking before the call instead would let two students
  // submitting at the same moment both read nine taken and both become the
  // tenth. Returning false makes fsMutate a no-op: nothing is written.
  const cap = matched ? parseInt(matched.seats, 10) : 0;
  const capKey = matched ? norm(matched.name) : '';
  let capped = null;

  const res = await fsMutate(env, 'course_enrollments', list => {
    if (cap > 0) {
      // A cancelled enrolment releases its place; pending, confirmed and
      // completed all hold one.
      const taken = list.filter(
        e => e && norm(e.course) === capKey && e.status !== 'cancelled'
      ).length;
      if (taken >= cap) { capped = { taken, cap }; return false; }
    }
    list.unshift(enrollment);
  });

  // Refused for being full, not for failing. Said plainly so the form can tell
  // the student rather than showing them a success message for a seat they did
  // not get.
  if (capped) {
    return json({
      ok: false,
      full: true,
      course,
      cap: capped.cap,
      // a cap of one is a plausible setting, so do not say "all 1 seats"
      error: 'This course is fully booked — all '
         + (capped.cap === 1 ? '1 seat has' : capped.cap + ' seats have') + ' been taken. '
         + 'Your message has still reached us, so get in touch and we will let you know '
         + 'about the next available date.',
    }, 409);
  }

  if (!res.ok) return json({ ok: false, error: 'Unable to record your enrolment right now — please try again.' }, 503);

  return json({ ok: true, enrollment });
}
