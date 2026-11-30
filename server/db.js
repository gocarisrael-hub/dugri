// Tiny JSON-file store for the word-collection feature.
// Modeled on the meilon backend pattern: an in-memory object loaded at boot,
// mutated through helpers, and written to disk on every change. The data file
// lives under DATA_DIR (a persistent Railway volume in production) so it
// survives redeploys.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// The word-entry cap + its normalizer live in validate.js so the collection
// store, the wordlist pools and the routes all measure entries the same way.
const validate = require('./validate');
// Pure scheduling rules — including WHEN CHASING STOPS, which the due-queries
// below apply so a finished order can never be nudged again. reminders.js
// requires nothing, so this stays cycle-free.
const reminders = require('./reminders');
// Agent D's store block (server/stores/platform.js), spread into `db` below.
const platformStore = require('./stores/platform');
const commerceStore = require('./stores/commerce');
const deliveryLinkStore = require('./stores/delivery-link');
// The friend coupon's pure rules (code format, email, dates, admin sums), handed
// to commerceStore.friendCouponsBlock below. Requires nothing but node's crypto.
const friendCouponRules = require('./friend-coupons');
// Agent A: partner voucher pools (a reseller's single-use codes). The pure rules,
// and the store block spread into `db` below. Neither requires anything but
// node's crypto.
const voucherRules = require('./vouchers');
const vouchersStore = require('./stores/vouchers');
const giftVouchersStore = require('./stores/gift-vouchers');
// Reads words from per-collection files when the data file says they are there
// (docs/storage-plan.md, phase 1a). Requires only fs and path.
const wordFiles = require('./word-files');

const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_FILE = path.join(DATA_DIR, 'dugri-data.json');
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// Collections stay open for a full year — long enough that they effectively never
// expire within the order flow (a customer has all the time they need to gather
// and add words). Used for a new collection's expires_at.
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
// A collection with no words earns ONE nudge email this long after it was paid
// (or created, when unpaid): the buyer hasn't sent any words yet and production
// can't start until they do. See collectionsDueForReminder.
const REMINDER_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

// A PeleCard pay session only counts as "in flight" (and thus blocks the free
// coupon path) for a short window — a hosted-iframe session that isn't completed
// is abandoned/declined, and its callback never arrives to resolve it. Without a
// TTL a single closed modal would block every future free coupon forever.
const SESSION_TTL_MS = Number(process.env.PELECARD_SESSION_TTL_MS || 20 * 60 * 1000);
// Cap stored pay sessions, but ONLY ever evict RESOLVED ones — dropping an
// unresolved session would lose the amount a later completing callback needs to
// verify against, leaving a charged customer's order stuck unpaid.
const MAX_SESSIONS = Number(process.env.PELECARD_MAX_SESSIONS || 50);

// `order_seq` is the high-water mark behind the human order number (see
// nextOrderNo) — a plain counter so numbers are never reused, even after a
// collection is deleted.
const DEFAULTS = {
  collections: [],
  words: [],
  // Words the free quota refused, parked instead of thrown away — see the
  // held-word block near addWords. Absent from every file written before this
  // existed, which is exactly why DEFAULTS is spread UNDER the parsed JSON.
  held_words: [],
  coupons: [],
  // Friend coupons — personal single-use codes for people who add words. Kept
  // apart from `coupons` (see friendCouponsBlock in server/stores/commerce.js).
  friend_coupons: [],
  order_seq: 0,
  // Physical stock — see the block near stockSnapshot. Absent in every file
  // written before this existed, which is why nothing here may assume its shape.
  stock: {},
};

// Human-quotable order numbers: "DG-1001", "DG-1002", … A collection id is a
// UUID — fine as a database key, useless on a receipt or in a WhatsApp message
// ("what's your order number?" / "8f3c1a2e-…"). Every collection therefore also
// carries a SHORT sequential number, assigned once at creation and never reused.
// Starting at 1001 keeps every number the same width and doesn't advertise that
// the first customer was order #1.
const ORDER_NO_PREFIX = 'DG-';
const ORDER_NO_START = 1001;

// Owner-editable pricing lives in server/settings.js (the `pricing` section) so
// the per-version enable/price (and the struck `store_was`) change with NO deploy. This module
// reads it as the AUTHORITATIVE charge. settings.js requires nothing from db, so
// this import is cycle-free; it's wrapped so a broken settings module can never
// take the charge path down (we fall back to the built-in defaults below).
let settings = null;
try {
  settings = require('./settings');
} catch {
  settings = null;
}

// The built-in fallback pricing is DERIVED from the settings.js registry defaults
// (single source of truth — no pricing number is hardcoded here). `ORDER_PRICES`
// is also the canonical set of known versions. These are used when a runtime
// settings read fails; if the settings module itself failed to load the maps are
// empty and setOrder fails closed (rejects every version) rather than mischarge.
// pdf = digital PDF; pickup = printed + pickup at גלאור; delivery = door-to-door;
// custom = a "hand-designed just for you" bespoke game we design by hand.
// Every orderable version, and WHICH settings key carries its per-copy price.
//
// pickup and delivery deliberately share `pickup_price`: they are the same
// printed deck, and delivery is that deck PLUS shipping (delivery_fee, per box —
// see deliveryFeeFor) — not a second product. Giving delivery its own price key let the
// two drift apart, and made "the delivery price" ambiguous about whether it
// already contained postage. One product price, one shipping price, and the
// delivered price is their sum.
const VERSION_PRICE_KEY = {
  pdf: 'pdf_price',
  pickup: 'pickup_price',
  delivery: 'pickup_price',
  custom: 'custom_price',
};

function pricingDefaults() {
  const reg = (settings && settings.REGISTRY && settings.REGISTRY.pricing) || {};
  const prices = {};
  const enabled = {};
  const store = {};
  // The canonical version list comes from VERSION_PRICE_KEY, not from scanning
  // for `*_price` keys — delivery no longer has one of its own.
  for (const [version, key] of Object.entries(VERSION_PRICE_KEY)) {
    if (reg[key]) prices[version] = reg[key].default;
  }
  for (const key of Object.keys(reg)) {
    const m = /^(.+)_enabled$/.exec(key);
    if (m) enabled[m[1]] = reg[key].default === true;
    else if (key === 'store_was') store[key] = reg[key].default;
  }
  return { prices, enabled, store };
}
const { prices: ORDER_PRICES, enabled: DEFAULT_ENABLED, store: STORE_DEFAULTS } = pricingDefaults();

// Is a version currently offered? Reads the `<v>_enabled` flag from settings,
// falling back to the built-in launch default if a settings read fails.
function versionEnabled(version) {
  if (!Object.prototype.hasOwnProperty.call(ORDER_PRICES, version)) return false;
  try {
    return settings.get('pricing', version + '_enabled') === true;
  } catch {
    return DEFAULT_ENABLED[version] === true;
  }
}

// The NIS charge for a version — the AUTHORITATIVE amount. Reads `<v>_price` from
// settings; only a POSITIVE integer (>= 1) is honoured, otherwise it falls back to
// the built-in default (which is itself >= 1). This guarantees a base version
// total is never 0/negative even if a corrupt override slipped past validation.
function versionPrice(version) {
  const key = VERSION_PRICE_KEY[version];
  if (!key) return undefined;
  try {
    const p = settings.get('pricing', key);
    if (Number.isInteger(p) && p >= 1) return p;
  } catch {
    /* settings unavailable — use the built-in default below */
  }
  return ORDER_PRICES[version];
}

// Last-resort baked store display defaults, used only if the settings module
// itself failed to load (so the registry-derived STORE_DEFAULTS and ORDER_PRICES
// are empty). This guarantees the public projection never emits an `undefined`
// store price that would render as "undefined ₪" on the storefront.
const BAKED_STORE = { now: 199, store_was: 239 };

// The effective struck-through "before" price, `store_was`. Display-only (never
// charged), so 0 is allowed; a corrupt/non-integer override falls back to the
// registry default, and to the baked default if even that is unavailable.
function storeValue(key) {
  try {
    const v = settings.get('pricing', key);
    if (Number.isInteger(v) && v >= 0) return v;
  } catch {
    /* settings unavailable — use the built-in default below */
  }
  const d = STORE_DEFAULTS[key];
  return Number.isInteger(d) ? d : BAKED_STORE[key];
}

// The price the shop SHOWS: the per-copy price we CHARGE (`pickup_price`, shared
// by pickup and delivery — see VERSION_PRICE_KEY). Derived, never stored, so the
// storefront cannot advertise a number the checkout does not charge. There used
// to be an independently editable `store_now`; changing it alone made the site
// show 259 while buyers paid 239. A stale `pricing.store_now` override left on a
// volume is inert: the key is no longer registered and nothing here reads it.
function storeNow() {
  const p = versionPrice('pickup');
  return Number.isInteger(p) ? p : BAKED_STORE.now;
}

// --- sale mode ----------------------------------------------------------------
// The owner's one switch for the whole offer, resolved into what the storefront
// needs: { on, label, banner }. Two independent conditions must BOTH hold for
// `on` to be true:
//
//   1. the owner turned `sale_on` on, and
//   2. the struck price is genuinely higher than the price shown (was > now),
//      where `now` is the charged per-copy price (storeNow).
//
// (2) is not a nicety. `store_was` is display-only and freely editable, so a
// typo — or a `pickup_price` raised above a stale `store_was` — would leave the site
// striking through a price NOBODY is being saved from, i.e. advertising a
// discount that does not exist. Failing closed here means every surface goes
// quiet at once, because they all read this one flag.
//
// The banner text interpolates {now}/{was}/{saving} from the live prices so it
// stays true across a price change with no re-edit; an unreadable settings store
// falls back to the registry defaults, and an empty banner simply means "no
// strip" (a legal owner choice, not an error).
function saleInfo() {
  const now = storeNow();
  const was = storeValue('store_was');
  let on = false;
  let label = 'מחיר השקה';
  let banner = '';
  try {
    on = settings.get('pricing', 'sale_on') === true;
    const l = settings.get('pricing', 'sale_label');
    if (typeof l === 'string') label = l;
    const b = settings.get('pricing', 'sale_banner');
    if (typeof b === 'string') {
      banner = settings.interpolate(b, { now, was, saving: was - now });
    }
  } catch {
    /* settings unavailable — no sale (never claim a discount we can't verify) */
    return { on: false, label, banner: '' };
  }
  return { on: on && was > now, label, banner };
}

// The single source for the PUBLIC /api/pricing projection AND the charge path:
// both read these same functions, so what the buyer is SHOWN can never disagree
// with what the server CHARGES. Shape: { store:{now,was}, versions:{<v>:{enabled,
// price}} }.
function effectivePricing() {
  const versions = {};
  for (const v of Object.keys(ORDER_PRICES)) {
    versions[v] = { enabled: versionEnabled(v), price: versionPrice(v) };
  }
  return {
    // `store.now` is DERIVED from the charged per-copy price (storeNow), not a
    // setting of its own: shown and charged are one number.
    store: { now: storeNow(), was: storeValue('store_was') },
    // Whether the struck price / picture flags / home strip are shown at all.
    // `store.was` still travels when the sale is off: the number is display data,
    // and the client decides what to paint from `sale.on` alone.
    sale: saleInfo(),
    versions,
    // The fee for ONE box (see deliveryFee / deliveryFeeFor): an order pays it
    // once per box it ships in. The checkout needs it to show the same
    // arithmetic the server is about to perform.
    delivery_fee: deliveryFee(),
    // Where delivery takes longer, as a HEADLINE only — how many localities and
    // how long. Deliberately NOT the towns themselves: /api/pricing is fetched by
    // every storefront page for its prices, and a real courier list is thousands
    // of names, which none of those pages will ever print. The list has its own
    // endpoint (GET /api/delivery-exceptions), fetched only by the checkout,
    // which is the only surface that shows it.
    // `count` is what the checkout needs to decide whether the note exists at
    // all, so the note can be painted from this payload without the names.
    delivery_exceptions: (() => {
      const e = deliveryExceptions();
      return { count: e.towns.length, eta_days: e.eta_days };
    })(),
  };
}

// The out-of-the-way localities and their delivery time, as the checkout needs
// them: { towns: string[], eta_days: number }.
//
// An EMPTY towns array is the normal state and means "print nothing" — the note
// only exists once the owner has filled the list. Every failure mode lands
// there too: a missing key, a corrupt override, a non-string value. That
// direction is deliberate. Showing no note understates nothing (the standard
// delivery estimate beside it still stands), whereas a half-parsed list would
// print a longer wait next to towns that don't belong to it, which is a promise
// made to the wrong buyer.
function deliveryExceptions() {
  let towns = [];
  let etaDays = 11;
  try {
    const raw = settings.get('pricing', 'remote_towns');
    if (typeof raw === 'string') {
      towns = raw
        .split('\n')
        .map((t) => t.trim())
        .filter(Boolean);
      // De-duplicate, preserving the owner's order: she edits this by hand and a
      // town pasted twice is a typo, not an instruction.
      towns = towns.filter((t, i) => towns.indexOf(t) === i);
    }
  } catch {
    /* settings unavailable — no note rather than a guessed one */
  }
  try {
    const d = settings.get('pricing', 'remote_eta_days');
    if (Number.isInteger(d) && d > 0) etaDays = d;
  } catch {
    /* keep the default */
  }
  return { towns, eta_days: etaDays };
}

// --- copies -------------------------------------------------------------------
// An order may contain several copies of the SAME game: identical decks printed
// from one word list. Each copy is charged the full per-version price. How the
// shipping is charged depends on how the copies travel — see "boxes" below.
//
// There is deliberately NO business cap on copies (the owner asked for none).
// This bound is input validation, not policy: it stops a slipped keypress — 555
// where 5 was meant — from becoming a five-figure charge attempt.
const MAX_COPIES = Number(process.env.MAX_COPIES || 999);

// How an order's words are laid onto cards — the owner picks one per order, in
// the order dialog next to the seed pool. These MUST stay the strings
// generator/pack.py accepts (its ORDERS), because they are passed to the child
// verbatim as --order=<value>; null means the default blend, which is what every
// order did before this existed.
const CARD_ORDERS = ['random', 'personal-first', 'by-script', 'exact'];

// An order's HFD shipment records, one per box, as a list — whichever shape the
// order was written in. An order booked before shipments were per box carries a
// single `order.hfd`; that is box 1 of a one-item list.
function hfdShipments(order) {
  if (!order) return [];
  if (Array.isArray(order.hfd_shipments)) return order.hfd_shipments;
  if (order.hfd && typeof order.hfd === 'object') return [{ ...order.hfd, box: 1 }];
  return [];
}

// The shipping fee for ONE box. Only a NON-NEGATIVE integer is honoured; anything
// else falls back to 0, so a corrupt override can never inflate a charge.
// What an order pays for shipping is this times its box count — see deliveryFeeFor.
function deliveryFee() {
  try {
    const v = settings.get('pricing', 'delivery_fee');
    if (Number.isInteger(v) && v >= 0) return v;
  } catch {
    /* settings unavailable — no fee rather than a guessed one */
  }
  return 0;
}

// An in-flight Meta report older than this died with the process that started
// it. Comfortably longer than META_CAPI_TIMEOUT_MS (6s) plus a slow boot.
const META_REPORT_STALE_MS = Number(process.env.META_REPORT_STALE_MS || 5 * 60 * 1000);

// How long a report is still worth sending at all. Meta rejects a Purchase whose
// event_time is more than seven days old, so past this the retry will never go
// out — and the buyer's device details, which exist for nothing else, stop
// having any purpose.
//
// The same number is used for both windows, but they are NOT the same window:
// staleMetaReports ages an order from `paid_at`, sweepMetaCtx ages the details
// from `ctx.seen_at`, which was captured at pay/init. seen_at is always the
// earlier of the two, so there is a sliver — from seen_at+7d to paid_at+7d — in
// which a report is still sweepable but its device details are already gone, and
// the retry goes out with no ip/ua/fbp/fbc and a fallback source_url. That
// sliver is exactly the gap between opening the card form and the charge
// landing, which is minutes for anyone who actually pays. Nothing CAPS it,
// though: SESSION_TTL_MS bounds only the free-coupon in-flight guard, and the
// PeleCard callback finds its session by token with no age check at all, so a
// callback that arrives hours late is still honoured and the sliver is however
// long that gap was. It is a weaker match on a sale at the very edge of the
// window, never a lost one: external_id is always present.
const META_REPORT_MAX_AGE_MS = Number(
  process.env.META_REPORT_MAX_AGE_MS || 7 * 24 * 60 * 60 * 1000
);

// And for a checkout that was NEVER PAID: no report is ever owed for it, so the
// details are dead the moment the buyer walks away from the card form. This is
// the common case, not the edge one — most people who open a payment modal do
// not finish — and without a life of its own every one of them would leave an IP
// and a user-agent in the store forever.
const META_CTX_UNPAID_TTL_MS = Number(process.env.META_CTX_UNPAID_TTL_MS || 24 * 60 * 60 * 1000);

// HOW LONG A FAILED REPORT WAITS BEFORE THE NEXT TRY, by attempt number.
//
// The first retry is immediate, and deliberately: the commonest transient
// failure is a send that died inside the payment callback, and the buyer's own
// confirmation page — loading seconds later, and knowing things the callback did
// not — is the best-placed thing to fix it. Everything after that backs off,
// because the failure most likely to REPEAT is a token that is expired or scoped
// wrong, and without a brake every paid order in the seven-day window would be
// re-sent on every boot and on every confirmation-page reload, at two
// whole-store writes an attempt. Capped rather than unbounded so a fixed token
// still recovers on its own within hours — which is a promise only because the
// sweep is armed on an interval, not just at boot (see armMetaCapiTimers): a
// backoff nothing wakes up for is not a backoff, it is an abandonment.
const META_RETRY_BACKOFF_MS = [0, 60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000, 2 * 3600 * 1000];
const META_RETRY_BACKOFF_MAX_MS = 6 * 3600 * 1000;
const metaRetryDelay = (tries) => {
  const wait = META_RETRY_BACKOFF_MS[Math.max(0, tries - 1)];
  return wait === undefined ? META_RETRY_BACKOFF_MAX_MS : wait;
};

// May this order's Meta report be (re)claimed? Not once it has finally succeeded
// or finally failed, not while a send started moments ago is still running, and
// not before the backoff from the last failure is up.
function claimable(report, now = Date.now()) {
  if (!report) return true;
  if (report.ok || report.permanent) return false;
  const next = report.next_at ? Date.parse(report.next_at) : NaN;
  if (Number.isFinite(next) && now < next) return false;
  if (!report.at) return true;
  const at = Date.parse(report.at);
  return !Number.isFinite(at) || now - at >= META_REPORT_STALE_MS;
}

// The buyer's device details, gone. Called when a report ENDS — and, because
// plenty of checkouts never produce a report at all, also by sweepMetaCtx below,
// which is what actually bounds how long these can exist.
function dropMetaCtx(c) {
  if (c && c.order && c.order.pelecard) delete c.order.pelecard.meta_ctx;
}

// The same details kept OUT of an outbound copy, without touching the stored
// one — the store still needs them until the report is done.
function withoutMetaCtx(order) {
  if (!order.pelecard || !order.pelecard.meta_ctx) return order;
  const { meta_ctx, ...pelecard } = order.pelecard;
  void meta_ctx;
  return { ...order, pelecard };
}

