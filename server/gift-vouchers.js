// BUYME GIFT VOUCHERS (Multipass) at checkout: the pure rules. No store, no
// Express; the client (server/multipass.js) and a persist callback are passed in,
// so every rule here is tested without a network or a data file.
//
// Named "gift vouchers" throughout, never plain "voucher": that word already
// means a PARTNER voucher in this codebase (server/vouchers.js, a reseller's
// single-use coupon code), and the two must never be confused on an order.
//
// The owner's decisions (the BUYME integration spec, 1.12.2026):
//   • money leaves a voucher only AFTER the order is paid, so a buyer who walks
//     away never loses balance;
//   • pricing order: price × copies, coupon, shipping, then gift vouchers;
//   • any number of vouchers per order;
//   • guessing is stopped by a BLOCK (10 failures a minute → 15 minutes) AND,
//     since 27.12.2026, a captcha on every check: Cloudflare Turnstile, which
//     BUYME required before their review (server/turnstile.js). This reverses the
//     spec's "no reCAPTCHA";
//   • Multipass's own words reach the buyer and the owner (BUYME's requirement),
//     cleaned by textFor() below; our settings copy is only the fallback.

// --- the guessing block -----------------------------------------------------

// Ten FAILED attempts inside a minute, by the same session or the same client
// address, block voucher entry for fifteen minutes. Only failures count, so a
// buyer checking and adding her own vouchers is never touched. In memory, like
// every limiter here: a deploy resets it.
function makeAttemptBlock({
  limit = 10,
  windowMs = 60 * 1000,
  blockMs = 15 * 60 * 1000,
  maxKeys = 10000,
  now = Date.now,
} = {}) {
  const fails = new Map();
  const blockedUntil = new Map();
  const pending = new Map();
  const trim = (map) => {
    if (map.size > maxKeys) map.delete(map.keys().next().value);
  };
  return {
    blocked(keys) {
      const t = now();
      return [].concat(keys).some((k) => (blockedUntil.get(k) || 0) > t);
    },
    // RESERVE an attempt before the awaited Multipass call, so a burst of
    // parallel requests cannot all pass blocked() before any of them has failed:
    // a key whose failures plus attempts in flight reach the limit is refused.
    // end(keys, failed) releases the slot and counts a failure when there was one.
    begin(keys) {
      const t = now();
      const ks = [].concat(keys);
      for (const k of ks) {
        if ((blockedUntil.get(k) || 0) > t) return false;
        const recent = (fails.get(k) || []).filter((x) => t - x < windowMs).length;
        if (recent + (pending.get(k) || 0) >= limit) return false;
      }
      for (const k of ks) pending.set(k, (pending.get(k) || 0) + 1);
      return true;
    },
    end(keys, failed) {
      for (const k of [].concat(keys)) {
        const n = (pending.get(k) || 0) - 1;
        if (n > 0) pending.set(k, n);
        else pending.delete(k);
      }
      if (failed) this.fail(keys);
    },
    fail(keys) {
      const t = now();
      for (const k of [].concat(keys)) {
        const hits = (fails.get(k) || []).filter((x) => t - x < windowMs);
        hits.push(t);
        fails.delete(k);
        fails.set(k, hits);
        trim(fails);
        if (hits.length >= limit) {
          blockedUntil.set(k, t + blockMs);
          fails.delete(k);
          trim(blockedUntil);
        }
      }
    },
  };
}

// --- money ------------------------------------------------------------------

const toAgorot = (nis) => Math.round(Number(nis) * 100);
const fromAgorot = (a) => a / 100;

// How the vouchers on an order meet what is left to pay. `due` is the charge
// after coupon and shipping; `holds` are the vouchers in the order the buyer added
// them, each with the amount she chose. Each takes at most what is still due, so
// the sum never passes it. Worked in agorot, so 0.1 + 0.2 never matters.
function allocate(due, holds) {
  let left = Math.max(0, toAgorot(due));
  const lines = [];
  for (const h of holds || []) {
    const want = Math.max(0, toAgorot(h.amount));
    const take = Math.min(want, left);
    left -= take;
    lines.push({ id: h.id, amount: fromAgorot(take) });
  }
  const covered = lines.reduce((s, l) => s + toAgorot(l.amount), 0);
  return { lines, covered: fromAgorot(covered), remainder: fromAgorot(left) };
}

