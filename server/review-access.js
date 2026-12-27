// THE BUYME REVIEWER'S KEY (Agent A, Commerce).
//
// BUYME's reviewer tests the voucher flow on staging herself: the buyer side,
// and cancelling and crediting vouchers in the admin. Neither existing key fits:
// the owner's sees everything, and the staff key sees no vouchers at all. So a
// third key, GIFT_REVIEW_KEY, gives the role 'reviewer' (server/index.js,
// requireAdmin). Unset, the role does not exist.
//
// What it reaches is decided HERE, for every admin route, in one place:
//
//   - An ALLOWLIST of method + path. Anything else under /api/admin is refused,
//     so a route added tomorrow is closed to her without anyone remembering this
//     file. tests/unit/gift-review-key.test.js walks every registered admin route
//     with her key to prove it.
//   - A route about one order reaches only an order the owner has MARKED for
//     review (collection.gift_review, set with PATCH /api/admin/collections/:id
//     { gift_review: true }, owner key only). Any other id answers 404 exactly
//     like an id that does not exist, so she cannot tell an unmarked order from
//     none at all.
//   - Even a marked order reaches her through collectionForReviewer: the order
//     reference, its status, its payment and its voucher records. No name, email,
//     phone, address, comment, words or photos.
//
// Matching is on the path Express would route: case-insensitive, trailing
// slashes ignored (see normalizeAdminPath in server/index.js for why that
// matters). The order id is read from the path as Express decodes it into
// req.params.id, so the id checked here is the id the handler acts on.

const ORDER = /^\/api\/admin\/collections\/([^/]+)\//i;

const ALLOWED = [
  // The page asks who she is before laying itself out.
  { methods: ['GET'], re: /^\/api\/admin\/whoami$/i },
  // The list, filtered to marked orders and stripped (index.js).
  { methods: ['GET'], re: /^\/api\/admin\/collections$/i },
  // An interrupted redemption on the order: what was in flight, and the ruling.
  { methods: ['GET', 'POST'], re: /^\/api\/admin\/collections\/[^/]+\/gift\/resolve$/i },
  // ביטול שובר / זיכוי שובר, and the lookup and ruling on an op left unknown.
  {
    methods: ['POST'],
    re: /^\/api\/admin\/collections\/[^/]+\/gift\/[^/]+\/(cancel|credit|op\/lookup|op\/resolve)$/i,
  },
];

function trimPath(p) {
  return String(p || '').replace(/\/+$/, '') || '/';
}

// The order id in the path, decoded as Express decodes req.params.id; null when
// the path names no order. An id that will not decode is refused as unmarked:
// a check that cannot be made fails closed.
const UNREADABLE = Symbol('unreadable id');
function orderIdOf(p) {
  const m = ORDER.exec(trimPath(p) + '/');
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return UNREADABLE;
  }
}

// → 'ok' | 'forbidden' | 'not_found'. `isMarked(id)` says whether the owner has
// opened that order to the reviewer.
function reviewerScope(method, pathname, isMarked) {
  const m =
    String(method || '').toUpperCase() === 'HEAD' ? 'GET' : String(method || '').toUpperCase();
  const p = trimPath(pathname);
  const rule = ALLOWED.find((r) => r.re.test(p));
  if (!rule || !rule.methods.includes(m)) return 'forbidden';
  const id = orderIdOf(p);
  if (id === UNREADABLE) return 'not_found';
  if (id != null && !isMarked(id)) return 'not_found';
  return 'ok';
}

const isMarkedCollection = (c) => !!(c && c.gift_review === true);

// The order as the reviewer sees it: what the voucher section and the payment
// line need, by name. A whitelist, so a field added to orders later stays out.
const ORDER_FIELDS = [
  'version',
  'total',
  'charged_total',
  'paid',
  'paid_at',
  'paid_method',
  'paid_approval_no',
  'paid_voucher_no',
  'paid_transaction_id',
  'gift_vouchers',
  'gift_settle',
];

function collectionForReviewer(c, { ref } = {}) {
  if (!c) return c;
  const order = c.order
    ? Object.fromEntries(ORDER_FIELDS.filter((k) => k in c.order).map((k) => [k, c.order[k]]))
    : null;
  return {
    id: c.id,
    order_no: c.order_no || null,
    ref: ref || c.order_no || c.id,
    created_at: c.created_at || null,
    status: c.status || null,
    gift_review: true,
    order,
  };
}

module.exports = { reviewerScope, isMarkedCollection, collectionForReviewer, ORDER_FIELDS };