// Add one PeleCard init handshake to a session holder and hand the holder back.
//
// Factored out because there are two holders now: the order itself, and the
// shipping upgrade a buyer can buy on top of an already-paid order. They are
// separate purchases with separate amounts, so they need separate session lists —
// but the rules for keeping a list (dedupe by token, never evict an unresolved
// session, per-session timestamp and amount) are the payment protocol and must
// not be able to drift between the two.
// WHAT A PAY SESSION WAS PRICED AGAINST: the parts of the order (or of the
// shipping upgrade) that decide what it costs, as one comparable string. Stored
// on the session at pay/init and compared when a charge settles it, so a charge
// made in an old pay window cannot pay for an order the buyer has since changed —
// a 79 ₪ PDF window closed, the order switched to delivery, and the old charge
// arriving later. Null for nothing to price.
// WHAT IS BEING BOUGHT, not what it costs. The amount is already checked exactly,
// against that session's own `charged_total`, so this only has to answer "is this
// still the same purchase?". Deliberately NOT the delivery fee or the total: those
// move with live settings on any re-submit, and refusing a verified charge because
// the owner changed the fee meanwhile means money taken and the order left unpaid.
// The case this exists for still fails, because it changes `version`: a 79 ₪ PDF
// window closed, the order switched to delivery, the old charge arriving later.
function orderPriceKey(order) {
  if (!order) return null;
  return ['order', order.version, Number(order.quantity) || 1, Number(order.unit_price)].join('|');
}
function shippingPriceKey(shipping) {
  if (!shipping) return null;
  return ['shipping', Number(shipping.fee)].join('|');
}

function pushPaySession(
  holder,
  {
    paramToken,
    transactionId,
    charged_total,
    coupon,
    discount_pct,
    metaCtx,
    provider,
    priceKey,
    feeAtInit,
    voucherCredit,
    gift,
  }
) {
  const p = holder || { sessions: [] };
  if (!Array.isArray(p.sessions)) p.sessions = [];
  // What the BUYER's own request to pay/init carried: their IP, their browser,
  // Meta's first-party cookies, the ad they landed on. Kept on the handshake
  // holder (which setOrder preserves) because the sale is reported to Meta from
  // the PAYMENT CALLBACK — a request made by PeleCard's server, where the buyer's
  // browser is nowhere to be found. Written only while the Conversions API is
  // actually armed, so a shop that never reports to Meta never stores it.
  if (metaCtx) p.meta_ctx = metaCtx;
  if (paramToken && !p.sessions.some((s) => s.token === paramToken)) {
    p.sessions.push({
      token: paramToken,
      // Always a real number so the callback never verifies against undefined.
      charged_total: Number(charged_total),
      coupon: coupon ? normCode(coupon) : null,
      discount_pct: discount_pct != null ? discount_pct : null,
      transaction_id: transactionId || null,
      // Which card provider opened this session. The holder is still called
      // `pelecard` (every reader of it predates a second provider), but a session
      // opened on Tranzila settles only through Tranzila's notify. Absent on
      // sessions written before Tranzila, which were all PeleCard.
      provider: provider || 'pelecard',
      // orderPriceKey / shippingPriceKey at pay/init (Tranzila checks it).
      price_key: priceKey || null,
      // The delivery fee this window quoted. DATA, and deliberately NOT part of
      // `price_key`: a fee that moved must never refuse a verified charge — that
      // was the false refusal the key narrowing removed. It is kept so settlement
      // can notice the move and TELL the owner, because the order is marked paid
      // with a `total` that no longer equals what the card was charged and nobody
      // would otherwise know. Null when the purchase carries no fee.
      fee_at_init: Number.isFinite(Number(feeAtInit)) ? Number(feeAtInit) : null,
      // What a partner voucher took off this window's charge (shekels), or null
      // for no voucher. Kept so the settle path can recompute this window's charge
      // (expectedChargeNow) and so the order records the credit it was sold at.
      voucher_credit: Number(voucherCredit) > 0 ? Number(voucherCredit) : null,
      // BUYME gift vouchers this window's charge leaves room for: [{ id, last4,
      // amount }] (hold ids, never codes) and their sum. Redeemed once the card
      // part settles (settleVerifiedPayment). Absent without vouchers.
      ...(Array.isArray(gift) && gift.length
        ? {
            gift,
            gift_total: Math.round(gift.reduce((s, g) => s + Number(g.amount) * 100, 0)) / 100,
          }
        : {}),
      resolved: false,
      // Per-session timestamp: bounds the in-flight window (see TTL) and is the
      // basis for evicting only OLD, RESOLVED sessions when over the cap.
      initiated_at: nowIso(),
    });
    // Bound growth, but NEVER evict an unresolved session — a payment completed
    // on any still-open modal must always find its own amount to verify. Drop
    // oldest RESOLVED sessions only; if all are unresolved, keep them all.
    if (p.sessions.length > MAX_SESSIONS) {
      let toDrop = p.sessions.length - MAX_SESSIONS;
      p.sessions = p.sessions.filter((s) => {
        if (toDrop > 0 && s.resolved) {
          toDrop -= 1;
          return false;
        }
        return true;
      });
    }
  }
  p.last_transaction_id = transactionId || p.last_transaction_id || null;
  p.initiated_at = nowIso();
  return p;
}

// --- PHYSICAL STOCK -----------------------------------------------------------
// The things that run out. Boards are printed in batches per design and a deck
// cannot ship without one; boxes, thank-you notes and stickers are the packing.
// Nothing in the software consumed any of it before, so "how many Santorini
// boards are left?" was a question answered by walking to the shelf.
//
// WHAT COUNTS AS USING ONE: marking an order READY. That is the moment the deck
// comes back from Galor and gets packed, which is when a board, a box and a note
// physically leave the shelf. It is a TOGGLE (db.setOrderReady), so un-marking a
// row pressed by mistake puts the same things back — see applyOrderStock.
//
// THE OPENING COUNT, as the owner counted the shelf. Keyed by the design's
// HEBREW NAME because that is what she counted, not by theme key: two of these
// designs do not exist in this checkout at all (their templates live on the
// Railway volume), so a key-based seed would silently skip them. Resolved
// against the live theme list the first time each design is seen, and stored by
// THEME KEY from then on — so renaming a design afterwards moves its stock with
// it rather than starting a second pile.
const INITIAL_BOARD_STOCK = {
  סנטוריני: 40,
  קליפורניה: 40,
  פריז: 40,
  דני: 30,
  אואזיס: 20,
  סיישל: 15,
  טוקיו: 5,
  טריפה: 5,
  ברוקלין: 5,
  מרקאנה: 5,
};

// The packing supplies, and how many of each one order eats.
//
// `per_order` is a NUMBER the owner can change, not a rule baked into the code,
// because the packing changes faster than a deploy does. It is also how the one
// genuine ambiguity in the brief is left to her rather than guessed at: she named
// boxes, stickers and thank-you notes, and then said an order uses "a thank-you
// note, a packaging and the board" — so stickers start at 0 per order, visibly,
// with a field she can put a 1 in if they should have been counted all along. A
// wrong guess here would drift her count quietly, which is the one thing an
// inventory must never do.
const SUPPLY_DEFAULTS = [
  { key: 'packaging', label: 'קופסאות אריזה', count: 139, per_order: 1 },
  { key: 'thankyou', label: 'פתקי תודה', count: 80, per_order: 1 },
  { key: 'stickers', label: 'מדבקות', count: 80, per_order: 0 },
];

// Stock is allowed to go NEGATIVE. That is deliberate: a negative number is the
// truthful statement "you have shipped more of these than you told me you had",
// which is a thing the owner needs to see and correct. Clamping at zero would
// hide it and then quietly under-count every restock afterwards.
function stockInt(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : dflt;
}

// Coerce anything a client might send into a usable copy count. Absent/garbage
// means 1 — never 0 (a 0-copy order would charge only shipping) and never a
// float (0.5 copies would undercharge).
function sanitizeQuantity(q) {
  const n = Number(q);
  if (!Number.isFinite(n)) return 1;
  const i = Math.floor(n);
  if (i < 1) return 1;
  return Math.min(i, MAX_COPIES);
}

// --- boxes --------------------------------------------------------------------
// A multi-copy PRINTED order (pickup or delivery) goes out either as one box per
// copy — the default, because copies are usually gifts for different people — or
// with every copy in ONE box, which the buyer ticks at checkout. The choice is
// `order.one_box`:
//
//   false     — one box per copy: N stickers, N HFD shipments, and (for delivery)
//               the per-box fee N times.
//   true      — one box: one sticker, one shipment, the fee once.
//   ABSENT    — an order placed before the choice existed. TWO rules, on purpose
//               (the owner's decision): its FULFILMENT is a box per copy — N
//               stickers, N shipments, because N decks do not fit one label — but
//               its MONEY is what it was sold at, the fee once. Nothing re-prices
//               it. So there are two counts below, and each caller uses the one
//               it means: boxesFor for the fee, orderBoxes for the labels.
//
// A single copy is one box whatever the flag says, and a digital or custom order
// has no box at all — the flag is stored but means nothing there.
const BOX_VERSIONS = ['pickup', 'delivery'];

// The flag as stored: a real boolean, or undefined for "not stated". Anything else
// a client sends ('yes', 1, null) is "not stated" rather than a guess.
function sanitizeOneBox(v) {
  return typeof v === 'boolean' ? v : undefined;
}

// How many boxes the SHIPPING FEE is charged for. Only an explicit `false`
// multiplies it, so an order that predates the flag keeps the fee it was sold at.
function boxesFor(quantity, oneBox) {
  return oneBox === false ? sanitizeQuantity(quantity) : 1;
}

// How many boxes this order is PACKED in: the stickers and the HFD shipments both
// read this. Only an explicit `true` puts the copies together — an order from
// before the choice is a box per copy (see above). 0 when nothing is physical.
function orderBoxes(order) {
  if (!order || !BOX_VERSIONS.includes(order.version)) return 0;
  return order.one_box === true ? 1 : sanitizeQuantity(order.quantity || 1);
}

// THE shipping charge for an order: the per-box fee times the box count, for a
// delivery; 0 for anything else. Every place that prices shipping goes through
// this, so the checkout, the pay window, the admin edit and the post-payment
// upgrade cannot disagree about it.
function deliveryFeeFor(version, quantity, oneBox) {
  return version === 'delivery' ? deliveryFee() * boxesFor(quantity, oneBox) : 0;
}

// THE authoritative charge for an order. The browser never sends a total — it
// sends at most a version, a copy count and the box choice, and this recomputes
// from settings. `unitPrice` overrides the settings price for an order that
// carries its own quoted per-copy price (an admin custom quote must keep the
// price it was quoted at, even if settings move afterwards). `oneBox` omitted
// means one box — the fee once, which is what every caller before boxes meant.
function orderTotal(version, quantity, unitPrice, oneBox) {
  const unit = Number.isInteger(unitPrice) && unitPrice >= 1 ? unitPrice : versionPrice(version);
  return unit * sanitizeQuantity(quantity) + deliveryFeeFor(version, quantity, oneBox);
}

// WHAT A PARTNER VOUCHER TAKES OFF THIS ORDER, in shekels: one copy, at most
// today's pickup price, never more than the game money (server/vouchers.js has
// the per-version reasoning). Read by pay/init when it prices a voucher, and
// stored on the pay session, so the settle path checks the charge against the
// credit the buyer was actually quoted.
function voucherCreditFor(order) {
  if (!order) return 0;
  const fee =
    Number.isInteger(order.delivery_fee) && order.delivery_fee > 0 ? order.delivery_fee : 0;
  const unit =
    Number.isInteger(order.unit_price) && order.unit_price >= 1
      ? order.unit_price
      : versionPrice(order.version);
  return voucherRules.voucherCredit({
    unitPrice: unit,
    pickupPrice: versionPrice('pickup'),
    gameMoney: Math.max(0, Number(order.total) - fee),
  });
}

// --- free word quota ---------------------------------------------------------
// THE DECK CAP. A standard deck is 412 words — 103 word cards of four, which is
// generator/topup.py's TARGET and what site/collect.html has always shown as
// "מקסימום" on the counter. Until the cap landed, that label was the only thing enforcing
// it: the input stayed live past 412, the server had no ceiling at all, and five
// orders reached production oversized (417, 423 …). The generator keeps every
// personal word by design, so those printed as bigger decks — 212 pages instead
// of 208 — on a fixed price.
//
// A ceiling the page claims and the server does not hold is not a ceiling. This
// is the number, in one place, for the store, the routes and the tests.
//
// GRANDFATHERED, never trimmed: a collection already over the cap keeps every
// word it has. The cap governs what may be ADDED, and silently deleting words a
// customer wrote is a worse failure than a slightly larger deck. Those orders are
// the ONE case where the printed deck is not 104 cards, and they are all at the
// default split — nothing else existed when they were placed. pack.pack still
// grows the deck for them and refuses to grow it for anything else
// (pack._refuse_oversize), so the exception stays where it was made.
//
// THE DECK IS ALWAYS 104 CARDS otherwise. What the buyer moves is the SPLIT
// between pawn cards and word cards: four players fill one pawn card, and each
// pawn card costs one word card, which is four words.
//
//     4 players   1 pawn card    103 word cards   412 words
//     8 players   2 pawn cards   102 word cards   408 words
//    12 players   3 pawn cards   101 word cards   404 words
//    16 players   4 pawn cards   100 word cards   400 words
//
// Mirrors generator/pack.py (DECK_CARDS / word_cards / deck_words), which is
// what actually lays the deck out. The two are a pair: change one and the
// buyer's counter stops describing the deck she receives.
const DECK_CARDS = 104;
const PER_CARD = 4;
const PLAYERS_MIN = 4;
const PLAYERS_MAX = 16;

// A stored player count, coerced. Absent, junk, NaN, Infinity — anything with no
// number in it at all — is the DEFAULT, which is both the smallest legal value
// and what every order placed before this existed means.
//
// A number BETWEEN the steps rounds UP, because a pawn card seats four and a
// party of ten needs three of them: rounding to the nearest would seat 10 and 13
// on twelve pawns but seat 14 on sixteen, which is neither consistent nor
// anything a player can be told. Up is the only rule that always seats everyone
// she named. It costs her the word cards those seats come out of — 10 players is
// charged as 12 — so the route ANSWERS with the count it stored and the ceiling
// that goes with it ({ players, deck_words }) rather than letting the page go on
// showing the number she typed. The control only ever sends the four steps; this
// is the contract for everything that is not that control.
function sanitizePlayers(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return PLAYERS_MIN;
  const stepped = Math.ceil(n / PER_CARD) * PER_CARD;
  return Math.max(PLAYERS_MIN, Math.min(PLAYERS_MAX, stepped));
}

// How many players this collection's deck is laid out for.
function playersFor(collection) {
  return sanitizePlayers(collection && collection.players);
}

// …as pawn cards, which is the unit the generator takes (--pawn-cards).
function pawnCardsFor(collection) {
  return playersFor(collection) / PER_CARD;
}

// …and what is left for words. THE number the buyer's counter counts up to and
// the ceiling addWords enforces.
function deckWordsFor(collection) {
  return (DECK_CARDS - pawnCardsFor(collection)) * PER_CARD;
}

const DECK_WORDS = (DECK_CARDS - PLAYERS_MIN / PER_CARD) * PER_CARD;

// A collection may gather `pricing.free_word_limit` words before payment; past
// that, adding is blocked until the order is paid. Both knobs are owner-editable
// (see the pricing registry). A corrupt/non-integer override falls back to the
// registry default rather than to "no limit" OR to 0 — a 0 would lock every
// collection at its first word.
const FREE_WORD_LIMIT_DEFAULT = (() => {
  const reg = (settings && settings.REGISTRY && settings.REGISTRY.pricing) || {};
  const d = reg.free_word_limit && reg.free_word_limit.default;
  return Number.isInteger(d) && d >= 1 ? d : 20;
})();

function freeWordLimit() {
  try {
    const v = settings.get('pricing', 'free_word_limit');
    if (Number.isInteger(v) && v >= 1) return v;
  } catch {
    /* settings unavailable — use the built-in default below */
  }
  return FREE_WORD_LIMIT_DEFAULT;
}

// Is the quota ENFORCED right now? Off => the counter still shows but adds are
// never blocked. Fails closed to the registry default (on) only if the read throws.
function freeLimitEnforced() {
  try {
    return settings.get('pricing', 'lock_after_free_limit') === true;
  } catch {
    return true;
  }
}

// The quota state for one collection, given its current word count.
//   applies   — is this collection subject to the quota at all? Collections
//               created BEFORE the feature shipped carry no `free_limit_applies`
//               stamp and are grandfathered in (never locked). A paid order is
//               likewise exempt — payment is exactly what lifts the gate.
//   remaining — how many more words may still be added (Infinity when exempt).
//   locked    — the gate is closed right now: adding anything is refused.
function freeLimitState(c, count) {
  const limit = freeWordLimit();
  const paid = !!(c && c.order && c.order.paid);
  const applies = !!(c && c.free_limit_applies) && !paid && freeLimitEnforced();
  const n = Number.isInteger(count) ? count : 0;
  return {
    limit,
    applies,
    paid,
    remaining: applies ? Math.max(0, limit - n) : Infinity,
    locked: applies && n >= limit,
  };
}

// --- held words --------------------------------------------------------------
// Words the quota refused are PARKED, not discarded. Before this, a 150-word
// paste onto a collection with 15 free slots stored 15 and dropped 135 on the
// floor; the page kept the text in the textarea, which survives exactly until
// the buyer leaves for the payment page and comes back to a reloaded tab. That
// is precisely the moment they were told to leave, so the typing they cared
// most about was the typing most likely to die.
//
// Held words live in their OWN array, never in `_db.words`. That is the whole
// safety property: every reader of the word list (the count, the public view,
// the CSV, the generator) keeps seeing only paid-for words without knowing this
// feature exists. They cross over in exactly one place — releaseHeld() — which
// payment is the ordinary trigger for.
//
// The cap stops the bucket from becoming free unlimited storage for anyone who
// never intends to pay. 500 matches the per-request ceiling on POST /words and
// whatsapp.MAX_WORDS, so no single legitimate paste can hit it.
const MAX_HELD_WORDS = 500;

// Move every held word for a collection into the real list. The ONE place a
// held word becomes a real one. Re-dedupes against the live list on the way
// through, because the quota may have been raised (or the gate switched off)
// while words sat here, letting the buyer add a word by hand that is also held.
// Original `created_at` is preserved so released words keep their true place in
// the chronological list rather than all landing at the payment timestamp.
// Returns how many crossed over. Does NOT save — callers batch that.
function releaseHeld(id) {
  const mine = _db.held_words.filter((w) => w.collection_id === id);
  // `removed` is deliberately separate from `moved`: the bucket is emptied even
  // when nothing crosses over (every held word lost to a duplicate), and a caller
  // that saved only on `moved` would leave the emptied bucket unpersisted — the
  // held block would come back from disk on the next restart.
  if (!mine.length) return { moved: 0, removed: 0 };
  const existing = new Set(_db.words.filter((w) => w.collection_id === id).map((w) => w.norm));
  let moved = 0;
  for (const w of mine) {
    if (existing.has(w.norm)) continue;
    existing.add(w.norm);
    _db.words.push({
      id: w.id,
      collection_id: id,
      text: w.text,
      norm: w.norm,
      added_by: w.added_by || null,
      created_at: w.created_at,
    });
    moved += 1;
  }
  // Emptied whether or not every word crossed: a held word that lost a race to
  // its own duplicate is finished either way, and leaving it would resurrect it
  // on the next release.
  _db.held_words = _db.held_words.filter((w) => w.collection_id !== id);
  return { moved, removed: mine.length };
}