// What a voucher may redeem by default: the lower of its balance and what is
// still due. The buyer may only lower it.
function defaultAmount(balance, due) {
  return fromAgorot(Math.max(0, Math.min(toAgorot(balance), toAgorot(due))));
}

// The amount the buyer asked for, as a whole number of agorot above zero and not
// above `max`, or null.
function cleanAmount(v, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const a = Math.round(n * 100);
  if (Math.abs(a - n * 100) > 1e-6) return null;
  if (max != null && a > toAgorot(max)) return null;
  return fromAgorot(a);
}

// --- Multipass's own words ----------------------------------------------------

// What Multipass said, fit to show a person: its ErrorMessage, or its
// ResultMessage when that is where the explanation is. Tags go (the test service
// answers an inactive card with "כרטיס לא מאוקטב <br>"), so do control
// characters; whitespace is collapsed and the text capped at 200 characters. Any
// run of eight or more digits is masked, so a voucher number can never be echoed
// back, whatever Multipass puts in its text. '' when there is nothing to show:
// the caller falls back to its own settings message.
const TEXT_MAX = 200;
function textFor(raw) {
  const pick = raw && typeof raw === 'object' ? raw.error || raw.resultMessage || '' : raw;
  let t = String(pick == null ? '' : pick)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;[^]*?&gt;/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\d{8,}/g, '••••')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > TEXT_MAX) t = t.slice(0, TEXT_MAX - 1).trimEnd() + '…';
  return t;
}

// The buyer's message when the vouchers did not cover what they were meant to:
// for the first line that came up short, Multipass's own text for a refusal, or
// for a partial approval how much it approved of how much (with Multipass's
// words in brackets, when it sent any); then `short`, which says what happens
// next. `partial` is the settings template ({approved},
// {requested}); `interpolate` is settings.interpolate.
function shortMessage(records, { short, partial, interpolate }) {
  const r = (records || []).find(
    (x) => x.status !== 'not_attempted' && toAgorot(x.approved) < toAgorot(x.requested)
  );
  let first = '';
  if (r && toAgorot(r.approved) > 0) {
    // Partial: how much of how much, then whatever Multipass said about it.
    const note = textFor(r.note);
    first =
      interpolate(partial || '', { approved: r.approved, requested: r.requested }) +
      (note ? ' (' + note + ')' : '');
  } else if (r) {
    first = textFor(r.error);
  }
  return [first, short].filter(Boolean).join(' — ');
}

// Is this Multipass CompanyId one we accept (settings gift_voucher.allowed_companies)?
// Fails closed: a missing or non-numeric id, or a list that is not a non-empty
// array, is never allowed.
function companyAllowed(companyId, allowed) {
  if (!Array.isArray(allowed) || !allowed.length) return false;
  if (companyId == null || companyId === '') return false;
  const n = Number(companyId);
  return Number.isSafeInteger(n) && allowed.some((a) => Number(a) === n);
}

// --- redeeming ---------------------------------------------------------------

// PosTranId: ours, at most 50 characters, unique per ATTEMPT. One voucher line
// can be tried twice (a timeout that recovery could not explain), and Multipass
// has no idempotency of its own, so the same id must never go out twice.
function posTranId(orderRef, line, attempt) {
  return `${String(orderRef).slice(0, 30)}-${line}-${attempt}`;
}