// No data file → a new, empty store. A data file that exists but cannot be read
// or parsed → REFUSE TO BOOT. This used to start an empty store instead, and the
// first save (a page view's order-number backfill, a new collection) then renamed
// that emptiness over the real file: every order and every word, gone, on a volume
// with no backups. Throwing keeps the file exactly where it is; the process exits,
// Railway restarts it, and it refuses again until someone looks.
//
// A copy is kept aside first (dugri-data.unreadable-<hash>.json), so the bytes
// survive even if someone then deletes the bad file to get the site up. Named by a
// hash of the content, so a restart loop does not fill the volume with copies.
function loadDb() {
  if (!fs.existsSync(DB_FILE)) return { ...DEFAULTS };
  let raw;
  let parsed;
  try {
    raw = fs.readFileSync(DB_FILE);
    parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('the top level is not an object');
    }
  } catch (err) {
    let aside = null;
    if (raw) {
      const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
      aside = path.join(DATA_DIR, `dugri-data.unreadable-${hash}.json`);
      try {
        if (!fs.existsSync(aside)) fs.copyFileSync(DB_FILE, aside);
      } catch (copyErr) {
        aside = `(copy failed: ${copyErr.message})`;
      }
    }
    const msg =
      `[db] REFUSING TO BOOT: ${DB_FILE} exists but cannot be read (${err.message}). ` +
      `Nothing was written over it.` +
      (aside ? ` A copy is at ${aside}.` : '') +
      ` Repair or restore the file, or move it away to start an EMPTY store on purpose ` +
      `(RAILWAY_SETUP.md, "Data file will not load").`;
    console.error(msg);
    throw new Error(msg);
  }
  // Words may live in per-collection files instead (server/word-files.js). This
  // is OUTSIDE the catch on purpose: a word file that cannot be read stops the
  // boot with its own error, never starting those collections empty.
  return { ...DEFAULTS, ...wordFiles.pickWordSource(parsed, DATA_DIR) };
}

let _db = loadDb();

function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Write to a temp file then rename over the real one. rename() on the same
  // filesystem is atomic, so a crash mid-write can never leave a truncated or
  // corrupt data file — readers always see either the old file or the new one.
  // A fixed temp name (not per-pid) means the next save overwrites any leftover
  // from a crash in the write→rename window, so orphan temps can't accumulate.
  // Safe because saveDb is synchronous and the service runs a single process.
  //
  // COMPACT, not indented. The whole store is rewritten on every save and the
  // server is frozen while it happens, so every byte is paid on every word and
  // every order: indentation was ~20% of the file and of the time (33 → 27 MB,
  // 85 → 73 ms at 1,000 orders of 100 words; 1,073 → 799 ms at 10,000 — see the
  // PR that made this change). loadDb is JSON.parse, which reads the old indented
  // file and this one alike; the first save after a deploy rewrites it compact.
  //
  // Synchronous on purpose: when a mutator returns, its write has reached the
  // file, so a route that answers after it never acknowledges something a
  // restart would lose. There is no fsync — survives a crashed or redeployed
  // process, not a lost machine — exactly as before this change.
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(_db), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

// Claim the next order number, advancing the stored counter. Callers must save.
function nextOrderNo() {
  const seq = Number.isFinite(_db.order_seq) ? _db.order_seq : 0;
  _db.order_seq = Math.max(seq, ORDER_NO_START - 1) + 1;
  return ORDER_NO_PREFIX + _db.order_seq;
}

// One-time backfill for collections created BEFORE order numbers existed. Runs
// at boot, oldest first, so the numbering follows the order the collections were
// actually placed in. A no-op (and no write) once every row has one.
function backfillOrderNumbers() {
  const missing = _db.collections.filter((c) => c && !c.order_no);
  if (!missing.length) return;
  missing.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  for (const c of missing) c.order_no = nextOrderNo();
  saveDb();
}

backfillOrderNumbers();

// One-time migration for orders stamped by the FIRST cut of the Meta report,
// which recorded only `meta_reported_at`: a flag that says "a send was claimed",
// with no way to say whether Meta ever answered.
//
// The current code reads such an order as never-claimed (claimable(undefined) is
// true), so one reload of that buyer's confirmation page would send Meta a sale
// it already has.
//
// AND THE STAMP CANNOT SAY WHETHER META EVER ANSWERED. That build set
// meta_reported_at BEFORE the request left and removed it again from the .then
// and the .catch, so a surviving stamp means either "Meta took it" or "the
// process died between the claim and the answer" — which is the mid-flight case
// the current design exists to recover. Carrying it across as a SUCCESS would
// therefore bury exactly those sales: claimable would refuse them for good, and
// nothing would ever say so.
//
// So it is carried across as a TRANSIENT failure instead — an outcome nobody
// knows, handed to the sweep to decide. The cost of guessing wrong that way is a
// duplicate send, deduplicated inside Meta's 48-hour event_id window and DOUBLE
// COUNTED outside it — event_id is the order number, which is stable forever, and
// the sweep will revive an order paid up to seven days ago whose original send
// may have been more than 48 hours before that. The cost of guessing wrong the
// other way is a sale silently never reported at all, which nothing can recover.
// A double count somebody can see beats a loss nobody can.
//
// A no-op (and no write) on a store that never saw that build, which is every
// store we run. Cheap insurance, not a live bug.
function migrateMetaReports() {
  let n = 0;
  for (const c of _db.collections) {
    const o = c && c.order;
    if (!o || !o.meta_reported_at || o.meta_report) continue;
    o.meta_report = { error: 'migrated: claim of unknown outcome' };
    delete o.meta_reported_at;
    n += 1;
  }
  if (n) saveDb();
  return n;
}

migrateMetaReports();

// The reference a human quotes back at us. Prefers the short order number and
// falls back to the raw id, so a row that somehow missed the backfill still
// yields SOMETHING printable rather than an empty receipt line.
function orderRef(c) {
  return (c && c.order_no) || (c && c.id) || '';
}

const uid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
// Today as 'YYYY-MM-DD' in Israel time. Coupon expiry is inclusive through the
// end of that Israel day, so the comparison must use the Asia/Jerusalem calendar
// date — not the server's local/UTC date (Railway runs UTC, where a coupon set
// to expire 2026-07-01 would otherwise keep working ~3h into July 2 Israel time).
// ISO date strings sort lexicographically, so a plain string compare is correct.
const todayStrIsrael = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());

// Money, to the agora. Commission on a percentage lands on fractions, and a
// float sum of fractions drifts — every amount that reaches the store or a
// report goes through here so the two sides can never disagree by a rounding.
function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

// Validate the PARTNER terms on a coupon: who she is, and what she earns.
// Returns the cleaned fields, or { error } — never throws, and never half-applies
// (a bad rate must not be able to leave a coupon with a name but no terms).
//
// commission_type null/'' means "not a partner coupon", which clears the terms.
// 'fixed' is shekels per order (1..10000 — a cap so a slipped keypad cannot
// promise a fortune); 'percent' is 1..100 of the game money.
function normalizeCommission({ partner_name, commission_type, commission_value } = {}) {
  const name = typeof partner_name === 'string' ? partner_name.trim().slice(0, 80) : '';
  const type = commission_type == null || commission_type === '' ? null : String(commission_type);
  if (type === null) return { partner_name: name, commission_type: null, commission_value: 0 };
  if (type !== 'fixed' && type !== 'percent') return { error: 'bad commission_type' };
  const v = Number(commission_value);
  if (!Number.isFinite(v) || v <= 0) return { error: 'bad commission_value' };
  if (type === 'percent' && v > 100) return { error: 'bad commission_value' };
  if (type === 'fixed' && v > 10000) return { error: 'bad commission_value' };
  return { partner_name: name, commission_type: type, commission_value: round2(v) };
}

// A coupon's redemption cap. null/'' means NO limit — the shape every coupon
// minted before this field existed already has, so an old row keeps working
// untouched. Anything else must be a whole number of uses, at least one; 0 is
// refused rather than read as "unlimited", because a cap of zero is far more
// likely to be a typo than a code deliberately created dead.
// Returns { value } or { error }.
function normMaxUses(max_uses) {
  if (max_uses == null || max_uses === '') return { value: null };
  const n = Number(max_uses);
  if (!Number.isInteger(n) || n < 1 || n > 1e6) return { error: 'bad max_uses' };
  return { value: n };
}

// Has this coupon been redeemed as many times as it is good for? A coupon with
// no cap is never spent.
function couponSpent(c) {
  const cap = c && c.max_uses;
  return Number.isInteger(cap) && cap > 0 && (c.uses || 0) >= cap;
}

// What one PAID order earns its partner, given the terms in force at the time.
// `order` is the stored order; the terms are passed in rather than read, so the
// caller decides whether they come from the coupon (a new sale) or from the
// order's own snapshot (history).
//
// FIXED is per COPY, so a three-copy order pays three times: one order can be
// three games sold, and the blogger sold all three. PERCENT already scales with
// the copies, because the money charged does.
//
// THE PERCENT BASE is the game money only: charged_total minus the shipping fee.
// Postage is the courier's, and paying a cut of it loses money on every parcel.
// It mirrors the rule the discount itself already follows — a code buys a game,
// not postage.
//
// A FREE order earns nothing whatever the terms say. A 100%-off code takes no
// money, and a fixed fee on top of it would be the shop paying to give a game
// away — times the copy count, which is how a generous gift becomes an invoice.
// The sale is still reported, at zero, rather than hidden.
//
// FREE IS MEASURED IN GAME MONEY, not in what the card took. Since a coupon
// discounts the game and never the postage, a 100% code on a DELIVERY order
// still charges the fee — so charged_total is 39, not 0, and a "charged > 0"
// test would read that parcel as a sale and invoice a fixed fee per copy on an
// order whose every shekel belongs to the courier. The same base serves both
// terms: zero game money earns nothing, and a percent is a cut of it.
function commissionFor(order, { type, value }) {
  const charged = Number(order && order.charged_total);
  if (!type || !Number.isFinite(charged)) return 0;
  const fee = Number((order && order.delivery_fee) || 0);
  const base = charged - (Number.isFinite(fee) ? fee : 0);
  if (base <= 0) return 0;
  if (type === 'fixed') return round2(value * sanitizeQuantity(order && order.quantity));
  return round2((base * value) / 100);
}

// Normalize a coupon code: trim + uppercase. Callers validate the [A-Z0-9] shape.
const normCode = (s) =>
  String(s == null ? '' : s)
    .trim()
    .toUpperCase();

// Normalize a word for dedupe: trim, collapse inner whitespace, lowercase.
function norm(s) {
  return String(s).trim().replace(/\s+/g, ' ').toLowerCase();
}

// Theme extra fields (e.g. AGE, or YEARS + NAME1 + NAME2) collected in the order
// flow. Stored as a flat object of trimmed string values, each capped. Non-object
// input (missing, array, primitive) normalizes to an empty object so the field is
// always a plain object on the collection.
function sanitizeExtraFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (v == null) continue;
    const key = String(k).trim().slice(0, 40);
    if (!key) continue;
    out[key] = String(v).trim().slice(0, 80);
  }
  return out;
}

// F7 custom title: an OPTIONAL per-order free-form title that OVERRIDES the
// theme-derived title on the cards + board. Normalizes newlines, trims and
// collapses inner spaces per line, drops blank lines, and caps the total length.
// Empty/whitespace input -> null (absent), so the theme's own title is used
// unchanged. Newlines are preserved as deliberate line breaks (the generator
// splits on them); the cap guards against an unbounded stored string.
const CUSTOM_TITLE_MAX = 120;
// A note the buyer types with her order — "אל תשלחו לפני יום שלישי", "זה לאבא
// שלי, אל תספרו". Long enough to say something real and short enough to read at
// a glance in the admin table.
const COMMENT_MAX = 500;
function sanitizeCustomTitle(input) {
  if (input == null) return null;
  const lines = String(input)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((ln) => ln.trim().replace(/\s+/g, ' '))
    .filter((ln) => ln.length);
  if (!lines.length) return null;
  // Cap by code point (Array.from splits on astral chars) so the 120 boundary
  // never bisects an emoji/surrogate pair and emits a lone surrogate.
  return Array.from(lines.join('\n')).slice(0, CUSTOM_TITLE_MAX).join('');
}

// The two SHORT free-text answers the buyer gives beside her email and phone:
// who she is ("דנה כהן") and what she is throwing ("בת מצווה של אחותי"). Like
// the note they are never printed on anything, so they need no fitting — but
// unlike the note they are single-line answers, so every newline collapses to a
// space: a paste out of a WhatsApp message must land in the admin table as one
// readable line, not as a block that pushes the row apart.
const SHORT_TEXT_MAX = 80;
function sanitizeShortText(input) {
  if (input == null) return null;
  const text = String(input).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // Capped by code point (Array.from splits on astral chars) so the boundary can
  // never bisect an emoji and leave a lone surrogate in the store.
  return Array.from(text).slice(0, SHORT_TEXT_MAX).join('');
}

// The occasion page she ordered from (/yom-huledet → 'yom-huledet'), when the
// wizard was opened as options.html?occasion=<slug>: the admin's "orders by
// occasion page" counts by it. Only a slug that IS one of the pages
// (server/occasions.js) is kept; anything else stores null.
function sanitizeOccasion(input) {
  if (typeof input !== 'string' || !input) return null;
  return require('./occasions').find(input) ? input : null;
}

// The buyer's own note on the order. Unlike the custom title this is never
// printed on anything — it is a message to the owner — so the only shaping it
// needs is trimming, a cap, and empty-means-absent. Line breaks are KEPT (a note
// is often a short list); runs of blank lines are collapsed so a stray paste
// cannot push the rest of an admin row off the screen.
function sanitizeComment(input) {
  if (input == null) return null;
  const text = String(input)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((ln) => ln.trim().replace(/[^\S\n]+/g, ' '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return null;
  // Capped by code point so the boundary can never bisect an emoji.
  return Array.from(text).slice(0, COMMENT_MAX).join('');
}

// HOW THE BUYER ARRIVED, normalised for storage: the parsed attribution touch
// (source, medium, campaign, content, term, and the internal mark), never the
// landing URL — that can carry the owner token. The parsing itself happens in
// server/attribution.js, on our server, from the raw strings the wizard reported;
// this only caps the fields and returns null for anything without a source, so a
// caller cannot store an empty answer that would then outrank a real one.
// Shared by createCollection (the write on the order-placing path) and
// setArrival (the after-the-fact write), so both store the same shape.
function sanitizeArrival(touch) {
  if (!touch || typeof touch !== 'object' || Array.isArray(touch)) return null;
  const text = (v) => String(v == null ? '' : v).slice(0, 120);
  const source = text(touch.source).trim();
  if (!source) return null;
  return {
    source,
    medium: text(touch.medium),
    campaign: text(touch.campaign),
    content: text(touch.content),
    term: text(touch.term),
    i: touch.i === 1 ? 1 : 0,
  };
}

// A delivery shipping address. street + city + postal are REQUIRED (a parcel
// can't ship without them) — returns null when any is missing, so the caller
// rejects the order/edit. apartment + floor are optional. Every field is trimmed
// and capped. Shared by the public setOrder path and the admin order edit.
function sanitizeAddress(a) {
  const src = a || {};
  const street = String(src.street || '').trim();
  const city = String(src.city || '').trim();
  const postal = String(src.postal || '').trim();
  if (!street || !city || !postal) return null;
  return {
    street: street.slice(0, 120),
    city: city.slice(0, 120),
    postal: postal.slice(0, 120),
    apartment: src.apartment ? String(src.apartment).trim().slice(0, 120) : null,
    floor: src.floor ? String(src.floor).trim().slice(0, 120) : null,
  };
}

// A stored pawn-image path must be one of OUR OWN content-addressed uploads
// ("/content-uploads/<file>", no path traversal) — never an arbitrary URL. The
// admin edit route accepts a client-supplied array (remove/reorder), so the
// shape is re-validated here rather than trusted.
function pawnPathOk(p) {
  return (
    typeof p === 'string' &&
    /^\/content-uploads\/[A-Za-z0-9._-]+$/.test(p) &&
    !p.includes('..') &&
    p.length <= 200
  );
}

// The pawn maps (cutouts, views) are keyed BY PHOTO PATH, so removing or
// reordering the photos must drop exactly the entries whose photo went with them
// — the survivors keep theirs, which is the whole point of keying by path rather
// than by slot. A map that is missing or the wrong shape rebuilds as empty.
function keepPawnKeys(map, paths) {
  const kept = {};
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const p of paths) {
      if (Object.prototype.hasOwnProperty.call(map, p)) kept[p] = map[p];
    }
  }
  return kept;
}

// One buyer-set photo view, coerced into range. Mirrors clampView in
// site/js/pawn-frame.js: the page sends what its slider produced, and the store
// is what the generator reads, so the bounds have to hold on this side too.
const PAWN_ZOOM_MIN = 0.5;
const PAWN_ZOOM_MAX = 2.5;
// The pan is held to a RADIUS of PAWN_PAN_REACH / zoom, so the subject's centre
// never leaves the printed circle (derivation: site/js/pawn-print.js PAN_REACH).
// The old ±1 box let a stray swipe park the window off the subject entirely, and
// an order printed five empty circles.
const PAWN_PAN_REACH = 0.45;
function clampPawnView(view) {
  const v = view && typeof view === 'object' ? view : {};
  const num = (x, lo, hi, dflt) => {
    const n = Number(x);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, n));
  };
  const zoom = num(v.zoom, PAWN_ZOOM_MIN, PAWN_ZOOM_MAX, 1);
  let dx = num(v.dx, -Infinity, Infinity, 0);
  let dy = num(v.dy, -Infinity, Infinity, 0);
  // Same arithmetic as pawn-print.js clampPan and build.clamp_photo_pan, to the bit.
  const lim = PAWN_PAN_REACH / zoom;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len > lim * (1 + 1e-9)) {
    const k = lim / len;
    dx *= k;
    dy *= k;
  }
  return { zoom, dx, dy, bg: !!v.bg };
}

// 'cancelled' (admin soft-cancel) takes precedence; otherwise open while not
// closed and not past expiry; otherwise 'closed' / 'expired'.
function effectiveStatus(c) {
  if (!c) return null;
  if (c.cancelled) return 'cancelled';
  if (c.status === 'closed') return 'closed';
  if (Date.parse(c.expires_at) < Date.now()) return 'expired';
  return 'open';
}