// Where OUR transaction stands, from the voucher's recent history
// (client.getLastTransactions, newest first, amounts in shekels):
//   { state: 'found', tx }  — a row carries our PosTranId;
//   { state: 'absent' }     — the whole recent history is in the list and ours is
//                             not in it: it never reached Multipass;
//   { state: 'unsure' }     — the list came back full, so an older row (ours) may
//                             have been pushed out: not proof of absence.
function findOurs(history, posTranIdValue) {
  const list = (history && history.transactions) || [];
  const tx = list.find((t) => t.posTranId === posTranIdValue);
  if (tx) return { state: 'found', tx };
  if (history && list.length >= history.records) return { state: 'unsure' };
  return { state: 'absent' };
}

// Redeem one voucher for `amount` ₪ of a `total` ₪ purchase. Returns
//   { status: 'redeemed', approved, mltpTransactionId, companyId, posTranId }
//     (approved may be below amount: a partial approval), or
//   { status: 'refused', error }      — nothing was taken, or
//   { status: 'unknown', posTranId }  — we could not find out; the caller treats
//     it as NOT redeemed but must NOT retry blindly, and tells the owner.
//
// A timeout or transport error leaves the outcome unknown, so the voucher's recent
// history is read (GetLastTransactions) BEFORE anything is retried, looking for
// OUR PosTranId:
//   • there and active  → it went through: redeemed, at the amount it shows;
//   • there but cancelled, or the history full without it, or the lookup failed
//     → unknown, nothing resent;
//   • not there         → read once more after `recheckMs` (it may still be on its
//     way inside Multipass); still not there → never arrived, and one more attempt
//     goes out under a NEW PosTranId.
// NOT GetLastOperation: live, it did not see our own AddTransaction at all (code
// 176, "nothing found"), which would have resent every timed-out redemption.
// `persist(state)` is called before each send so a crash leaves a trace of the
// attempt in flight.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function redeemOne({
  client,
  code,
  amount,
  total,
  orderRef,
  line,
  persist = () => {},
  recheckMs = 3000,
  wait = sleep,
}) {
  const look = async (id) => {
    try {
      return findOurs(await client.getLastTransactions(code), id);
    } catch {
      return { state: 'failed' };
    }
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const id = posTranId(orderRef, line, attempt);
    persist({ pos_tran_id: id, attempt, state: 'sending' });
    let r;
    try {
      r = await client.addTransaction({ cardCode: code, posTranId: id, amount, total });
    } catch (e) {
      if (!(e && e.uncertain)) throw e;
      let found = await look(id);
      if (found.state === 'absent') {
        await wait(recheckMs);
        found = await look(id);
      }
      if (found.state === 'absent') continue; // never arrived, twice: a new id
      if (found.state !== 'found' || !found.tx.isActive)
        return { status: 'unknown', posTranId: id };
      return {
        status: 'redeemed',
        approved: Number(found.tx.approved) || 0,
        mltpTransactionId: found.tx.tranId || null,
        companyId: null,
        posTranId: id,
      };
    }
    if (!r.ok) return { status: 'refused', error: textFor(r), posTranId: id };
    return {
      status: 'redeemed',
      approved: Number(r.approved) || 0,
      mltpTransactionId: r.mltpTransactionId || null,
      companyId: r.companyId == null ? null : r.companyId,
      posTranId: id,
      // Multipass's word on an approval, kept for a partial one.
      note: textFor(r.resultMessage),
    };
  }
  return { status: 'unknown', posTranId: posTranId(orderRef, line, 2) };
}