const db = {
  effectiveStatus,
  // Exposed for the preview route (parity with stored orders) + unit tests.
  sanitizeCustomTitle,
  // Ran once at boot above; exposed so a test can prove what it does to a row
  // written by the old build.
  migrateMetaReports,

  createCollection(honoreeName, contact = {}) {
    const c = {
      id: uid(),
      // Short, human-quotable order number (DG-1001…). Shown on the payment
      // confirmation page and in every email; the UUID above stays internal.
      order_no: nextOrderNo(),
      owner_token: uid(),
      honoree_name: String(honoreeName || '')
        .trim()
        .slice(0, 80),
      owner_email: contact.email ? String(contact.email).trim().slice(0, 120) : null,
      owner_phone: contact.phone ? String(contact.phone).trim().slice(0, 40) : null,
      // Hebrew display names chosen in the order flow (optional).
      design: contact.design ? String(contact.design).trim().slice(0, 80) : null,
      color: contact.color ? String(contact.color).trim().slice(0, 80) : null,
      // Generator theme (a generator/themes.json key) the chosen design resolves
      // to; drives which template production runs. Capped like other order text.
      theme: contact.theme ? String(contact.theme).trim().slice(0, 80) : null,
      // Theme-required extra fields collected after a design is chosen (AGE, or
      // YEARS + NAME1 + NAME2). Always a plain object; {} when none are needed.
      extra_fields: sanitizeExtraFields(contact.extra_fields),
      // Card word-font the customer picked in the preview (a filename in the
      // shared word-fonts/ pool). Passed to the generator as its word_font
      // override at production time. Capped; null keeps the theme's default font.
      word_font: contact.word_font ? String(contact.word_font).trim().slice(0, 80) : null,
      // Honoree gender for the site's gendered question phrasing. Only 'male' or
      // 'female' are accepted; anything else stores null.
      gender: contact.gender === 'male' || contact.gender === 'female' ? contact.gender : null,
      // Up to 4 optional customer photos ("פיונים") attached to the collection,
      // stored as public "/content-uploads/<hash>.<ext>" path strings. Appended
      // via addPawnImages (owner-token gated). Empty on a fresh collection.
      // These are always the ORIGINALS exactly as the buyer uploaded them — the
      // background-removed cutouts live beside them in pawn_cutouts, so a cut can
      // always be redone (or reverted) without asking the buyer for the photo again.
      // How many PLAYERS this deck is laid out for — 4, 8, 12 or 16, one pawn
      // card per four. The default is the standard deck, and it is what every
      // order placed before the choice existed means (sanitizePlayers).
      players: sanitizePlayers(contact.players),
      pawn_images: [],
      // Background-removed cutouts, keyed BY THE ORIGINAL'S PATH rather than by
      // slot index, so removing/reordering pawn_images (adminSetPawnImages) can
      // never mis-pair a photo with someone else's cutout. Three states per photo:
      //   • key absent      — never attempted (an older browser, or a legacy order)
      //   • value = path    — the "/content-uploads/<hash>.png" transparent cutout
      //   • value = null    — attempted and FAILED; the original is used instead
      //                       and the admin table flags it for a manual cut.
      pawn_cutouts: {},
      // HOW EACH PHOTO SITS IN ITS CIRCLE, when the buyer moved it herself.
      // Keyed by the original's path like pawn_cutouts, and for the same reason.
      // Each value is { zoom, dx, dy, bg }: zoom/dx/dy adjust the automatic frame
      // (see site/js/pawn-print.js viewCrop and build.apply_photo_view — the two
      // apply the identical transform), and `bg` keeps the photo's BACKGROUND,
      // i.e. prints the original rather than the cutout. Absent key = the frame
      // the generator picks on its own, which is what every order had before.
      pawn_view: {},
      // Optional free-form custom title (F7) overriding the theme's derived title
      // on the cards + board. Sanitized/capped; null when empty so the theme
      // default is used. The generator receives this via its --title CLI arg.
      custom_title: sanitizeCustomTitle(contact.custom_title),
      // THE BUYER'S OWN NAME — the person ordering and paying, which is NOT the
      // honoree_name above. She is buying this FOR somebody, so those two are
      // different people in almost every order, and the owner opening a WhatsApp
      // needs to know which one she is greeting. Optional (see the wizard): the
      // order can be fulfilled without it, so it never blocks a checkout.
      buyer_name: sanitizeShortText(contact.buyer_name),
      // What the party actually is, in her words — "בת מצווה של אחותי", "פרישה",
      // "יום נישואין 25". The chosen DESIGN hints at an occasion, but a design is
      // a picture she liked and this is the event, and the two disagree often
      // enough that the owner asked to be told rather than to infer.
      event_type: sanitizeShortText(contact.event_type),
      // The occasion page she came from (sanitizeOccasion), null for any other way in.
      occasion: sanitizeOccasion(contact.occasion),
      // The buyer's own note to the owner, typed with the order. Never printed —
      // see sanitizeComment. null when she wrote nothing.
      comment: sanitizeComment(contact.comment),
      // The owner's own note about this order, written in admin. Never set at
      // creation — nobody has anything to say about an order that is one second
      // old — but declared here so every collection has the field and no reader
      // has to guess whether `undefined` means "no note" or "old record".
      owner_note: null,
      // How this buyer ARRIVED (the parsed attribution touch; see sanitizeArrival).
      // It comes in with the order because this is the only write on the path that
      // places one, and saveDb is a whole-store serialise — a second call here
      // would double the cost of every lead. null when the wizard reported nothing
      // usable; setArrival can still fill it in later, once.
      arrival: sanitizeArrival(contact.arrival),
      status: 'open',
      created_at: nowIso(),
      expires_at: new Date(Date.now() + YEAR_MS).toISOString(),
      closed_at: null,
      // One-time "you haven't added words yet" nudge timestamp; null until sent.
      reminded_at: null,
      // Lifetime count of automated reminder EMAILS sent to this buyer, across all
      // three schedulers. Bounded by settings.reminders.max_emails — see
      // reminderEmailsSent.
      reminder_emails_sent: 0,
      // Per-reminder send state for the owner reminder list (server/reminders.js):
      // { <reminderId>: { count, last_at } }. Feeds the engine's max_total cap +
      // every_days spacing. Empty until the first reminder fires (markReminderSent).
      reminder_state: {},
      // One-time "order received" notification marker (owner + buyer emails and
      // the WhatsApp group fire once, when the order is first created — not on
      // payment). Null until markOrderNotified sets it.
      order_notified_at: null,
      // Payment reminders: how many "complete your payment" nudges have been sent
      // (one per elapsed milestone in the trigger's `delays`, until paid). The
      // legacy one-shot timestamp is kept for continuity (see markPaymentReminderSent).
      payment_reminders_sent: 0,
      payment_reminded_at: null,
      // Free word quota (pricing.free_word_limit): stamped true at creation so the
      // gate applies ONLY to collections started after the feature shipped —
      // older rows lack the field and stay uncapped, exactly as they were sold.
      free_limit_applies: true,
      // One-time "you've hit the free quota, pay to keep adding" email marker.
      // Null until markFreeLimitNotified sets it; keeps the mail to one send.
      free_limit_notified_at: null,
      // Admin soft-cancel (reversible); a hard delete removes the row entirely.
      cancelled: false,
      cancelled_at: null,
      order: null,
    };
    _db.collections.push(c);
    saveDb();
    return c;
  },

  getCollection(id) {
    return _db.collections.find((c) => c.id === id) || null;
  },

  // Count collections whose order is paid (c.order.paid truthy). Feeds the
  // public /api/stats/orders social-proof counter — it exposes ONLY this
  // aggregate, never any order detail.
  countPaidOrders() {
    return _db.collections.filter((c) => c.order && c.order.paid).length;
  },

  // Admin: every collection enriched with word count + effective status,
  // newest first. Includes owner_token so the admin can build owner links.
  listAllCollections() {
    return [..._db.collections]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((c) => ({
        ...c,
        // The spread carries the WHOLE order, and the pending payment handshake
        // holds the buyer's IP and user-agent while a Meta report is owed. Those
        // are for one outbound event and nothing else — not for a row in the
        // orders table, and not for anything reading this API.
        order: c.order ? withoutMetaCtx(c.order) : c.order,
        status: effectiveStatus(c),
        word_count: _db.words.filter((w) => w.collection_id === c.id).length,
      }));
  },

  listWords(id) {
    return _db.words
      .filter((w) => w.collection_id === id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  },

  // Cheap word count for a collection: a single O(n) pass with NO array build and
  // NO sort, for hot paths (the inbound WhatsApp message handler) that only need
  // the number, not the ordered list. Prefer this over listWords(id).length there.
  countWords(id) {
    let n = 0;
    for (const w of _db.words) if (w.collection_id === id) n += 1;
    return n;
  },

  // Add a batch of words. Dedupes (case/space-insensitive) within the
  // collection, and stops at the free quota when one applies (see
  // freeLimitState): a 50-word paste onto a collection with 5 slots left stores
  // those 5 and reports the rest as `blocked` — partial acceptance beats
  // rejecting the whole list and losing the buyer's typing. Returns
  // {added, skipped, blocked, tooLong, emoji, niqqud} or {closed:true} if not
  // open.
  //
  // Entries containing an EMOJI are refused outright (counted in `emoji`). The
  // card fonts have no emoji glyphs, so a 🎉 reaches the printed deck as a blank
  // box — see validate.hasEmoji. It REFUSES rather than strips, deliberately:
  // the contributor typed it on purpose, and a word that quietly loses its emoji
  // is a word nobody knows was changed. Enforcing it in the STORE (not only in
  // the HTTP route) is what covers the WhatsApp webhook, which funnels straight
  // through here — and WhatsApp is where emoji actually come from.
  //
  // Entries carrying NIQQUD are refused the same way (counted in `niqqud`): the
  // card faces are display fonts drawn for unpointed Hebrew, so the marks print
  // as boxes or collide with the letter — see validate.hasNiqqud. Refused rather
  // than stripped for the same reason as the emoji above, and here too the STORE
  // is the right place for it, because WhatsApp (which funnels through here) is
  // where a pointed paste actually arrives from.
  //
  // Entries over validate.MAX_WORD_LEN are REFUSED (counted in `tooLong`), not
  // truncated. This used to .slice(0, 80) them, which silently changed the
  // buyer's word into a different one — and 80 is exactly the length measured to
  // blow up the renderer's fitting loop. Refusing per-entry rather than
  // per-batch matters for the WhatsApp path, which funnels through here: one
  // over-long sentence in a group message must not discard the good words
  // alongside it.
  addWords(id, words, addedBy) {
    const c = this.getCollection(id);
    if (!c) return null;
    if (effectiveStatus(c) !== 'open') return { closed: true, added: 0, skipped: 0, blocked: 0 };

    // A collection that is no longer under the quota (paid, exempt, or the gate
    // switched off since the words were parked) releases anything it is holding
    // FIRST, so the dedupe sets below see the full picture and the buyer's held
    // words rejoin the list at the first opportunity rather than at payment only.
    const released = freeLimitState(c, 0).applies ? { moved: 0, removed: 0 } : releaseHeld(id);

    const existingWords = _db.words.filter((w) => w.collection_id === id);
    const existing = new Set(existingWords.map((w) => w.norm));
    // Already-held words dedupe too: a buyer who pastes the same over-quota list
    // twice must not end up holding two copies of every word.
    const heldWords = _db.held_words.filter((w) => w.collection_id === id);
    const heldNorms = new Set(heldWords.map((w) => w.norm));
    let heldRoom = Math.max(0, MAX_HELD_WORDS - heldWords.length);
    // Held words this batch PROMOTED into the list — room opened up (the owner
    // raised the quota, or deleted a collected word) and the buyer typed a word
    // she could see sitting in the held block. Adding it live while its held copy
    // survives shows her the same word twice, once as collected and once as
    // "will be added when you pay", so the held copy is dropped at the end.
    const promoted = new Set();
    // Room left under the quota, computed from the CURRENT count (Infinity when
    // the collection is exempt/paid or the gate is switched off).
    let room = freeLimitState(c, existingWords.length).remaining;
    // Room left in the DECK. Counts held words too: a held word becomes a real
    // one the moment the buyer pays, so holding past the cap would just defer the
    // overflow to the checkout. Already over the cap (an order collected before
    // this existed) yields 0 — nothing more goes in, nothing already there moves.
    // …and the cap is THIS deck's, not the standard one: a buyer who asked for
    // more players traded word cards away and her ceiling moved down with them.
    let deckRoom = Math.max(0, deckWordsFor(c) - existingWords.length - heldWords.length);
    // Set BEFORE the words arrive (the admin picks the card order on the order,
    // then the list is sent), so it is read here rather than at production time.
    const authoredList = c.card_order === 'exact';
    const by = addedBy ? String(addedBy).trim().slice(0, 40) : null;
    let added = 0;
    let skipped = 0;
    let blocked = 0;
    let held = 0;
    let dropped = 0;
    let tooLong = 0;
    let emoji = 0;
    let niqqud = 0;
    // Refused because the deck is full — its own counter, because "the deck holds
    // 412" and "you have not paid yet" are different answers and the page says
    // different things about them.
    let full = 0;
    for (const raw of Array.isArray(words) ? words : []) {
      const text = validate.normalizeWordText(raw);
      if (!text) continue;
      // Carries an emoji: refused, never stripped. Counted on its own so the
      // caller can say exactly why it didn't land.
      if (validate.hasEmoji(text)) {
        emoji += 1;
        continue;
      }
      // Pointed Hebrew: refused, never silently unpointed. Counted on its own so
      // the caller can tell the contributor to retype it without the marks.
      if (validate.hasNiqqud(text)) {
        niqqud += 1;
        continue;
      }
      // Over the entry cap: refused outright, never truncated into a different
      // word. Counted separately from `skipped` (duplicates) and `blocked`
      // (quota) so the caller can say WHY it didn't land.
      if (validate.isWordTooLong(text)) {
        tooLong += 1;
        continue;
      }
      const n = norm(text);
      // AN AUTHORED LIST KEEPS ITS REPEATS. A collection whose card order is
      // `exact` is one where the customer wrote the list in fours and each four
      // is a card she composed — so a clue she used on two different cards
      // ("אוכל" on the food card and again on the Friday-dinner card) is not a
      // slip to tidy away. Dropping it does not shorten the list by one, it
      // shifts every card after the first repeat and quietly rewrites the rest
      // of her deck.
      //
      // Everywhere else a repeat IS a slip — two contributors sending the same
      // word, or one buyer pasting the same list twice — and it is still
      // dropped, because two identical words on one card is a printed mistake.
      // The generator holds the same rule at its own two layers (topup and
      // pack, both keyed off the same `exact`), so the list that is stored, the
      // list that is frozen and the list that is printed all agree.
      if (!authoredList && existing.has(n)) {
        skipped += 1;
        continue;
      }
      // THE DECK IS FULL. Checked after the duplicate test (a repeat is a repeat
      // whatever the count) and before the quota: a word that cannot be printed
      // must not be parked as held either, or payment would release it into a
      // deck that has no room for it.
      if (deckRoom <= 0 && !heldNorms.has(n)) {
        full += 1;
        continue;
      }
      // Already held, and there is room for it now: it becomes a real word here
      // and stops being a held one below, instead of existing as both.
      if (heldNorms.has(n) && room > 0) promoted.add(n);
      // Quota exhausted: the word does not enter the list — but it is PARKED
      // rather than discarded (see the held-word block above). `blocked` keeps
      // its old meaning, "did not reach the list", so every existing caller
      // still reports the batch honestly; `held` and `dropped` split it into
      // what we kept and what the cap refused. A duplicate above is NOT counted
      // here — it was never going to be stored either way.
      if (room <= 0) {
        // Already held: a duplicate, exactly like one already in the list, and
        // counted as one. NOT `blocked` too — double-counting it would break the
        // partition of the batch, and the page reads those counters to tell the
        // buyer what happened to her words. Re-pasting the same 135-word list
        // must read as "already have them", not as 135 fresh rejections.
        if (heldNorms.has(n)) {
          skipped += 1;
          continue;
        }
        blocked += 1;
        if (heldRoom > 0) {
          heldRoom -= 1;
          deckRoom -= 1;
          heldNorms.add(n);
          _db.held_words.push({
            id: uid(),
            collection_id: id,
            text,
            norm: n,
            added_by: by,
            created_at: nowIso(),
          });
          held += 1;
        } else {
          // Past MAX_HELD_WORDS. Still counted, so the caller can say plainly
          // that these ones really are gone instead of implying we kept them.
          dropped += 1;
        }
        continue;
      }
      room -= 1;
      deckRoom -= 1;
      existing.add(n);
      _db.words.push({
        id: uid(),
        collection_id: id,
        text,
        norm: n,
        added_by: by,
        created_at: nowIso(),
      });
      added += 1;
    }
    // Drop the held copies of anything this batch promoted into the list.
    if (promoted.size) {
      _db.held_words = _db.held_words.filter(
        (w) => !(w.collection_id === id && promoted.has(w.norm))
      );
    }
    if (added || held || promoted.size || released.removed) saveDb();
    return { added, skipped, blocked, held, dropped, tooLong, emoji, niqqud, full };
  },

  // The free-quota state for a collection, from its live word count. Exposed so
  // the API can project it to collect.html and gate the add route.
  freeLimit(id) {
    const c = this.getCollection(id);
    if (!c) return null;
    return freeLimitState(c, this.countWords(id));
  },

  // The words this collection is holding back — refused by the free quota and
  // parked rather than dropped. Oldest-first, matching listWords. NOT part of
  // the word list and never counted as one: collect.html renders them in their
  // own block so the buyer can SEE what has not been added, and the generator,
  // the CSV and the count all stay blind to them until payment releases them.
  listHeldWords(id) {
    return _db.held_words
      .filter((w) => w.collection_id === id)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  },

  // How many words are parked. NO sort, for callers that only need the number.
  countHeldWords(id) {
    let n = 0;
    for (const w of _db.held_words) if (w.collection_id === id) n += 1;
    return n;
  },

  // Mark the one-time "free quota reached" email as sent. Returns true only for
  // the FIRST call — the caller uses that as the send/don't-send decision, so a
  // second word landing on a full collection can never re-trigger the mail.
  markFreeLimitNotified(id) {
    const c = this.getCollection(id);
    if (!c || c.free_limit_notified_at) return false;
    c.free_limit_notified_at = nowIso();
    saveDb();
    return true;
  },

  deleteWord(id, wordId, ownerToken) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return false;
    const before = _db.words.length;
    _db.words = _db.words.filter((w) => !(w.id === wordId && w.collection_id === id));
    if (_db.words.length === before) return false;
    saveDb();
    return true;
  },

  // Owner-only: edit ONE word's text (fix a typo). Trims and collapses inner
  // whitespace like addWords, and holds the result to the same entry cap; the
  // word keeps its identity and its added_by/created_at metadata — only `text`
  // (and its dedupe `norm`) change.
  // Returns the updated word, or an { error } object:
  //   'forbidden'  bad owner token
  //   'not_found'  no such word in this collection
  //   'empty'      the new text normalizes away to nothing
  //   'too_long'   the new text is over validate.MAX_WORD_LEN (carries `len`)
  //   'emoji'      the new text contains an emoji (carries `found`, the emoji
  //                themselves, so the route can name them in the refusal)
  //   'niqqud'     the new text is pointed (carries `clean`, the unpointed form,
  //                so the route can show what to type instead)
  //   'duplicate'  another word in the collection already has this normalized text
  // NOTE this gates the NEW text only. A grandfathered over-length word — or one
  // carrying an emoji, stored before that rule existed — is left alone until
  // someone edits it; reading or regenerating it never trips this.
  // Returns null when the collection itself doesn't exist (so the route can 404).
  // Like deleteWord it does NOT gate on open/closed status — the owner can fix a
  // typo at any time. Idempotent: re-saving the same text is a no-op that still
  // succeeds.
  editWord(id, wordId, text, ownerToken) {
    const c = this.getCollection(id);
    if (!c) return null;
    if (c.owner_token !== ownerToken) return { error: 'forbidden' };
    const w = _db.words.find((x) => x.id === wordId && x.collection_id === id);
    if (!w) return { error: 'not_found' };
    const clean = validate.normalizeWordText(text);
    if (!clean) return { error: 'empty' };
    if (validate.hasEmoji(clean)) return { error: 'emoji', found: validate.findEmoji(clean) };
    if (validate.hasNiqqud(clean)) {
      return { error: 'niqqud', clean: validate.normalizeWordText(validate.stripNiqqud(clean)) };
    }
    if (validate.isWordTooLong(clean)) return { error: 'too_long', len: clean.length };
    const n = norm(clean);
    // Reject a collision with a DIFFERENT word that shares the normalized form.
    // Re-casing/re-spacing the word's own text (same norm, own id) is allowed.
    const clash = _db.words.some((x) => x.collection_id === id && x.id !== wordId && x.norm === n);
    if (clash) return { error: 'duplicate' };
    if (w.text === clean && w.norm === n) return w; // no change — idempotent
    w.text = clean;
    w.norm = n;
    saveDb();
    return w;
  },

  // Owner-only close. Idempotent: a repeated close on an already-closed
  // collection still succeeds but reports no change, so the caller can fire the
  // "ready to produce" side effects (e.g. the owner email) only on the real
  // open->closed transition. Returns null on bad/absent owner token.
  closeCollection(id, ownerToken) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    const alreadyClosed = c.status === 'closed';
    if (!alreadyClosed) {
      c.status = 'closed';
      c.closed_at = nowIso();
      saveDb();
    }
    return { changed: !alreadyClosed };
  },

  // THE APPROVED WORD BANK — the 412 words this order gets printed from, frozen
  // at close. server/word-bank.js explains why it is frozen at all; this is only
  // the store side.
  //
  // Written AFTER the close itself has succeeded, so a freeze that cannot run
  // (no Python on the box, an unreadable pool) leaves the order closed and
  // simply un-frozen — which is the behaviour every order had before this
  // existed, not a broken one.
  setWordBank(id, bank) {
    const c = this.getCollection(id);
    if (!c || !bank || !Array.isArray(bank.words) || !bank.words.length) return null;
    // The version comes from a counter kept on the COLLECTION, not from the
    // previous bank — clearWordBank deletes the bank but never the counter, so a
    // reopened-and-reclosed order freezes as v2 rather than resetting to v1 and
    // losing the one thing the number carries: that this order was approved
    // before, and what is on the cards now is not what was approved then.
    c.word_bank_seq = (Number(c.word_bank_seq) > 0 ? Number(c.word_bank_seq) : 0) + 1;
    c.word_bank = { version: c.word_bank_seq, ...bank };
    saveDb();
    return c.word_bank;
  },

  // Throw the bank away. The owner's rule for a reopened collection: "discarded
  // and re-frozen on the next close" — so this runs on reopen, and on any edit
  // that changes a production input the bank was frozen from (today: the seed
  // pool). A bank that no longer matches its inputs is worse than no bank at
  // all, because it still looks authoritative.
  clearWordBank(id) {
    const c = this.getCollection(id);
    if (!c || !c.word_bank) return false;
    delete c.word_bank;
    saveDb();
    return true;
  },

  // Append up to N pawn images (customer pieces) to a collection, owner-token gated.
  // Caps the stored array at the collection's own slot count — four per pawn card,
  // so four at the default and sixteen at sixteen players (playersFor). The HTTP
  // writers cap at the same number, computed the same way, so the two cannot
  // drift: a cap that only one of them holds is not a cap.
  // DE-DUPES incoming paths both against what's
  // already stored and within the batch — the paths are content-addressed, so the
  // same photo picked into two slots yields the same /content-uploads/<hash> and must
  // not appear twice. Returns the updated array, or null on a bad/absent owner token
  // or unknown collection.
  addPawnImages(id, ownerToken, paths) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    if (!Array.isArray(c.pawn_images)) c.pawn_images = [];
    const seen = new Set(c.pawn_images);
    const incoming = [];
    for (const raw of Array.isArray(paths) ? paths : []) {
      const p = String(raw);
      if (!p || seen.has(p)) continue; // skip empties + duplicates (existing OR batch)
      seen.add(p);
      incoming.push(p);
    }
    if (!incoming.length) return c.pawn_images;
    // As many photos as she has players, not a fixed four: the deck carries one
    // pawn card per four of them.
    const room = Math.max(0, playersFor(c) - c.pawn_images.length);
    if (room > 0) {
      c.pawn_images.push(...incoming.slice(0, room));
      saveDb();
    }
    return c.pawn_images;
  },

  // The buyer picks WHICH SEED POOL tops her deck up to 412, owner-token gated.
  //
  // `pool` is a wordlist file name the ROUTE has already resolved from the owner's
  // buyer-facing menu and confirmed exists — this function never takes a name from
  // the client. null/'' means "no per-order pool", i.e. back to whatever her design
  // implies, which is the behaviour every order had before the menu existed.
  //
  // Changing it DISCARDS a frozen word bank, exactly as the admin edit path does:
  // the bank is the 412 words already chosen for this order, so a bank frozen from
  // the old pool no longer matches the pool the order now names, and it would go on
  // printing while looking authoritative. Only on a real change — re-picking the
  // same option must not cost an order its bank.
  //
  // Returns the stored pool (string or null), or 'forbidden' for a bad token /
  // unknown collection — a string rather than null, because null is a legitimate
  // stored value here.
  setWordlistForOwner(id, ownerToken, pool) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return 'forbidden';
    const next = pool ? String(pool) : null;
    if ((c.wordlist || '') !== (next || '')) {
      if (c.word_bank) delete c.word_bank;
      c.wordlist = next;
      saveDb();
    }
    return c.wordlist || null;
  },

  // The buyer asks us NOT to fill her deck with our words, owner-token gated.
  //
  // The deck is 412 words and almost nobody writes that many, so most of it is
  // ours — and some buyers do not want it to be. They print the rest of the deck
  // blank and write their own on it at the table. What that changes is
  // the WORDS, never the SIZE: she is buying 104 cards either way, so the
  // shortfall becomes empty numbered cards rather than a deck that stops early
  // (generator/pack.js `min_cards`, render_page `_blank_lines`).
  //
  // Her seed-pool pick is left ALONE rather than cleared. The two are separate
  // answers to separate questions, and un-ticking this must give her back the
  // pool she chose instead of silently having forgotten it; production reads the
  // pool only when it is going to fill (see orderArgs).
  //
  // Discards a frozen word bank on a real change, for the same reason the pool
  // does: the bank IS the 412 words already chosen, and a bank frozen with our
  // filler in it is not the deck a no-fill order prints.
  //
  // Returns the stored boolean, or 'forbidden' for a bad token / unknown
  // collection.
  setNoTopupForOwner(id, ownerToken, on) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return 'forbidden';
    const next = !!on;
    if (!!c.no_topup !== next) {
      if (c.word_bank) delete c.word_bank;
      c.no_topup = next;
      saveDb();
    }
    return !!c.no_topup;
  },

  // The buyer RETITLES her own deck, owner-token gated. Sanitized with the very
  // same sanitizeCustomTitle the order flow uses, so what she is shown in the
  // preview is what the generator will print — one rule, not two that can drift.
  //
  // An empty/blank title stores null, which means "use the theme's own title"
  // rather than "print nothing". Returns the stored value (string or null), or
  // the string 'forbidden' for a bad token / unknown collection — distinguishable
  // from a legitimately-null title, which is why it is not simply null.
  setCustomTitleForOwner(id, ownerToken, title) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return 'forbidden';
    c.custom_title = sanitizeCustomTitle(title);
    saveDb();
    return c.custom_title;
  },

  // The buyer MOVES her deck to another design from the collection page,
  // owner-token gated like the title above. The caller has already checked the
  // design is one the site offers and that the collection is still open; this
  // only writes it.
  //
  // `design` is the Hebrew display name (what the wizard stores, and what the
  // admin table and the emails show) and `theme` the generator theme production
  // renders from — always written together, so no reader can see one design's
  // name over another's cards. The colour was picked for the OLD design's
  // artwork and names nothing on the new one, so it goes. A frozen word bank is
  // dropped on a real change, as for the seed pool: the theme picks the default
  // pool the bank was frozen from.
  //
  // Returns { design, theme } as stored, or 'forbidden' for a bad token /
  // unknown collection.
  setDesignForOwner(id, ownerToken, { design, theme } = {}) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return 'forbidden';
    const nextTheme = String(theme || '')
      .trim()
      .slice(0, 80);
    if (!nextTheme) return 'forbidden';
    const nextDesign =
      String(design || '')
        .trim()
        .slice(0, 80) || null;
    if ((c.theme || '') !== nextTheme) {
      if (c.word_bank) delete c.word_bank;
      c.color = null;
    }
    c.theme = nextTheme;
    c.design = nextDesign;
    saveDb();
    return { design: c.design, theme: c.theme };
  },

  // REMOVE / REORDER the buyer's own pawn photos, owner-token gated. The buyer's
  // half of adminSetPawnImages: she reopens her collection page, sees the faces
  // she sent, and takes one out.
  //
  // The new list can only ever be a SUBSET of what is already attached. Attaching
  // happens through addPawnImages, behind the upload route that writes the file —
  // so a caller here cannot point her collection at another collection's photo by
  // pasting its /content-uploads path, which is what an "arbitrary paths" setter
  // would allow with nothing but the link to her own order.
  //
  // Returns the updated array, or null on a bad owner token, an unknown
  // collection, or a path that is not already hers.
  setPawnImagesForOwner(id, ownerToken, paths) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    const current = Array.isArray(c.pawn_images) ? c.pawn_images : [];
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(paths) ? paths : []) {
      const p = String(raw);
      if (!current.includes(p)) return null; // not hers (or already gone)
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
    c.pawn_images = out;
    // Same pruning as the admin setter: a cutout is keyed by the photo it belongs
    // to, so survivors keep theirs and a removed photo takes its own with it.
    c.pawn_cutouts = keepPawnKeys(c.pawn_cutouts, out);
    c.pawn_view = keepPawnKeys(c.pawn_view, out);
    saveDb();
    return c.pawn_images;
  },

  // Record the background-removed cutout for ONE stored pawn photo, owner-token
  // gated exactly like addPawnImages. `cutPath` is our own "/content-uploads/…"
  // path on success, or null to record "we tried and could not cut this one" —
  // which is what makes a failed cut VISIBLE to the owner instead of silently
  // shipping a photo that will print as a white rectangle (docs/photo-card.md).
  //
  // Keyed by the ORIGINAL's path, and only ever for a path this collection
  // actually stores, so a stale key can't accumulate. Returns the cutout map, or
  // null on a bad owner token / unknown collection / a path we don't hold.
  setPawnCutout(id, ownerToken, origPath, cutPath) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    if (!Array.isArray(c.pawn_images) || !c.pawn_images.includes(origPath)) return null;
    if (cutPath != null && !pawnPathOk(cutPath)) return null;
    if (!c.pawn_cutouts || typeof c.pawn_cutouts !== 'object' || Array.isArray(c.pawn_cutouts)) {
      c.pawn_cutouts = {};
    }
    c.pawn_cutouts[origPath] = cutPath == null ? null : cutPath;
    saveDb();
    return c.pawn_cutouts;
  },

  // HOW ONE PHOTO SITS IN ITS CIRCLE, as the buyer placed it. Owner-token gated
  // and only ever for a photo this collection actually holds, exactly like
  // setPawnCutout — the two maps annotate the same list and must not be able to
  // grow keys it does not have.
  //
  // Stored even when it is the DEFAULT view: "I looked at this and it is right"
  // and "nobody has looked" are different states, and only the map can tell them
  // apart. Reading code treats an absent key and a default value identically, so
  // nothing downstream has to care.
  //
  // Returns the whole view map, or null on a bad owner token / unknown
  // collection / a path we don't hold.
  setPawnView(id, ownerToken, origPath, view) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    if (!Array.isArray(c.pawn_images) || !c.pawn_images.includes(origPath)) return null;
    if (!c.pawn_view || typeof c.pawn_view !== 'object' || Array.isArray(c.pawn_view)) {
      c.pawn_view = {};
    }
    c.pawn_view[origPath] = clampPawnView(view);
    saveDb();
    return c.pawn_view;
  },

  // HOW MANY PLAYERS this deck is laid out for — 4, 8, 12 or 16.
  //
  // The deck stays 104 cards, so every four players she adds costs a word card:
  // raising the count LOWERS the ceiling on her word list. That is the only way
  // this can fail, and it fails LOUDLY rather than by trimming — the words are
  // her guests', and deleting somebody's word to make room for a pawn is not a
  // trade the store gets to make on her behalf. The refusal carries the numbers
  // the page needs to say what to do about it.
  //
  // Lowering is never refused: fewer pawn cards means more word cards.
  //
  // PHOTOS ARE KEPT when the count drops. She may have uploaded eight and gone
  // back to four; the deck prints the first four (pawnPhotoEntries), and the
  // other four are still there if she changes her mind. Deleting a photo is
  // something she asks for, not something a slider does to her.
  //
  // Returns { players, pawn_cards, deck_words, words } on success, null on a bad
  // owner token or unknown collection, and { error: 'words', ... } when her list
  // is already longer than the new deck would hold.
  setPlayers(id, ownerToken, players) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    const next = sanitizePlayers(players);
    const deckWords = (DECK_CARDS - next / PER_CARD) * PER_CARD;
    // Held words count: one becomes a real word the moment she pays, so letting
    // them past the new ceiling only defers the overflow to checkout.
    const words = this.countWords(id);
    const held = this.countHeldWords(id);
    if (words + held > deckWords) {
      return {
        error: 'words',
        players: next,
        pawn_cards: next / PER_CARD,
        deck_words: deckWords,
        words,
        held,
        // What the page asks her to do, computed here so the message and the
        // arithmetic cannot drift apart.
        remove: words + held - deckWords,
        current: playersFor(c),
      };
    }
    c.players = next;
    // DEFENCE IN DEPTH, not a live path: a frozen bank is sized against this very
    // number (word-bank.freeze's deckWords), so a count that moved under one
    // would leave production printing a deck built for the old split. The route
    // already refuses once the collection is closed and reopening clears the bank
    // outright, so there should never be one here — and "should never" is exactly
    // the assumption that printed 107 cards.
    if (c.word_bank) delete c.word_bank;
    saveDb();
    return {
      players: next,
      pawn_cards: next / PER_CARD,
      deck_words: deckWords,
      words,
    };
  },

  // Admin: soft-cancel a collection (reversible). With undo=true it restores
  // the collection. Returns false when the collection doesn't exist.
  cancelCollection(id, undo = false) {
    const c = this.getCollection(id);
    if (!c) return false;
    c.cancelled = !undo;
    c.cancelled_at = undo ? null : nowIso();
    saveDb();
    return true;
  },

  // Admin: reopen a collection that stopped accepting words because it was
  // closed (owner finished the list) or its expiry passed, so a customer can add
  // more words. Flips status back to 'open', clears closed_at, and pushes
  // expires_at out a fresh full year (same window a new collection gets). Does
  // NOT touch a soft-cancel — a cancelled order is restored with cancelCollection
  // (undo), and effectiveStatus keeps returning 'cancelled' until it is. Returns
  // the new effective status, or null when the collection doesn't exist.
  reopenCollection(id) {
    const c = this.getCollection(id);
    if (!c) return null;
    // A soft-cancelled collection is reopened by restoring it (cancelCollection
    // undo), never here. Mutating its lifecycle fields would silently drop the
    // original closed_at/expiry (a later restore would then resurface it as
    // freshly open) while effectiveStatus still reported 'cancelled'. No-op.
    if (c.cancelled) return effectiveStatus(c);
    c.status = 'open';
    c.closed_at = null;
    c.expires_at = new Date(Date.now() + YEAR_MS).toISOString();
    saveDb();
    return effectiveStatus(c);
  },

  // Admin: hard-delete a collection and all of its words. Returns false when
  // the collection doesn't exist.
  deleteCollection(id) {
    const before = _db.collections.length;
    _db.collections = _db.collections.filter((c) => c.id !== id);
    if (_db.collections.length === before) return false;
    _db.words = _db.words.filter((w) => w.collection_id !== id);
    _db.held_words = _db.held_words.filter((w) => w.collection_id !== id);
    saveDb();
    return true;
  },

  // Admin: EDIT the choices a customer made in the wizard — the honoree name(s),
  // contact, design/colour/theme, theme extra fields, word font, gender
  // and custom title. The owner takes these corrections over WhatsApp ("actually
  // it's their 40th, not 30th") and fixes the order in place before production.
  //
  // PATCH semantics: only keys PRESENT in `patch` are touched, so a partial body
  // never blanks a field it didn't mention. Every value goes through the same
  // sanitizer the create path uses. honoree_name is the one field that cannot be
  // emptied (a collection with no honoree is meaningless) — a blank is ignored.
  // Returns the updated collection, or null when there is no such collection.
  adminUpdateCollection(id, patch = {}) {
    const c = this.getCollection(id);
    if (!c) return null;
    const p = patch && typeof patch === 'object' ? patch : {};
    const has = (k) => Object.prototype.hasOwnProperty.call(p, k);
    // Trim + cap a free-text field; '' means "clear it" (stored as null).
    const text = (v, max) => {
      const s = String(v == null ? '' : v)
        .trim()
        .slice(0, max);
      return s || null;
    };
    if (has('honoree_name')) {
      const n = text(p.honoree_name, 80);
      if (n) c.honoree_name = n;
    }
    if (has('email')) c.owner_email = text(p.email, 120);
    if (has('phone')) c.owner_phone = text(p.phone, 40);
    if (has('design')) c.design = text(p.design, 80);
    if (has('color')) c.color = text(p.color, 80);
    if (has('theme')) c.theme = text(p.theme, 80);
    if (has('word_font')) c.word_font = text(p.word_font, 80);
    if (has('extra_fields')) c.extra_fields = sanitizeExtraFields(p.extra_fields);
    if (has('gender')) {
      c.gender = p.gender === 'male' || p.gender === 'female' ? p.gender : null;
    }
    // Which seed pool tops this order's deck up, overriding the theme's own.
    // Stored as a bare filename; '' clears it back to the theme default. The
    // CALLER validates the name against the pools that actually exist — this
    // store only shapes and caps it, exactly like the other free-text fields.
    if (has('wordlist')) {
      const next = text(p.wordlist, 120);
      // The seed pool is a PRODUCTION INPUT of the frozen word bank: change it
      // and the stored 412 is no longer what this order's inputs produce. Drop
      // the bank rather than print a list that silently disagrees with the pool
      // the order now names; the next close freezes a fresh one. Only on a real
      // change, so re-saving the dialog untouched cannot cost an order its bank.
      if (c.word_bank && (c.wordlist || '') !== (next || '')) delete c.word_bank;
      c.wordlist = next;
    }
    // ...and whether we fill the deck AT ALL. Normally the buyer's own answer
    // (setNoTopupForOwner), here because the owner takes it by phone as often as
    // not, and because after the collection closes she is the only one who still
    // can. Same bank rule as the pool, and for the same reason: a bank frozen
    // with our filler in it is not the deck a no-fill order prints.
    if (has('no_topup')) {
      const next = !!p.no_topup;
      if (c.word_bank && !!c.no_topup !== next) delete c.word_bank;
      c.no_topup = next;
    }
    // How this order's words are laid onto cards (generator/pack.py ORDERS).
    // Unlike the seed pool this does NOT invalidate the frozen word bank: the
    // same 412 words print either way, only their arrangement onto cards
    // changes — so the owner can switch it after the bank is frozen, and after a
    // deck is produced, at the cost of nothing but a re-run.
    if (has('card_order')) {
      c.card_order = CARD_ORDERS.includes(p.card_order) ? p.card_order : null;
    }
    if (has('custom_title')) c.custom_title = sanitizeCustomTitle(p.custom_title);
    // The two short answers from the details step. Sanitized through the SAME
    // function the wizard's own submission goes through rather than the generic
    // `text()` above, so a value corrected here (typically after a phone call) is
    // shaped exactly like one she typed herself — one line, same cap.
    if (has('buyer_name')) c.buyer_name = sanitizeShortText(p.buyer_name);
    if (has('event_type')) c.event_type = sanitizeShortText(p.event_type);
    if (has('comment')) c.comment = sanitizeComment(p.comment);
    // The OWNER's own note — hers, not the buyer's, and kept in a separate field
    // for exactly that reason: `comment` is what the customer told us, this is
    // what we wrote down about her ("waiting on her photo", "reprinted, second
    // one free"). Merged into one box they become unattributable the first time
    // anyone reads the order back. Shaped by the same sanitizer, because it is
    // the same kind of thing — a short free-text note nobody prints.
    if (has('owner_note')) c.owner_note = sanitizeComment(p.owner_note);
    // Lift (or re-apply) the free word quota for THIS collection only. Admin has
    // deliberately no "mark as paid" — an order becomes paid only through a real
    // payment — so this is the narrow, money-free way to let a particular
    // collection keep collecting: a goodwill exception, or an order settled
    // off-system. Global quota changes live in settings (pricing.free_word_limit).
    if (has('free_limit_applies')) c.free_limit_applies = !!p.free_limit_applies;
    saveDb();
    return c;
  },

  // Admin: REPLACE a collection's pawn images with an explicit list — how the
  // owner removes a photo the customer sent by mistake, or reorders them. Adding
  // photos goes through the upload route (addPawnImages); this only ever narrows
  // or reorders what is already stored, so entries are re-validated to our own
  // /content-uploads paths, de-duped, and capped at the DECK's photo count —
  // playersFor(c), one per pawn, so 4 on the standard deck and up to 16. A fixed 4
  // here silently DELETED photos 5..16 of a bigger order the first time the owner
  // pressed Save in the edit dialog, on a list this function is only ever supposed
  // to narrow or reorder. An empty array is valid
  // (drops every photo). Returns the stored array, or null for a missing
  // collection. The FILES are intentionally left on disk: they are shared,
  // content-addressed uploads, so deleting one could pull the rug out from under
  // another collection (or the same photo re-sent later).
  //
  // THE CAP IS THE COLLECTION'S OWN, not four. This is a REPLACE, so a hardcoded
  // four here did not merely refuse a fifth photo — it DELETED photos 5..16 of a
  // 16-player order the moment the owner reordered the first four, silently, from
  // a screen whose only stated job was reordering. Whatever ceiling the upload
  // routes let past, this one has to be able to write back unchanged, or the
  // admin screen becomes a way to lose a buyer's photos.
  //
  // It is also a CEILING and not a floor: a collection whose count has come back
  // down keeps the photos above it (pawnPhotoEntries slices them off at print
  // time, which is undoable) rather than having them narrowed away here, so this
  // reads the LONGER of the two — the stored list and the current slot count.
  adminSetPawnImages(id, paths) {
    const c = this.getCollection(id);
    if (!c) return null;
    const cap = Math.max(playersFor(c), Array.isArray(c.pawn_images) ? c.pawn_images.length : 0);
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(paths) ? paths : []) {
      if (!pawnPathOk(raw) || seen.has(raw)) continue;
      seen.add(raw);
      out.push(raw);
      if (out.length === cap) break;
    }
    c.pawn_images = out;
    // Drop cutout records for photos that are no longer attached, so the map can
    // never outgrow the list it annotates. Keyed by path, so the photos that
    // SURVIVE a removal/reorder keep their own cutout — no re-cut needed.
    c.pawn_cutouts = keepPawnKeys(c.pawn_cutouts, out);
    c.pawn_view = keepPawnKeys(c.pawn_view, out);
    saveDb();
    return c.pawn_images;
  },

  // Admin: edit the FULFILMENT of an existing order — its version (digital /
  // pickup / delivery / custom) and, for a delivery, the shipping address. This
  // is the "she asked on WhatsApp to switch to pickup" fix, so unlike setOrder it
  // MUTATES the order in place: payment state, provenance, the pending PeleCard
  // handshake and any production result all survive the edit.
  //
  // Pricing rule:
  //   • UNPAID order — a version change re-prices from settings, exactly like
  //     placing that order fresh, so the pay link charges the right amount.
  //   • PAID order — the total is history (that is what was actually charged) and
  //     is never rewritten. Money owed either way is settled off-system.
  // A delivery version requires a complete address. Switching AWAY from delivery
  // keeps the stored address (a mis-click is then undoable); nothing reads it for
  // a non-delivery order.
  // Returns the updated order, or {error} — 'not found' (no collection), 'no
  // order' (nothing ordered yet), 'bad version', 'address required'.
  adminUpdateOrder(id, { version, address, quantity, one_box } = {}) {
    const c = this.getCollection(id);
    if (!c) return { error: 'not found' };
    if (!c.order) return { error: 'no order' };
    const next = version == null ? c.order.version : version;
    if (!Object.prototype.hasOwnProperty.call(ORDER_PRICES, next)) return { error: 'bad version' };
    let addr = c.order.address || null;
    if (next === 'delivery') {
      // An address body is optional when the order ALREADY has one (a version-only
      // edit); a delivery order with neither is rejected.
      addr = address == null ? addr : sanitizeAddress(address);
      if (!addr) return { error: 'address required' };
    }
    const nextQty = sanitizeQuantity(quantity == null ? c.order.quantity || 1 : quantity);
    // The box choice follows the same rule as the copy count: absent means "leave
    // it", and an order that never had one keeps not having one (one box).
    const nextOneBox = one_box === undefined ? c.order.one_box : sanitizeOneBox(one_box);
    // An UNPAID order re-prices on any change to what is being bought — version,
    // copy count, or (for delivery) whether the one-time shipping fee applies. A
    // PAID order's total is history: it is what the card was actually charged, and
    // rewriting it would make the receipt lie. Money owed either way is settled
    // off-system, exactly as with a version change.
    //
    // The SAME rule as the buyer's own path (setOrder): an unpaid order prices
    // from today's settings on any edit. This once re-priced only when the version
    // or the copy count changed, to stop an address fix moving a stored total out
    // from under a charge already on its way — but the delivery fee and the total
    // no longer take part in the price key, so that refusal cannot happen, and the
    // guard only left the two paths disagreeing: an admin edit kept yesterday's
    // fee while a buyer edit re-priced, so the admin table could show a total the
    // server would never charge. A fee that moves under a settling charge is
    // reported to the owner instead — `reportFeeMovedOnSettle` in server/index.js,
    // which both providers' callbacks reach through `settleVerifiedPayment`.
    if (!c.order.paid) {
      const unit =
        next === c.order.version && Number.isInteger(c.order.unit_price)
          ? c.order.unit_price
          : versionPrice(next);
      c.order.quantity = nextQty;
      c.order.unit_price = unit;
      c.order.delivery_fee = deliveryFeeFor(next, nextQty, nextOneBox);
      c.order.total = orderTotal(next, nextQty, unit, nextOneBox);
    }
    // Like the version, the box choice is FULFILMENT and is editable on a paid
    // order too — it decides how many stickers print and how many shipments HFD
    // is booked for. The money is not re-charged: a paid order's fee and total
    // stay what the card was charged, and any difference is settled off-system.
    if (nextOneBox === undefined) delete c.order.one_box;
    else c.order.one_box = nextOneBox;
    c.order.version = next;
    c.order.address = addr;
    saveDb();
    return c.order;
  },

  // How the buyer ARRIVED, written AFTER creation. The order-placing path does not
  // come through here — createCollection takes `arrival` in its options so the one
  // save it already does carries it — so this is for a collection made without one.
  // Never the landing URL: that can carry the owner token. /api/track credits the
  // eventual purchase to this instead of to the browser that opens the confirmation
  // page, which is often a different device reached from one of our own emails.
  // First write wins: a later caller cannot re-attribute a sale already on the books.
  setArrival(id, touch) {
    const c = this.getCollection(id);
    const arrival = sanitizeArrival(touch);
    if (!c || c.arrival || !arrival) return false;
    c.arrival = arrival;
    saveDb();
    return true;
  },

  // Owner-only: attach/replace the order on a collection.
  // Returns the stored order, or an {error} object on bad input/auth.
  //
  // opts.admin — an internal/admin call (e.g. the bespoke custom-order route). It
  //   BYPASSES the public version-enable gate + the version-lock, so the owner can
  //   hand-create a custom (599₪) order even while `custom` is hidden from public
  //   buyers. Public routes (/order, /pay/init) never pass it.
  setOrder(id, ownerToken, { version, address, quantity, one_box } = {}, opts = {}) {
    const admin = !!(opts && opts.admin);
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return { error: 'forbidden' };
    if (!Object.prototype.hasOwnProperty.call(ORDER_PRICES, version)) {
      return { error: 'bad version' };
    }
    // Version-lock policy for PUBLIC callers (an admin call bypasses all of this):
    //   • A PAID order is immutable — a completed purchase is never re-charged or
    //     downgraded, whatever version is POSTed.
    //   • An ADMIN-CREATED order (source==='admin', e.g. a bespoke 599₪ custom
    //     quote) is LOCKED to its version: the buyer may re-submit the SAME version
    //     to pay it, but can never switch it to a cheaper one. This is the backstop
    //     against a client downgrading a 599₪ custom order to pickup (199₪).
    //   • An ordinary UNPAID public order is NOT locked — the buyer may still
    //     freely switch to any ENABLED version (re-priced from settings). A buyer
    //     who abandons a card session for one version must be able to order another.
    const cur = c.order || null;
    const curPaid = !!(cur && cur.paid);
    const curAdmin = !!(cur && cur.source === 'admin');
    const sameVersion = !!(cur && cur.version === version);
    if (!admin) {
      if (curPaid) return { error: 'version locked' };
      if (curAdmin && !sameVersion) return { error: 'version locked' };
    }
    // An existing UNPAID order preserves its stored total + pending PeleCard
    // handshake when the SAME version is re-submitted (e.g. paying an admin custom
    // quote, or updating a delivery address without changing the version).
    const existing = cur && !curPaid ? cur : null;
    const sameAsExisting = !!(existing && existing.version === version);
    // Reject a version the owner has turned OFF in admin (settings) exactly like an
    // unknown one — a disabled option can never be charged even if a client POSTs
    // it directly. EXEMPT: an admin call, or re-submitting the order's own locked
    // version (a buyer must be able to pay an admin-created custom order even
    // though `custom` is hidden from the public checkout).
    if (!admin && !sameAsExisting && !versionEnabled(version)) {
      return { error: 'version unavailable' };
    }
    let addr = null;
    if (version === 'delivery') {
      addr = sanitizeAddress(address);
      if (!addr) return { error: 'address required' };
    }
    // Preserve the pending PeleCard handshake (ParamX tokens) when an existing
    // UNPAID order is re-set — an in-flight pay session must still be matchable
    // even if the owner tweaks the version/address before completing payment.
    const prevPelecard = c.order && !c.order.paid ? c.order.pelecard || null : null;
    // Gift vouchers already redeemed toward this unpaid order, and the card part
    // that settled beside them (server/stores/gift-vouchers.js). That is money
    // taken: a re-set order still owes only the rest, so they survive it.
    const prevGift =
      c.order && !c.order.paid
        ? {
            ...(c.order.gift_vouchers ? { gift_vouchers: c.order.gift_vouchers } : {}),
            ...(c.order.gift_settle ? { gift_settle: c.order.gift_settle } : {}),
          }
        : {};
    // How many copies of the same deck. Absent means "don't change it" on a
    // re-submit (an address edit must not silently reset the count to 1) and 1 on
    // a fresh order.
    const copies = sanitizeQuantity(
      quantity == null ? (sameAsExisting && existing.quantity) || 1 : quantity
    );
    // The PER-COPY price, and whether shipping is added on top.
    //
    // An UNPAID order always prices from current settings — including one placed
    // before copies existed, which stored a single all-in total with no separate
    // fee. That is the owner's rule (an unpaid order is re-priced at today's
    // prices, the same rule adminUpdateOrder follows), and it is also what makes
    // the arithmetic safe: collect.html's renderTotal prices from settings too,
    // so the number on the screen and the number charged agree BY CONSTRUCTION
    // rather than by coincidence.
    //
    // The previous attempt special-cased a legacy record by reusing its stored
    // all-in total as the per-copy price. That was one-shot: it then PERSISTED
    // that figure as unit_price, so the next /pay/init no longer recognised the
    // record as legacy and added shipping on top of a number that already
    // contained it — checkout showed 239 and the card was charged 278 on the
    // second press. Pricing every unpaid order the same way removes the case
    // rather than patching it.
    //
    // A quoted per-copy price (an admin custom quote) still survives a re-submit.
    const unitPrice =
      sameAsExisting && Number.isInteger(existing.unit_price)
        ? existing.unit_price
        : versionPrice(version);
    // The box choice (see "boxes" above). Stated by the client → that. Not stated
    // on a re-submit → whatever the order already had, INCLUDING nothing: an order
    // placed before the choice existed stays one box with the fee once, rather
    // than being re-priced to one box per copy because someone fixed an address.
    // Not stated on a brand-new order → one box per copy, the default.
    const oneBox =
      sanitizeOneBox(one_box) !== undefined
        ? sanitizeOneBox(one_box)
        : existing
          ? existing.one_box
          : false;
    const fee = deliveryFeeFor(version, copies, oneBox);
    c.order = {
      version,
      // Copies of the same game, and the per-copy price behind the total. Kept as
      // their own fields so a receipt can show the arithmetic rather than a bare
      // sum the buyer has to take on trust.
      quantity: copies,
      unit_price: unitPrice,
      // Shipping for the whole order: the per-box fee times the box count (0 for
      // pickup). See deliveryFeeFor.
      delivery_fee: fee,
      // Whether every copy goes in one box. Left OFF the record when undefined, so
      // an order that predates the choice reads exactly as it did.
      ...(oneBox === undefined ? {} : { one_box: oneBox }),
      // The authoritative charge. Always recomputed here — never accepted from a
      // client — so a tampered payload cannot buy five decks at the price of one.
      // Summed from the SAME unit/fee stored above rather than via orderTotal(),
      // which would re-derive the fee from settings and re-add shipping to a
      // legacy all-in total.
      total: unitPrice * copies + fee,
      address: addr,
      ordered_at: nowIso(),
      paid: false,
      paid_at: null,
      // Provenance. 'admin' marks a hand-created order (e.g. a custom quote); it
      // is version-locked for public callers (see the lock policy above). A buyer
      // re-submitting an admin order's own version PRESERVES the flag so it stays
      // locked; a brand-new public order is 'public' and freely switchable.
      source: admin ? 'admin' : (existing && existing.source) || 'public',
      // Pending card-payment handshake (PeleCard); null until pay/init runs.
      pelecard: prevPelecard,
      ...prevGift,
    };
    saveDb();
    return c.order;
  },

  // Record a PeleCard init handshake as a SESSION on the order. Each pay/init is
  // its OWN session record { token, charged_total, coupon, discount_pct,
  // transaction_id, resolved } — an owner may open the pay modal more than once
  // (with different coupons), and PeleCard's callback for ANY of those sessions
  // must verify against THAT session's own amount, not a shared order value.
  // Sessions ACCUMULATE (capped). Returns false when there is no order.
  recordPaymentInit(
    id,
    {
      paramToken,
      transactionId,
      charged_total,
      coupon,
      discount_pct,
      metaCtx,
      provider,
      priceKey,
      feeAtInit,
      voucherCredit,
      gift,
    } = {}
  ) {
    const c = this.getCollection(id);
    if (!c || !c.order) return false;
    c.order.pelecard = pushPaySession(c.order.pelecard, {
      gift,
      paramToken,
      transactionId,
      charged_total,
      coupon,
      discount_pct,
      metaCtx,
      provider,
      priceKey,
      feeAtInit,
      voucherCredit,
    });
    saveDb();
    return true;
  },

  // --- shipping bought AFTER the order was paid -------------------------------
  //
  // "She picked pickup, the party moved, now she wants it delivered." The paid
  // order is immutable to public callers — setOrder refuses outright — and that
  // is not a rule to loosen: it is the only thing between a paid order and a
  // client re-posting a cheaper version. So the upgrade is its own small
  // purchase: the shipping fee, charged once, on its own PeleCard session.
  //
  // Only when that charge LANDS does the order converge onto the shape it would
  // have had if she had ticked delivery at checkout — version 'delivery', the
  // address, the fee in the total. Everything downstream (the orders table, the
  // emails, the press run, the admin's own edit dialog) then needs to know
  // nothing about upgrades at all.

  // Can this collection still add delivery, and what would it cost? ONE place,
  // so the route, the payload the page renders from and the charge itself cannot
  // disagree about whether it is on offer. Null for an unknown collection.
  shippingUpgrade(id) {
    const c = this.getCollection(id);
    if (!c) return null;
    const order = c.order || null;
    const cur = (order && order.shipping) || null;
    // Priced like checkout would have priced it: per box, for the boxes this order
    // goes out in — a paid pickup of three separate boxes becomes three parcels.
    const boxes = order ? boxesFor(order.quantity || 1, order.one_box) : 1;
    const fee = deliveryFee() * boxes;
    const paid = !!(cur && cur.paid);
    let reason = null;
    if (paid) reason = 'paid';
    // Nothing to add shipping TO. An unpaid order still has its own checkout,
    // where delivery is a tick — this is not a second way to buy the game.
    else if (!order || !order.paid) reason = 'no paid order';
    else if (order.version === 'pdf') reason = 'digital';
    else if (order.version === 'delivery') reason = 'already delivery';
    // The owner's rule, and the honest one: once the collection is closed the
    // deck is at the printer and where it goes has already been decided.
    else if (this.effectiveStatus(c) !== 'open') reason = 'closed';
    else if (!versionEnabled('delivery')) reason = 'unavailable';
    else if (!(fee > 0)) reason = 'unavailable';
    return {
      offered: !reason,
      reason,
      fee,
      boxes,
      paid,
      address: (cur && cur.address) || null,
      charged_total: cur && cur.charged_total != null ? cur.charged_total : null,
      paid_at: (cur && cur.paid_at) || null,
    };
  },

  // Stage the upgrade with the address it ships to, ready for a charge. Owner
  // gated and re-checked against shippingUpgrade, because the page that renders
  // the offer and the request that acts on it are minutes apart — the collection
  // can close in between. Returns the record, or { error }.
  startShippingUpgrade(id, ownerToken, { address } = {}) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return { error: 'forbidden' };
    const state = this.shippingUpgrade(id);
    if (state.paid) return { error: 'already paid' };
    if (!state.offered) return { error: state.reason === 'closed' ? 'closed' : 'unavailable' };
    const addr = sanitizeAddress(address);
    if (!addr) return { error: 'address required' };
    // Keep an in-flight handshake across a re-stage, for the same reason setOrder
    // does: she may fix a typo in the address with the pay window still open.
    const prev = c.order.shipping && !c.order.shipping.paid ? c.order.shipping.pelecard : null;
    c.order.shipping = {
      // The fee is re-read here and CHARGED from here, so a price change between
      // rendering the offer and paying it can never bill yesterday's number.
      fee: state.fee,
      address: addr,
      requested_at: nowIso(),
      paid: false,
      paid_at: null,
      pelecard: prev || null,
    };
    saveDb();
    return c.order.shipping;
  },

  // The upgrade's own PeleCard handshake. Same protocol as the order's, on its
  // own session list — the two charges are different amounts and each callback
  // must verify against its own.
  recordShippingInit(
    id,
    { paramToken, transactionId, charged_total, provider, priceKey, feeAtInit } = {}
  ) {
    const c = this.getCollection(id);
    if (!c || !c.order || !c.order.shipping) return false;
    c.order.shipping.pelecard = pushPaySession(c.order.shipping.pelecard, {
      paramToken,
      transactionId,
      charged_total,
      provider,
      priceKey,
      feeAtInit,
      // No coupons on shipping: a discount code buys a game, not postage.
      coupon: null,
      discount_pct: null,
    });
    saveDb();
    return true;
  },

  // The upgrade is paid — and the order BECOMES a delivery order.
  //
  // Idempotent on the paid flag, because a PeleCard callback can arrive twice and
  // the second one must not add the fee to the total a second time.
  markShippingPaid(id, meta = {}) {
    const c = this.getCollection(id);
    if (!c || !c.order || !c.order.shipping || c.order.shipping.paid) return false;
    const sh = c.order.shipping;
    sh.paid = true;
    sh.paid_at = nowIso();
    if (meta.method) sh.paid_method = meta.method;
    if (meta.transactionId) sh.paid_transaction_id = meta.transactionId;
    if (meta.approvalNo) sh.paid_approval_no = meta.approvalNo;
    // Same on the upgrade: it is its own charge, so it is its own dispute.
    if (meta.voucherNo) sh.paid_voucher_no = meta.voucherNo;
    if (meta.charged_total != null) sh.charged_total = Number(meta.charged_total);
    if (meta.token && sh.pelecard && Array.isArray(sh.pelecard.sessions)) {
      const s = sh.pelecard.sessions.find((x) => x.token === meta.token);
      if (s) s.resolved = true;
    }
    // CONVERGE. From here this is a delivery order like any other, and the record
    // of how it got that way lives in `order.shipping` rather than in a special
    // case every reader would have to know about.
    c.order.version = 'delivery';
    c.order.address = sh.address;
    c.order.delivery_fee = sh.fee;
    c.order.total = Number(c.order.total || 0) + sh.fee;
    // What the customer has actually paid us, across both transactions. The
    // per-transaction amounts are still separable — the order's own charge is on
    // each pay session, the upgrade's on `order.shipping.charged_total` — but the
    // one number a receipt or a summary page shows has to be the sum, or it
    // understates what was taken from her card.
    if (c.order.charged_total != null) {
      const extra = sh.charged_total != null ? sh.charged_total : sh.fee;
      c.order.charged_total = Number(c.order.charged_total) + Number(extra);
    }
    saveDb();
    return true;
  },

  // Whether an order has a RECENT in-flight REAL (non-free) pay session: one with
  // a gateway transaction_id and a positive charge, not yet resolved, AND started
  // within SESSION_TTL_MS. A free/coupon path must refuse while such a session
  // exists (else the customer could be charged for a "free" order) — but an
  // abandoned session past the TTL must NOT block the free path forever.
  hasInFlightRealSession(order) {
    if (!order || !order.pelecard || !Array.isArray(order.pelecard.sessions)) return false;
    const now = Date.now();
    return order.pelecard.sessions.some(
      (s) =>
        s &&
        !s.resolved &&
        // PeleCard hands out a transaction id at init; Tranzila has none until
        // the buyer pays, so an open Tranzila window counts by its provider.
        (s.transaction_id || s.provider === 'tranzila') &&
        Number(s.charged_total) > 0 &&
        s.initiated_at &&
        now - Date.parse(s.initiated_at) < SESSION_TTL_MS
    );
  },

  // Has this provider transaction already paid for something — an order or a
  // shipping upgrade? One real charge pays for one purchase. Defence in depth
  // behind the token check in tranzila.verifyTransaction: a notify replayed
  // against a second session of the same amount still cannot spend it twice.
  isTransactionUsed(method, transactionId) {
    if (!method || transactionId == null || transactionId === '') return false;
    const id = String(transactionId);
    return _db.collections.some((c) => {
      const o = c.order;
      if (!o) return false;
      if (o.paid_method === method && String(o.paid_transaction_id) === id) return true;
      // The card part of a gift-voucher order, settled while its vouchers are
      // redeemed (server/stores/gift-vouchers.js): spent from that moment.
      const gcards = (o.gift_settle && o.gift_settle.cards) || [];
      if (gcards.some((k) => k.method === method && String(k.transaction_id) === id)) return true;
      const sh = o.shipping;
      return !!(sh && sh.paid_method === method && String(sh.paid_transaction_id) === id);
    });
  },

  // Abandon every in-flight pay session on an order: the buyer CLOSED the payment
  // window, so no charge can still land from it. Without this the session stays
  // "in flight" for the whole TTL and deadlocks the free/coupon path — the buyer
  // is told to close a window they have already closed, with no way to clear it
  // (the bug behind "the pay button does nothing").
  //
  // `resolved` here means only "no longer in flight". It does NOT hide the
  // session from the PeleCard callback: getCollectionByPayToken / sessionByToken
  // look sessions up by TOKEN regardless of this flag, so a charge that somehow
  // still completes on an abandoned session is honoured and verified against its
  // own amount exactly as before. Abandoning costs the buyer nothing; leaving it
  // in flight locks them out.
  //
  // Owner-token gated. Returns the number abandoned, or null when not authorised.
  abandonPaySessions(id, ownerToken) {
    const c = this.getCollection(id);
    if (!c || c.owner_token !== ownerToken) return null;
    if (!c.order || !c.order.pelecard || !Array.isArray(c.order.pelecard.sessions)) return 0;
    // A PAID order has nothing in flight worth clearing, and rewriting its
    // sessions would only muddy the payment record.
    if (c.order.paid) return 0;
    let n = 0;
    for (const s of c.order.pelecard.sessions) {
      if (s && !s.resolved) {
        s.resolved = true;
        s.abandoned_at = nowIso();
        n += 1;
      }
    }
    if (n) saveDb();
    return n;
  },

  // Find the collection whose order has a pay SESSION with this ParamX token
  // (the AdditionalDetailsParamX PeleCard echoes back). Returns null if none.
  getCollectionByPayToken(token) {
    if (!token) return null;
    return (
      _db.collections.find(
        (c) =>
          c.order &&
          c.order.pelecard &&
          Array.isArray(c.order.pelecard.sessions) &&
          c.order.pelecard.sessions.some((s) => s.token === token)
      ) || null
    );
  },

  // Resolve a ParamX token to its { collection, session } pair, or null. The
  // callback uses this to verify against the SESSION's own charged_total.
  getPaymentSessionByToken(token) {
    const c = this.getCollectionByPayToken(token);
    if (!c) return null;
    const session = c.order.pelecard.sessions.find((s) => s.token === token) || null;
    return session ? { collection: c, session, kind: 'order' } : null;
  },

  // The same lookup across BOTH kinds of charge — the order, and a shipping
  // upgrade bought on top of an already-paid one. PeleCard has one callback URL
  // and one token space, so the callback cannot know which purchase it is being
  // told about; this is what tells it. `kind` is 'order' or 'shipping', and the
  // caller marks the matching one paid.
  //
  // The order is searched FIRST so nothing about the original charge changes.
  findPaySession(token) {
    if (!token) return null;
    const own = this.getPaymentSessionByToken(token);
    if (own) return own;
    const c =
      _db.collections.find(
        (x) =>
          x.order &&
          x.order.shipping &&
          x.order.shipping.pelecard &&
          Array.isArray(x.order.shipping.pelecard.sessions) &&
          x.order.shipping.pelecard.sessions.some((s) => s.token === token)
      ) || null;
    if (!c) return null;
    const session = c.order.shipping.pelecard.sessions.find((s) => s.token === token) || null;
    return session ? { collection: c, session, kind: 'shipping' } : null;
  },

  // TRANZILA SWEEP STATE (server/tranzila-sweep.js): when the terminal's rows
  // were last read, which transaction indexes the owner has already been told
  // about, the alerts not yet delivered, and when alert batches went out in the
  // last hour (the hourly cap). One small object, persisted, so a restart neither
  // re-reads months of rows, re-alerts, loses an alert, nor resets the cap.
  // Absent from every store written before it existed; created on first use.
  tranzilaSweepState() {
    if (!_db.tranzila_sweep || typeof _db.tranzila_sweep !== 'object') _db.tranzila_sweep = {};
    return _db.tranzila_sweep;
  },

  saveTranzilaSweepState() {
    saveDb();
  },

  // See orderPriceKey / shippingPriceKey above.
  orderPriceKey(order) {
    return orderPriceKey(order);
  },
  shippingPriceKey(shipping) {
    return shippingPriceKey(shipping);
  },

  // Was this session opened recently enough that a charge for it can still be on
  // its way? `resolved` is deliberately NOT consulted: it is set by the browser's
  // fire-and-forget close beacon (abandonPaySessions), which on Tranzila fires
  // while the order is still unpaid — the sweep is what settles it — so a buyer
  // who paid and closed the window would look "not paying" a moment later.
  isPaySessionRecent(session) {
    return (
      !!session &&
      !!session.initiated_at &&
      Date.now() - Date.parse(session.initiated_at) < SESSION_TTL_MS
    );
  },

  // Is there a purchase still unpaid whose session this provider opened since
  // `sinceMs`? Then a buyer may be paying right now, and the sweep runs often.
  hasRecentUnpaidProviderSession(provider, sinceMs) {
    const recent = (holder) =>
      !!holder &&
      Array.isArray(holder.sessions) &&
      holder.sessions.some(
        (s) =>
          s && s.provider === provider && s.initiated_at && Date.parse(s.initiated_at) >= sinceMs
      );
    return _db.collections.some((c) => {
      const o = c && c.order;
      if (!o) return false;
      if (!o.paid && recent(o.pelecard)) return true;
      return !!(o.shipping && !o.shipping.paid && recent(o.shipping.pelecard));
    });
  },

  // The purchases still unpaid whose NEWEST session on this provider was opened
  // in (fromMs, toMs]: one entry each. A purchase with a later window still open
  // is left for the window that holds its newest session. For the sweep's
  // stale-session alert (server/tranzila-sweep.js). `resolved` is not consulted,
  // for the reason given above isPaySessionRecent. A delivery fee paid on its own
  // is its own purchase, marked as such.
  unpaidProviderSessionsBetween(provider, fromMs, toMs) {
    const newestIn = (holder) => {
      if (!holder || !Array.isArray(holder.sessions)) return null;
      let best = null;
      for (const s of holder.sessions) {
        if (!s || s.provider !== provider || !s.initiated_at) continue;
        if (!best || Date.parse(s.initiated_at) > Date.parse(best)) best = s.initiated_at;
      }
      const t = best ? Date.parse(best) : NaN;
      return t > fromMs && t <= toMs ? best : null;
    };
    const out = [];
    for (const c of _db.collections) {
      const o = c && c.order;
      if (!o) continue;
      const ref = String(c.order_no || c.id);
      const own = !o.paid && newestIn(o.pelecard);
      if (own) out.push({ order: ref, initiated_at: own });
      const ship = o.shipping && !o.shipping.paid && newestIn(o.shipping.pelecard);
      if (ship) out.push({ order: ref + ' (משלוח)', initiated_at: ship });
    }
    return out;
  },

  // Admin: flip an order between "still here" and SENT TO THE PRINT SHOP. The
  // first of the two hand-pressed production steps: the PDF is generated (that
  // is `order.production`, which the generator sets by itself), the owner mails
  // it to the print shop, and she presses this to say she has.
  //
  // A status marker and nothing more — it sends no mail to anybody. The print
  // shop hears from the owner the way it always has; this only records that it
  // happened, so the orders list can answer "what is out at the printer" and so
  // `setOrderReady` has something to gate on.
  //
  // `sent_to_print_at` is both the flag and the record of WHEN, for the same
  // reason `ready_at` is: a countable date can never drift out of step with the
  // orders the way a separate running total could.
  //
  // Returns { order, changed, error } — `error` is set instead of unsetting the
  // flag when the order is already marked ready for the customer, because
  // "ready" is defined as "back from print" and taking the print stamp out from
  // under it would leave a state the pipeline cannot produce. The owner un-marks
  // ready first. Null when there is no such collection or no order on it.
  setOrderSentToPrint(id, sent) {
    const c = this.getCollection(id);
    if (!c || !c.order) return null;
    const want = !!sent;
    const had = !!c.order.sent_to_print_at;
    if (want === had) return { order: c.order, changed: false };
    if (!want && c.order.ready_at) return { order: c.order, changed: false, error: 'ready' };
    c.order.sent_to_print_at = want ? nowIso() : null;
    saveDb();
    return { order: c.order, changed: true };
  },

  // Admin: flip an order between "being made" and READY — printed, and either
  // waiting to be collected or about to go out. A toggle, not a one-way latch:
  // the owner presses it by hand and must be able to take it back when she
  // presses the wrong row.
  //
  // GATED ON THE PRINT SHOP. An order is only "ready" once it is back from
  // Galor, so it cannot be marked ready before it was ever sent — and pressing
  // this is what emails the customer, which is the one step in the pipeline that
  // cannot be taken back. The gate lives HERE rather than only in the admin page
  // because that is what makes it true of the data: a stale tab, a replayed
  // request or a future caller all meet the same rule.
  //
  // `ready_at` is both the flag and the record of WHEN, which is what makes the
  // "how many printed" tally on the dashboard countable rather than a separate
  // number that could drift out of step with the orders themselves.
  //
  // Returns { order, changed, error } — `changed` false when it was already in
  // the requested state, so the caller can avoid re-sending the customer's email
  // on a double-tap; `error: 'not_sent_to_print'` when the gate refused it. Null
  // when there is no such collection or no order on it.
  setOrderReady(id, ready) {
    const c = this.getCollection(id);
    if (!c || !c.order) return null;
    const want = !!ready;
    const had = !!c.order.ready_at;
    if (want === had) return { order: c.order, changed: false };
    // Undo is never gated: taking a wrong press back must always be possible,
    // and it only ever moves the order backwards through the pipeline.
    if (want && !c.order.sent_to_print_at) {
      return { order: c.order, changed: false, error: 'not_sent_to_print' };
    }
    c.order.ready_at = want ? nowIso() : null;
    saveDb();
    return { order: c.order, changed: true };
  },

  // How many orders are out at the print shop and not yet back — the two stamps
  // read together, because an order that has come back is no longer "at Galor"
  // even though its sent stamp stays on it as the record that it went.
  countSentToPrintOrders() {
    return _db.collections.filter((c) => c.order && c.order.sent_to_print_at && !c.order.ready_at)
      .length;
  },

  // How many orders have been marked ready (i.e. printed). Counted from the
  // orders themselves rather than kept as a running total, so it can never
  // disagree with what the list shows — an undo lowers it by construction.
  countReadyOrders() {
    return _db.collections.filter((c) => c.order && c.order.ready_at).length;
  },

  // The HFD parcels booked for a delivery order (server/hfd.js). Stored on the
  // order because they ARE part of the order: the shipment number is what the
  // owner quotes to the courier, and the rand number is the customer's tracking
  // link.
  //
  // ONE SHIPMENT PER BOX. Copies packed separately are separate HFD deliveries —
  // each its own booking, number, label and tracking — so the order keeps a LIST,
  // `order.hfd_shipments`, one record per box ({ box: k, shipment_number, ... }).
  // `order.hfd` is kept as box 1's record: it is the shape every order booked
  // before the list existed carries, and hfdShipments() reads such an order as a
  // one-item list, so nothing written before this needs migrating.
  //
  // A patch, not a replace, so cancelling keeps the number that was cancelled —
  // an order's shipping history is evidence, and "there is no shipment" and
  // "shipment 123 was cancelled" are different facts. Pass null to clear every
  // box outright (nothing does today; it exists so a mis-book is recoverable).
  // Returns the stored record for that box, or null when there is no such order.
  setHfdShipment(id, patch, box = 1) {
    const c = this.getCollection(id);
    if (!c || !c.order) return null;
    if (patch === null) {
      c.order.hfd = null;
      delete c.order.hfd_shipments;
      saveDb();
      return null;
    }
    const k = Number.isInteger(box) && box >= 1 ? box : 1;
    const list = hfdShipments(c.order).map((r) => ({ ...r }));
    const i = list.findIndex((r) => r.box === k);
    const rec = { ...(i >= 0 ? list[i] : {}), ...(patch || {}), box: k };
    if (i >= 0) list[i] = rec;
    else list.push(rec);
    list.sort((a, b) => a.box - b.box);
    c.order.hfd_shipments = list;
    c.order.hfd = list.find((r) => r.box === 1) || null;
    saveDb();
    return rec;
  },

  // Every box's shipment record, oldest-shape orders included. See hfdShipments.
  hfdShipments(order) {
    return hfdShipments(order);
  },

  // Mark an existing order as paid. Used by the PeleCard callback and the
  // free-coupon path — the only two real money events. Nothing marks an order
  // paid by hand (there is no admin mark-paid route). meta carries the method +
  // transaction details, the applied coupon/charge (for the order record), and
  // optionally the session `token` to mark that session resolved.
  markPaid(id, meta = {}) {
    const c = this.getCollection(id);
    if (!c || !c.order) return false;
    c.order.paid = true;
    c.order.paid_at = nowIso();
    // Payment is exactly what lifts the quota, so it is exactly what releases the
    // words the quota was holding back. Done here rather than in the PeleCard
    // callback so EVERY route to paid — the card callback, an admin marking it
    // paid by hand — releases them, and no buyer has to re-type a thing.
    //
    // An owner CAN close while still unpaid (the close card shows for any open
    // unpaid order), and closing freezes the word bank the deck is printed from.
    // Paying after that releases words into a list the frozen bank has already
    // been taken from — the page would show them as collected while the deck was
    // built without them, which is the same broken promise this whole change
    // exists to end. So a release that actually moved words discards the bank,
    // under the existing rule: a bank that no longer matches its inputs is worse
    // than no bank, because it still looks authoritative. It re-freezes on the
    // next close. A no-op in the ordinary pay-then-close order, where no bank
    // exists yet.
    if (releaseHeld(id).moved) this.clearWordBank(id);
    if (meta.method) c.order.paid_method = meta.method;
    if (meta.transactionId) c.order.paid_transaction_id = meta.transactionId;
    if (meta.approvalNo) c.order.paid_approval_no = meta.approvalNo;
    // The voucher number a disputes letter cites, stored separately from the
    // approve number so a chargeback is a lookup rather than a guess.
    if (meta.voucherNo) c.order.paid_voucher_no = meta.voucherNo;
    // Record what was actually charged + which coupon on the order for display.
    if (meta.charged_total != null) c.order.charged_total = Number(meta.charged_total);
    if (meta.coupon !== undefined) c.order.coupon = meta.coupon ? normCode(meta.coupon) : null;
    if (meta.discount_pct !== undefined) c.order.discount_pct = meta.discount_pct;
    // A PARTNER coupon earns its blogger money, and the terms are FROZEN onto the
    // order here — the single most important rule in the whole feature. Earnings
    // are reported from these snapshots, never recomputed from the coupon: when
    // the owner later raises a rate from 20 ₪ to 30 ₪, a live recomputation would
    // silently re-price every sale the blogger ever made and invent a debt that
    // was never agreed. What was sold under 20 stays 20, forever.
    //
    // Written on the ONE path both money events pass through (the card callback
    // and the free-coupon path both land in markPaid), so no route can create a
    // paid partner sale that carries no terms.
    // A FRIEND code is single-use, and it is spent HERE — in the same
    // synchronous step that marks the order paid, saved by the one saveDb below —
    // so a payment that fails or is abandoned (and so never reaches markPaid)
    // leaves it unused. consumeFriendCoupon carries the double-use guard: a
    // second order that paid with a code another order already consumed was
    // still charged (the money moved before we heard about it), so it stays
    // paid, but the code is not spent twice and the clash is put on the order
    // and in the log for the owner to see.
    if (meta.coupon !== undefined && c.order.coupon) {
      const spent = this.consumeFriendCoupon(c.order.coupon, c.id);
      // A code claimed from a BOX QR is named on the order, so the orders list
      // and the owner's receipt can say "QR" — how many boxes bring a buyer
      // back is the whole point of printing it. Stamped on a conflict too: the
      // sale still came from a box.
      const personal = spent ? this.getFriendCouponByCode(c.order.coupon) : null;
      if (personal && personal.source === 'qr') c.order.coupon_source = 'qr';
      if (spent === 'conflict') {
        c.order.friend_coupon_conflict = { code: c.order.coupon, at: nowIso() };
        console.error(
          '[friend-coupon] ' +
            orderRef(c) +
            ': paid with ' +
            c.order.coupon +
            ', which another order had already used. The charge stands; the code ' +
            'was not spent twice.'
        );
      }
    }
    // A PARTNER VOUCHER is spent here too, for the same reason and under the same
    // guard (consumeVoucher in server/stores/vouchers.js). The order records
    // WHOSE code paid for it — the pool and the partner — so the orders list and
    // the revenue page can say "Hi Tech Zone" without a lookup that a later
    // rename or a deleted pool could break. On a conflict the order carries
    // `voucher_conflict` instead, and no `voucher`: the reseller is billed for
    // the code once, on the order that spent it.
    if (meta.coupon !== undefined && c.order.coupon) {
      const spent = this.consumeVoucher(c.order.coupon, c.id);
      if (spent === 'consumed' || spent === 'already') {
        const v = this.getVoucherByCode(c.order.coupon);
        const pool = v ? this.getVoucherPool(v.pool_id) : null;
        c.order.voucher = {
          code: v ? v.code : c.order.coupon,
          pool_id: v ? v.pool_id : null,
          partner_name: pool ? pool.partner_name : '',
          credit: meta.voucher_credit != null ? Number(meta.voucher_credit) : null,
        };
      } else if (spent === 'conflict') {
        c.order.voucher_conflict = { code: c.order.coupon, at: nowIso() };
        console.error(
          '[voucher] ' +
            orderRef(c) +
            ': paid with ' +
            c.order.coupon +
            ', which another order had already used. The charge stands; the code ' +
            'was not spent twice.'
        );
      }
    }
    if (c.order.coupon) {
      const cp = this.getCouponByCode(c.order.coupon);
      if (cp && cp.commission_type) {
        c.order.commission = {
          code: cp.code,
          type: cp.commission_type,
          value: cp.commission_value,
          amount: commissionFor(c.order, { type: cp.commission_type, value: cp.commission_value }),
        };
      }
    }
    // The Meta report rides on THIS save rather than paying for its own. The
    // payment callback writes the whole store here already, and a measurement
    // side-effect must not add a second synchronous whole-file write to the hot
    // path of a charge that has just gone through.
    //   metaCtx   — the buyer's device details, for a path (the free-coupon one)
    //               that never opened a PeleCard handshake to hold them.
    //   metaClaim — claim the report now, so the caller can send without writing.
    if (meta.metaCtx) {
      c.order.pelecard = c.order.pelecard || { sessions: [] };
      c.order.pelecard.meta_ctx = meta.metaCtx;
    }
    if (meta.metaClaim && claimable(c.order.meta_report)) {
      const tries = Number((c.order.meta_report && c.order.meta_report.tries) || 0);
      c.order.meta_report = { at: nowIso(), ...(tries ? { tries } : {}) };
    }
    // Mark the matched pay session resolved so it's no longer "in flight".
    if (meta.token && c.order.pelecard && Array.isArray(c.order.pelecard.sessions)) {
      const s = c.order.pelecard.sessions.find((x) => x.token === meta.token);
      if (s) s.resolved = true;
    }
    // A custom ("hand-designed just for you") order needs manual design work once
    // paid — flag a production sub-state so the admin dashboard surfaces it as
    // awaiting design. Mirrored to the collection (like setProduction) and never
    // clobbers an already-recorded production state.
    if (c.order.version === 'custom' && !c.order.production) {
      const rec = { state: 'needs_design', custom: true, flagged_at: c.order.paid_at };
      c.order.production = rec;
      c.production = rec;
    }
    saveDb();
    return true;
  },

  // --- the Meta Conversions API report, as a state rather than a flag --------
  //
  // A stamp that says "claimed" is not the same as a report that happened, and
  // treating them as one loses sales silently: the claim is written before the
  // request leaves, so a deploy inside the six-second timeout would leave an
  // order marked reported that Meta never heard about, with nothing to retry it.
  //
  // So `order.meta_report` carries what actually happened:
  //   { at }                     a send is in flight (or died in flight)
  //   { at, ok: true }           Meta accepted it. Final.
  //   { at, permanent, error }   Meta refused in a way retrying cannot fix
  //                              (a bad token, a revoked pixel). Final.
  //   { error }                  the last attempt failed transiently — no `at`,
  //                              so the next caller may claim it again.
  // An in-flight claim older than META_REPORT_STALE_MS is treated as died in
  // flight, which is what makes the boot sweep (server/index.js) able to pick it
  // up without a second bookkeeping field.
  claimMetaReport(id, { save = true } = {}) {
    const c = this.getCollection(id);
    if (!c || !c.order || !c.order.paid) return false;
    if (!claimable(c.order.meta_report)) return false;
    // THE ATTEMPT COUNT SURVIVES THE CLAIM. It is the only thing that knows this
    // order has failed before, and a claim that reset it to zero would hand the
    // backoff a fresh start on every attempt — which is no backoff at all.
    const tries = Number((c.order.meta_report && c.order.meta_report.tries) || 0);
    c.order.meta_report = { at: nowIso(), ...(tries ? { tries } : {}) };
    if (save) saveDb();
    return true;
  },

  // Claim a whole BATCH under one write. The boot sweep can have fifty orders to
  // pick up, and claiming them one at a time is fifty whole-store writes back to
  // back — hundreds of milliseconds each at real order counts — twenty seconds
  // after boot, on a box that is already serving. Returns the ids actually
  // claimed, which is what the caller may then send.
  claimMetaReports(ids = []) {
    const claimed = [];
    for (const id of ids) if (this.claimMetaReport(id, { save: false })) claimed.push(id);
    if (claimed.length) saveDb();
    return claimed;
  },

  // Hand a FINAL failure back for another try.
  //
  // "The token was wrong and I fixed it" is a real recovery path, and without
  // this there is no way back from it: a permanent mark stops claimMetaReport,
  // is excluded from staleMetaReports, and nothing else clears it — the sales
  // taken in that window would be lost short of hand-editing the store.
  //
  // The cleared shape is exactly what a TRANSIENT failure leaves behind (an
  // error, no `at`, no verdict), so every existing reader picks it up with no
  // special case of its own. The device details are already gone by then, so a
  // recovered report carries the order number and the money but not the match
  // keys — the sale counts, the attribution is weaker. Pass an `id` for one
  // order, or nothing for every one of them.
  clearPermanentMetaReports({ id = '', limit = 500 } = {}) {
    const cleared = [];
    for (const c of _db.collections) {
      if (id && c.id !== id) continue;
      const r = c.order && c.order.meta_report;
      if (!r || !r.permanent) continue;
      c.order.meta_report = { error: 'cleared: ' + String(r.error || 'permanent') };
      cleared.push(c.id);
      if (cleared.length >= limit) break;
    }
    if (cleared.length) saveDb();
    return cleared;
  },

  // THE BUYER'S DEVICE DETAILS HAVE A LIFE OF THEIR OWN.
  //
  // finishMetaReport deletes them when a report ENDS, and for a long time that
  // was described as the whole story. It is not, because two very ordinary
  // orders never reach it:
  //   • the abandoned checkout — a buyer opens the card form and walks away, so
  //     no payment, no report, no deletion, ever. On any normal abandon rate
  //     these are MOST of the stored rows;
  //   • the report that failed transiently and then aged out of the seven-day
  //     sweep window — kept on purpose for a retry that will now never come.
  // Collections themselves are never purged (expiry only changes their status),
  // so "forever" means forever. This is the sweep that ends both cases.
  //
  // One write for the whole pass, and none at all when there is nothing to drop.
  sweepMetaCtx({ now = Date.now() } = {}) {
    let dropped = 0;
    for (const c of _db.collections) {
      const ctx = c.order && c.order.pelecard && c.order.pelecard.meta_ctx;
      if (!ctx) continue;
      // When we captured them. A row with no usable stamp is treated as already
      // expired: the failure mode of a missing timestamp must be deleting the
      // data, never keeping it indefinitely.
      const seen = Number(ctx.seen_at);
      const age = Number.isFinite(seen) && seen > 0 ? now - seen : Infinity;
      if (age < (c.order.paid ? META_REPORT_MAX_AGE_MS : META_CTX_UNPAID_TTL_MS)) continue;
      dropMetaCtx(c);
      dropped += 1;
    }
    if (dropped) saveDb();
    return dropped;
  },

  // How the attempt ended. ONE write, and it does two jobs: it records the
  // outcome, and on any final outcome it drops the buyer's device details, which
  // exist only to make this one report and have no business outliving it.
  finishMetaReport(id, { ok = false, permanent = false, error = '' } = {}) {
    const c = this.getCollection(id);
    if (!c || !c.order) return false;
    const at = (c.order.meta_report && c.order.meta_report.at) || nowIso();
    if (ok) c.order.meta_report = { at, ok: true };
    else if (permanent) c.order.meta_report = { at, permanent: true, error: String(error || '') };
    // Transient: no `at`, so it is claimable again — by the confirmation page's
    // fallback, or by the sweep at the next boot. The device details STAY, since
    // that retry has no other way to get them — but only until sweepMetaCtx ages
    // them out with the retry window itself.
    //
    // `tries` and `next_at` are the brake. The first retry is free, so the
    // confirmation page can still rescue a send that died in the callback; after
    // that the wait grows, which is what stops a wrong token from re-sending
    // every sale in the window on every boot and every page load.
    else {
      const tries = Number((c.order.meta_report && c.order.meta_report.tries) || 0) + 1;
      const wait = metaRetryDelay(tries);
      c.order.meta_report = {
        error: String(error || ''),
        tries,
        ...(wait ? { next_at: new Date(Date.now() + wait).toISOString() } : {}),
      };
    }
    if (ok || permanent) dropMetaCtx(c);
    saveDb();
    return true;
  },

  // WHAT THE META REPORTS ARE ACTUALLY DOING, in one pass. A retry that backs
  // off is a retry that can be quietly failing for hours, so the admin status
  // card needs to be able to say so — otherwise the one scenario this whole
  // mechanism was built for (a token that is wrong) runs invisibly.
  metaReportCounts({ now = Date.now() } = {}) {
    // `waiting` is a SUBSET of `failing`, not a category beside it: the ones
    // whose backoff has not expired yet. Reading them as separate totals turns
    // twelve broken reports into twenty-four.
    const n = { reported: 0, failing: 0, permanent: 0, in_flight: 0, waiting: 0, oldest_error: '' };
    let oldest = Infinity;
    for (const c of _db.collections) {
      const r = c.order && c.order.paid && c.order.meta_report;
      if (!r) continue;
      if (r.ok) n.reported += 1;
      else if (r.permanent) n.permanent += 1;
      else if (r.at && !claimable(r, now)) n.in_flight += 1;
      else {
        n.failing += 1;
        if (!claimable(r, now)) n.waiting += 1;
        // The message from the oldest failing report THAT HAS ONE: how long it
        // has been broken, and why. A report can legitimately carry an empty
        // error (a bare `{ error: '' }` written by an older path), and letting
        // one of those win would blank out the only diagnostic on the card.
        const paidAt = Date.parse(c.order.paid_at || c.created_at || '');
        if (r.error && Number.isFinite(paidAt) && paidAt < oldest) {
          oldest = paidAt;
          n.oldest_error = String(r.error);
        }
      }
    }
    return n;
  },

  // Paid orders whose report was claimed and never finished — a send that died
  // in flight. Newest first, capped, and only ones recent enough to still be
  // worth reporting: an event Meta would reject as too old helps nobody.
  staleMetaReports({ limit = 50, maxAgeMs = META_REPORT_MAX_AGE_MS, now = Date.now() } = {}) {
    return _db.collections
      .filter((c) => {
        if (!c.order || !c.order.paid) return false;
        const r = c.order.meta_report;
        // Never claimed at all is NOT stale: it is an order from before the API
        // was armed, and sweeping those would report the whole back catalogue.
        if (!r) return false;
        // Exactly what claimMetaReport will accept — including the backoff. Two
        // separate readings of "may be claimed" is how a sweep ends up handing
        // ids to a claim that refuses every one of them.
        if (!claimable(r, now)) return false;
        const paidAt = Date.parse(c.order.paid_at || c.created_at || '');
        return Number.isFinite(paidAt) && now - paidAt <= maxAgeMs;
      })
      .sort((a, b) => String(b.order.paid_at || '').localeCompare(String(a.order.paid_at || '')))
      .slice(0, limit)
      .map((c) => c.id);
  },

  // Record the PDF-production state for a collection. Shape:
  // { state:'generated', pdf_file, board_file, generated_at, theme?, pages? } —
  // board_file is the order's SECOND artifact (the game board, generated as its
  // own file beside the deck) and is null when the run produced none. Stored on the
  // order when one exists (order.production, per the order model) and always
  // mirrored to the collection (c.production) so an order that was generated
  // before a version was chosen still surfaces its production state. Returns the
  // stored production object, or false when the collection is unknown.
  // What the PRINT SHOP's copy currently is: 'rgb' (marks + TrimBox, the file
  // that exists the moment the deck does), 'converting' (the background colour
  // pass is running), 'cmyk' (it finished), 'failed' (the marks pass could not
  // run — the order is still produced and the customer's deck is still correct).
  //
  // A MERGE, not a write, and that is the whole point of it existing: the colour
  // pass finishes minutes after the produce request answered, and setProduction
  // REPLACES the record — using it there would erase pdf_file, pages and the
  // capability token the customer's download link is built from.
  setPressState(id, press) {
    const c = this.getCollection(id);
    if (!c) return null;
    const prev = (c.order && c.order.production) || c.production || null;
    if (!prev) return null;
    const rec = { ...prev, press };
    c.production = rec;
    if (c.order) c.order.production = rec;
    saveDb();
    return rec;
  },

  setProduction(id, production) {
    const c = this.getCollection(id);
    if (!c) return false;
    const rec = { ...production };
    // A successfully generated PDF gets a per-collection capability token so the
    // customer can be emailed a download link that never carries the admin key.
    // Reuse an existing token across regenerations so any already-sent link keeps
    // working; only mint one the first time this collection produces a PDF.
    if (rec.state === 'generated' && !rec.pdf_token) {
      const prev = (c.order && c.order.production) || c.production || null;
      rec.pdf_token = (prev && prev.pdf_token) || crypto.randomBytes(24).toString('hex');
    }
    c.production = rec;
    if (c.order) c.order.production = rec;
    saveDb();
    return rec;
  },

  // Undo a production run: forget that this collection ever produced a PDF.
  //
  // The admin dashboard decides where an order STANDS from this record — an
  // order with a generated PDF sits in "הופקו — לשליחה לדפוס" — so clearing it
  // is what drops the order back into "נסגרו — להפקה", the production queue, to
  // be produced again. Reopening the word list does NOT do that: the stage looks
  // at whether a file was built, not at whether the list is open.
  //
  // Clears BOTH mirrors (the order's and the collection's), because every reader
  // falls back from one to the other — leaving either behind would keep the order
  // looking produced to half the code.
  //
  // The capability token goes with it. It is minted per production record, and
  // no customer email carries a download link any more (see the generate route),
  // so a re-produce simply mints a fresh one. Anything that WAS handed out
  // pointed at a file this call deletes, and must stop working.
  //
  // Returns the record it removed, null when there was nothing to undo, and
  // false when the collection is unknown — three answers, because the caller
  // reports them differently.
  // WHETHER THE OWNER HAS RELEASED THIS DECK TO THE PRINT PILE.
  //
  // A production record used to mean both "a PDF exists" and "this order is
  // ready to send to Galor", because only the owner's own צור PDF ever wrote
  // one. Since #542 the BUYER's סיום produces too, so the second meaning
  // arrived free with the first and orders walked into the print pile on their
  // own, the moment a customer finished collecting.
  //
  // The two are separated here. `generated_at` still says a file was built;
  // `released_at` says a human decided it should go. Kept ON the production
  // record rather than on the order so that clearProduction — "בטל הפקה",
  // which deletes the record and the files — takes the release with it, and a
  // re-produced deck starts unreleased again, which is the safe direction.
  setProductionReleased(id, on) {
    const c = this.getCollection(id);
    if (!c) return false;
    const prev = (c.order && c.order.production) || c.production || null;
    if (!prev || prev.state !== 'generated') return null;
    const rec = { ...prev };
    if (on) rec.released_at = rec.released_at || new Date().toISOString();
    else delete rec.released_at;
    c.production = rec;
    if (c.order) c.order.production = rec;
    saveDb();
    return rec;
  },

  clearProduction(id) {
    const c = this.getCollection(id);
    if (!c) return false;
    const prev = (c.order && c.order.production) || c.production || null;
    if (!prev) return null;
    delete c.production;
    if (c.order) delete c.order.production;
    saveDb();
    return prev;
  },

  // --- Discount coupons ---------------------------------------------------
  // A coupon is a percentage-off code the admin creates and the checkout
  // applies. Shape: { id, code, discount_pct, valid_until, max_uses, active,
  // created_at, uses }. `valid_until` is a 'YYYY-MM-DD' string (inclusive) or
  // null = never expires. `uses` counts orders that used the coupon and became
  // paid, and `max_uses` is how many such orders it is good for (null = no
  // limit) — a code handed to one blogger's audience can be capped at 20 sales
  // rather than run until someone remembers to switch it off. A coupon that has
  // reached its cap stops validating; `active` stays the owner's own switch, so
  // raising the cap brings the same code back rather than needing a new one.
  //
  // A coupon becomes a PARTNER coupon — a blogger's code, which earns her money —
  // by gaining `commission_type` ('fixed' | 'percent'), `commission_value`, a
  // `partner_name` and a `report_token` (her private read-only report). Coupons
  // without commission_type are ordinary discount codes and behave exactly as
  // before; nothing here changes for them.
  //
  // 'fixed' is a flat sum PER COPY. A buyer who orders three games has sold
  // three games, and the blogger is paid for three. It is deliberately unrelated
  // to the discount — the owner agrees a number with the blogger ("30 ₪ a game")
  // and the size of the discount her audience gets is a separate lever.
  //
  // `payouts` is what has actually been handed over: [{ id, amount, date, note,
  // created_at }]. Outstanding is earned minus paid, and BOTH sides are derived
  // from the orders — there is no running total to drift out of step with them.

  // Agent A: the discount coupons, in server/stores/commerce.js.
  ...commerceStore.couponsBlock({
    _db,
    saveDb,
    crypto,
    normCode,
    couponSpent,
    normalizeCommission,
    normMaxUses,
    round2,
    uid,
    nowIso,
    todayStrIsrael,
  }),
  // Agent A: the friend coupons, in server/stores/commerce.js.
  ...commerceStore.friendCouponsBlock({
    _db,
    saveDb,
    uid,
    nowIso,
    normCode,
    rules: friendCouponRules,
  }),
  // Agent A: partner voucher pools, in server/stores/vouchers.js.
  ...vouchersStore.vouchersBlock({ _db, saveDb, uid, nowIso, rules: voucherRules }),
  // Agent D: reminder + order-notified state, in server/stores/platform.js.
  ...platformStore({ _db, saveDb, nowIso, reminders, effectiveStatus, REMINDER_AFTER_MS }),

  // Agent A: the physical stock, in server/stores/commerce.js.
  ...commerceStore.stockBlock({
    _db,
    saveDb,
    stockInt,
    sanitizeQuantity,
    nowIso,
    SUPPLY_DEFAULTS,
    INITIAL_BOARD_STOCK,
  }),

  // Agent A: the owner's entries on the revenue page, in server/stores/commerce.js.
  ...commerceStore.revenueBlock({ _db, saveDb, nowIso }),

  // Agent A: BUYME gift vouchers (Multipass), in server/stores/gift-vouchers.js.
  ...giftVouchersStore.giftVouchersBlock({ _db, saveDb, uid, nowIso }),

  // Agent A: the owner's "add delivery" payment link for an order already
  // closed for production, in server/stores/delivery-link.js.
  ...deliveryLinkStore.deliveryLinkBlock({
    _db,
    saveDb,
    nowIso,
    crypto,
    effectiveStatus,
    sanitizeAddress,
    deliveryFee,
    boxesFor,
  }),
};