// Redeem every allocated line, in order. Stops taking from later vouchers once
// one comes up short, because the money it did not cover must be found before
// more is spent. Returns the records to keep on the order (no full code: only the
// last four digits) and how much is still missing.
async function redeemAll({
  client,
  lines,
  total,
  orderRef,
  persist = () => {},
  // Called with (i, record) the moment each line is decided, so the record is
  // in the store before the next line is sent: a restart can never lose a
  // redemption that went through and invite a second one.
  onRecord = () => {},
  // A line whose stored company is not accepted is refused here, before anything
  // is sent: `foreign(line)` returns the text to record for it, or '' to go on.
  // A hold added before the allowlist existed is caught this way.
  foreign = () => '',
  now = () => new Date(),
  recheckMs,
  wait,
}) {
  const records = [];
  let missing = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const rec = {
      last4: String(l.code).slice(-4),
      requested: Number(l.amount),
      approved: 0,
      mltp_tx_id: null,
      pos_tran_id: null,
      company_id: l.company_id == null ? null : l.company_id,
      status: 'pending',
      redeemed_at: null,
      cancelled_at: null,
      refunds: [],
    };
    if (missing > 0) {
      rec.status = 'not_attempted';
      missing += toAgorot(l.amount);
      records.push(rec);
      onRecord(i, rec);
      continue;
    }
    const refusal = foreign(l);
    if (refusal) {
      rec.status = 'refused';
      rec.error = refusal;
      missing += toAgorot(l.amount);
      records.push(rec);
      onRecord(i, rec);
      continue;
    }
    const r = await redeemOne({
      client,
      code: l.code,
      amount: l.amount,
      total,
      orderRef,
      line: i + 1,
      persist: (s) => persist(i, s),
      ...(recheckMs != null ? { recheckMs } : {}),
      ...(wait ? { wait } : {}),
    });
    rec.pos_tran_id = r.posTranId || null;
    if (r.status === 'redeemed' && r.approved > 0) {
      rec.approved = r.approved;
      rec.mltp_tx_id = r.mltpTransactionId;
      if (r.companyId != null) rec.company_id = r.companyId;
      rec.status = 'redeemed';
      rec.redeemed_at = now().toISOString();
      if (r.note && toAgorot(r.approved) < toAgorot(l.amount)) rec.note = r.note;
    } else {
      rec.status = r.status === 'unknown' ? 'unknown' : 'refused';
      if (r.error) rec.error = textFor(r.error);
    }
    missing += Math.max(0, toAgorot(l.amount) - toAgorot(rec.approved));
    records.push(rec);
    onRecord(i, rec);
  }
  return { records, missing: fromAgorot(missing) };
}

// Sum of what the vouchers on an order actually took, less what went back.
function redeemedTotal(records) {
  let a = 0;
  for (const r of records || []) {
    if (r.status === 'cancelled') continue;
    a += toAgorot(r.approved || 0);
    for (const f of r.refunds || []) a -= toAgorot(f.amount || 0);
  }
  return fromAgorot(Math.max(0, a));
}

// --- admin: cancel, credit, report -------------------------------------------

// What a redeemed voucher can still be given back: what it took, less every
// credit since. Zero once cancelled.
function remainingOf(rec) {
  if (!rec || rec.status === 'cancelled') return 0;
  let a = toAgorot(rec.approved || 0);
  for (const f of rec.refunds || []) a -= toAgorot(f.amount || 0);
  return fromAgorot(Math.max(0, a));
}

const refundSum = (rec) => (rec.refunds || []).reduce((s, f) => s + toAgorot(f.amount || 0), 0);

// A credit that came back, written onto the record at the moment it is known.
// The remaining amount is judged HERE, from the record as it now stands, not from
// what the request read before its await. A credit past what was taken is kept
// (the money moved) and flagged, never hidden.
function applyRefund(rec, refund) {
  rec.refunds = [...(rec.refunds || []), refund];
  const back = refundSum(rec);
  const took = toAgorot(rec.approved || 0);
  if (back > took) rec.over_refunded = true;
  if (back >= took) {
    rec.status = 'cancelled';
    rec.cancelled_at = rec.cancelled_at || refund.at;
    rec.cancel_method = rec.cancel_method || 'credit';
  } else {
    rec.status = 'partially_refunded';
  }
}

// A DeleteTransaction that went through: the whole redemption is undone.
function applyDelete(rec, at) {
  rec.status = 'cancelled';
  rec.cancelled_at = at;
  rec.cancel_method = 'delete';
}