module.exports = db;
module.exports.ORDER_PRICES = ORDER_PRICES;
// The effective pricing projection (store + per-version enabled/price), read by
// the public GET /api/pricing so the DISPLAY always matches the CHARGE path.
module.exports.effectivePricing = effectivePricing;
// The short order number to print for a collection (falls back to its id).
module.exports.orderRef = orderRef;
// The one-time shipping fee + the copy-count sanitiser + the authoritative
// total, exposed for the routes (which must never trust a client's number) and
// for unit tests.
module.exports.deliveryFee = deliveryFee;
module.exports.deliveryExceptions = deliveryExceptions;
module.exports.sanitizeQuantity = sanitizeQuantity;
module.exports.orderTotal = orderTotal;
module.exports.voucherCreditFor = voucherCreditFor;
// The box choice: how many boxes an order ships in and what that does to its fee.
module.exports.boxesFor = boxesFor;
module.exports.orderBoxes = orderBoxes;
module.exports.hfdShipments = hfdShipments;
module.exports.deliveryFeeFor = deliveryFeeFor;
module.exports.MAX_COPIES = MAX_COPIES;
module.exports.DECK_WORDS = DECK_WORDS;
module.exports.DECK_CARDS = DECK_CARDS;
module.exports.PLAYERS_MIN = PLAYERS_MIN;
module.exports.PLAYERS_MAX = PLAYERS_MAX;
module.exports.sanitizePlayers = sanitizePlayers;
module.exports.playersFor = playersFor;
module.exports.pawnCardsFor = pawnCardsFor;
module.exports.deckWordsFor = deckWordsFor;
module.exports.CARD_ORDERS = CARD_ORDERS;
// Pure free-quota projection (collection + word count -> {limit, applies, paid,
// remaining, locked}), exposed for the API's public view and for unit tests.
module.exports.freeLimitState = freeLimitState;