// What actually went back to the voucher: all of it for a delete, otherwise the
// sum of the credits as recorded (which can pass what was taken; see applyRefund).
function refundedOf(rec) {
  if (rec.cancel_method === 'delete') return Number(rec.approved || 0);
  return fromAgorot(refundSum(rec));
}

// The owner retypes the full voucher number for a credit (the order keeps only the
// last four). It must be the same voucher.
function codeMatches(code, rec) {
  return !!code && !!rec && String(code).slice(-4) === String(rec.last4);
}

const STATUS_LABELS = {
  redeemed: 'מומש',
  partially_refunded: 'זוכה חלקית',
  cancelled: 'בוטל',
  refused: 'נדחה',
  unknown: 'לא ידוע',
  not_attempted: 'לא נוסה',
};

// One row per redemption that took money, in the month it was redeemed (Israel
// time). `orderRef` names the order; `israelMonth` turns an ISO time into YYYY-MM.
function reportRows(collections, month, { orderRef, israelMonth }) {
  const rows = [];
  for (const c of collections || []) {
    for (const r of (c.order && c.order.gift_vouchers) || []) {
      if (!r.redeemed_at || !(Number(r.approved) > 0)) continue;
      if (israelMonth(r.redeemed_at) !== month) continue;
      rows.push({
        redeemed_at: r.redeemed_at,
        order_no: orderRef(c),
        collection_id: c.id,
        pos_tran_id: r.pos_tran_id || '',
        mltp_tx_id: r.mltp_tx_id || '',
        last4: r.last4,
        amount: Number(r.approved),
        refunded: refundedOf(r),
        over_refunded: !!r.over_refunded,
        company_id: r.company_id == null ? '' : r.company_id,
        status: r.status,
      });
    }
  }
  rows.sort((a, b) => (a.redeemed_at < b.redeemed_at ? -1 : 1));
  // Totals per CompanyId: Multipass's settlement is separated by company.
  const byCompany = {};
  for (const r of rows) {
    const k = String(r.company_id);
    const t = (byCompany[k] = byCompany[k] || {
      company_id: r.company_id,
      count: 0,
      amount: 0,
      refunded: 0,
    });
    t.count += 1;
    t.amount = fromAgorot(toAgorot(t.amount) + toAgorot(r.amount));
    t.refunded = fromAgorot(toAgorot(t.refunded) + toAgorot(r.refunded));
  }
  return { month, rows, companies: Object.values(byCompany) };
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  // A leading = + - @ (or a tab or carriage return before one) would run as a
  // formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}

// "YYYY-MM-DD HH:mm", Israel time: the same clock the month filter uses, so a row
// late on the last night of a month carries the date it is filed under.
function israelDateTime(iso) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jerusalem',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function reportCsv(report) {
  const head = [
    'תאריך מימוש',
    'מספר הזמנה',
    'PosTranId',
    'MltpTransactionId',
    '4 ספרות',
    'סכום',
    'זוכה',
    'CompanyId',
    'סטטוס',
  ];
  const lines = [head.map(csvCell).join(',')];
  for (const r of report.rows) {
    lines.push(
      [
        israelDateTime(r.redeemed_at),
        r.order_no,
        r.pos_tran_id,
        r.mltp_tx_id,
        "'" + r.last4,
        r.amount,
        r.refunded,
        r.company_id,
        (STATUS_LABELS[r.status] || r.status) + (r.over_refunded ? ' (זוכה יותר מהמימוש)' : ''),
      ]
        .map(csvCell)
        .join(',')
    );
  }
  // BOM, so Excel reads the Hebrew as UTF-8.
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}

module.exports = {
  makeAttemptBlock,
  allocate,
  defaultAmount,
  cleanAmount,
  posTranId,
  textFor,
  shortMessage,
  findOurs,
  redeemOne,
  redeemAll,
  redeemedTotal,
  companyAllowed,
  remainingOf,
  applyRefund,
  applyDelete,
  refundedOf,
  israelDateTime,
  codeMatches,
  reportRows,
  reportCsv,
  STATUS_LABELS,
};
