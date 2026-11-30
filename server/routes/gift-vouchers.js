// Agent A (Commerce): BUYME gift vouchers (Multipass) — the buyer's routes on
// the checkout. Rules: server/gift-vouchers.js. Store: server/stores/gift-vouchers.js.
// Redemption itself happens only after payment, in the payment block of
// server/index.js (pay/init and settleVerifiedPayment), never here.
//
//   POST /api/collections/:id/gift/list    { owner_token }               → { enabled, copy, gift }
//   POST /api/collections/:id/gift/check   { owner_token, code }         → { balance }
//   POST /api/collections/:id/gift/add     { owner_token, code, amount } → { gift }
//   POST /api/collections/:id/gift/remove  { owner_token, id }           → { gift }
//
// THE GUESSING BLOCK (the owner's decision: a block only, no reCAPTCHA): ten
// failed checks or adds inside a minute, from the same collection or the same
// client address, block voucher entry for fifteen minutes. A failure is a code
// that is not a voucher code at all, or one Multipass refuses. Every route is
// also under a general per-client rate limit, like pay/init.
//
// The code is never logged, never echoed back, and never sent to the Meta pixel
// or analytics; the page receives the last four digits only.

const COPY_KEYS = [
  'error_invalid',
  'error_refused',
  'error_unavailable',
  'error_amount',
  'error_duplicate',
  'blocked',
  'balance_note',
  'balance_changed',
  'short',
];

function registerGiftVouchers(
  app,
  { db, settings, multipass, rules, clientKey, makeRateLimiter, positiveNumber }
) {
  const block = rules.makeAttemptBlock({
    limit: positiveNumber(process.env.GIFT_VOUCHER_FAIL_LIMIT, 10),
  });
  const rate = makeRateLimiter({
    limit: positiveNumber(process.env.GIFT_VOUCHER_RATE_LIMIT_IP, 60),
    windowMs: 10 * 60 * 1000,
    maxKeys: 10000,
  });

  // On only when the owner switched it on AND every MULTIPASS_* variable is set.
  // A missing variable hides the field: there is no fallback to the test service.
  const enabled = () =>
    settings.get('gift_voucher', 'enabled') === true && multipass.isConfigured();
  const copy = () => Object.fromEntries(COPY_KEYS.map((k) => [k, settings.get('gift_voucher', k)]));

  // Common gate: feature on, rate, owner, block. Returns the collection, or null
  // after answering.
  function gate(req, res, { checkBlock = true } = {}) {
    if (!enabled()) {
      res.status(404).json({ error: 'gift vouchers are off' });
      return null;
    }
    const ip = clientKey(req);
    if (!rate.ok(ip)) {
      res.status(429).json({ error: 'too many attempts' });
      return null;
    }
    const b = req.body || {};
    const c = db.getCollection(req.params.id);
    if (!c || c.owner_token !== b.owner_token) {
      res.status(403).json({ error: 'forbidden' });
      return null;
    }
    if (c.order && c.order.paid) {
      res.status(409).json({ error: 'already paid' });
      return null;
    }
    const keys = ['ip:' + ip, 'col:' + c.id];
    if (checkBlock && block.blocked(keys)) {
      res.status(429).json({ error: 'blocked', message: settings.get('gift_voucher', 'blocked') });
      return null;
    }
    return { c, keys };
  }

  // Ask Multipass for the balance. Answers the refusal itself and returns null,
  // or returns the budget reply.
  async function budget(res, code, keys) {
    // The attempt is RESERVED before the await: checked-then-counted would let a
    // burst of parallel guesses all pass the check before any of them failed.
    if (!block.begin(keys)) {
      res.status(429).json({ error: 'blocked', message: settings.get('gift_voucher', 'blocked') });
      return null;
    }
    let r;
    let failed = false;
    try {
      r = await multipass.getBudget(code);
    } catch (e) {
      block.end(keys, false);
      // Multipass did not answer: not the buyer's fault, so not counted.
      console.error('[gift-voucher] balance check failed: ' + ((e && e.message) || e));
      res
        .status(502)
        .json({ error: 'unavailable', message: settings.get('gift_voucher', 'error_unavailable') });
      return null;
    }
    failed = !r.ok || !(Number(r.balance) > 0);
    block.end(keys, failed);
    if (!r.ok) {
      // Multipass's own text goes to the log (never with the code); the buyer
      // sees a general message.
      console.warn('[gift-voucher] refused: ' + String(r.error || '').slice(0, 120));
      res
        .status(400)
        .json({ error: 'refused', message: settings.get('gift_voucher', 'error_refused') });
      return null;
    }
    if (!(Number(r.balance) > 0)) {
      res
        .status(400)
        .json({ error: 'empty', message: settings.get('gift_voucher', 'error_refused') });
      return null;
    }
    return r;
  }

  function cleanCode(res, raw, keys) {
    const code = multipass.normalizeCode(raw);
    if (!code) {
      block.fail(keys);
      res
        .status(400)
        .json({ error: 'invalid', message: settings.get('gift_voucher', 'error_invalid') });
      return null;
    }
    return code;
  }

  app.post('/api/collections/:id/gift/list', (req, res) => {
    if (!enabled()) return res.json({ enabled: false });
    const b = req.body || {};
    const c = db.getCollection(req.params.id);
    if (!c || c.owner_token !== b.owner_token) return res.status(403).json({ error: 'forbidden' });
    res.json({ enabled: true, copy: copy(), gift: db.giftHolds(c.id) });
  });

  app.post('/api/collections/:id/gift/check', async (req, res) => {
    const g = gate(req, res);
    if (!g) return;
    const code = cleanCode(res, (req.body || {}).code, g.keys);
    if (!code) return;
    const r = await budget(res, code, g.keys);
    if (!r) return;
    res.json({ balance: r.balance });
  });

  // "Redeem" on the page: the voucher joins the order as a HOLD. No money moves
  // until the order is paid. The balance is read again here — the page's own
  // figure is never trusted — and the amount may not pass it.
  app.post('/api/collections/:id/gift/add', async (req, res) => {
    const g = gate(req, res);
    if (!g) return;
    const b = req.body || {};
    const code = cleanCode(res, b.code, g.keys);
    if (!code) return;
    const r = await budget(res, code, g.keys);
    if (!r) return;
    const amount = rules.cleanAmount(b.amount, r.balance);
    if (amount == null) {
      return res
        .status(400)
        .json({ error: 'amount', message: settings.get('gift_voucher', 'error_amount') });
    }
    const out = db.addGiftHold(g.c.id, {
      code,
      amount,
      balance: r.balance,
      companyId: r.companyId,
    });
    if (out.error) {
      return res
        .status(400)
        .json({ error: out.error, message: settings.get('gift_voucher', 'error_duplicate') });
    }
    res.json({ gift: db.giftHolds(g.c.id) });
  });

  // Removing never touches Multipass (nothing was taken), so it is not blocked.
  app.post('/api/collections/:id/gift/remove', (req, res) => {
    const g = gate(req, res, { checkBlock: false });
    if (!g) return;
    db.removeGiftHold(g.c.id, String((req.body || {}).id || ''));
    res.json({ gift: db.giftHolds(g.c.id) });
  });

  return { enabled };
}

// An interrupted redemption, for the owner: what was in flight when the server
// restarted (and what Multipass said about it at boot, when it gave a definite
// answer for our own PosTranId), and her ruling on it.
//   GET  /api/admin/collections/:id/gift/resolve
//   POST /api/admin/collections/:id/gift/resolve
//        { verdict: 'redeemed', approved, mltp_tx_id } | { verdict: 'not_redeemed' }
// The ruling is recorded on the order and the line's hold dropped either way, so
// the next pay/init can never redeem that attempt a second time.
function registerGiftResolve(app, { requireAdmin, db }) {
  app.get('/api/admin/collections/:id/gift/resolve', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const c = db.getCollection(req.params.id);
    const gs = c && c.order && c.order.gift_settle;
    if (!gs || gs.state !== 'interrupted')
      return res.status(404).json({ error: 'nothing interrupted' });
    res.json({ inflight: gs.inflight || null, cards: gs.cards || [] });
  });
  app.post('/api/admin/collections/:id/gift/resolve', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const b = req.body || {};
    const out = db.resolveGiftInterruption(req.params.id, {
      verdict: b.verdict,
      approved: b.approved,
      mltpTxId: b.mltp_tx_id,
    });
    if (out.error) return res.status(out.error === 'nothing interrupted' ? 409 : 400).json(out);
    res.json({ ok: true, gift_settle: db.getCollection(req.params.id).order.gift_settle });
  });
}

// --- the owner's side: cancel, credit, the monthly report ---------------------
//
//   POST /api/admin/collections/:id/gift/:n/cancel  { code? }          → { record }
//   POST /api/admin/collections/:id/gift/:n/credit  { code, amount }   → { record }
//   GET  /api/admin/gift-vouchers/report?month=YYYY-MM[&format=csv]
//
// Owner key only: the staff key cannot reach these (STAFF_ALLOWED in index.js).
//
// CANCEL gives the whole amount back with DeleteTransaction, which needs only
// Multipass's transaction id. If Multipass REFUSES it (a cancel is no longer
// possible, say after the day closed), the same result is a negative
// AddTransaction for what is left, and that needs the FULL voucher number, which
// the order no longer keeps (only its last four). So the refusal answers
// `needs_code`, and the owner types the number in; it is checked against the last
// four, used for that one call, and never stored. A partial CREDIT works the same
// way. A call whose outcome is unknown (a timeout) is never followed by a second
// one: the owner is told to check in Multipass first.
function registerGiftVoucherAdmin(
  app,
  { requireAdmin, db, multipass, rules, crypto, israelMonth }
) {
  function find(req, res) {
    const c = db.getCollection(req.params.id);
    const n = Number(req.params.n);
    const rec =
      c && c.order && Array.isArray(c.order.gift_vouchers) ? c.order.gift_vouchers[n] : null;
    if (!rec || !Number.isInteger(n)) {
      res.status(404).json({ error: 'no such voucher' });
      return null;
    }
    if (!['redeemed', 'partially_refunded'].includes(rec.status) || !(rules.remainingOf(rec) > 0)) {
      res.status(409).json({ error: 'nothing to give back', record: rec });
      return null;
    }
    return { c, n, rec };
  }

  const refId = (c, n, kind) =>
    db.orderRef(c) + '-' + kind + (n + 1) + '-' + crypto.randomBytes(3).toString('hex');

  // A negative AddTransaction of `amount` ₪ onto this voucher, recorded.
  async function credit(res, { c, n, rec }, code, amount, { cancelling = false } = {}) {
    const cardCode = multipass.normalizeCode(code);
    if (!cardCode || !rules.codeMatches(cardCode, rec)) {
      return res.status(400).json({ error: 'code_mismatch' });
    }
    const max = rules.remainingOf(rec);
    const amt = rules.cleanAmount(amount, max);
    if (amt == null) return res.status(400).json({ error: 'amount', max });
    const posTranId = refId(c, n, cancelling ? 'x' : 'r');
    let r;
    try {
      r = await multipass.refund({ cardCode, posTranId, amount: amt });
    } catch (e) {
      console.error(
        '[gift-voucher] ' + db.orderRef(c) + ': credit outcome unknown: ' + ((e && e.message) || e)
      );
      db.updateGiftRecord(c.id, n, (x) => {
        x.unknown_ops = [
          ...(x.unknown_ops || []),
          { kind: 'credit', pos_tran_id: posTranId, amount: amt, at: new Date().toISOString() },
        ];
      });
      return res.status(502).json({ error: 'unknown', pos_tran_id: posTranId });
    }
    if (!r.ok) {
      return res
        .status(400)
        .json({ error: 'refused', message: String(r.error || '').slice(0, 200) });
    }
    const back = Math.abs(Number(r.approved) || 0);
    db.updateGiftRecord(c.id, n, (x) => {
      x.refunds = [
        ...(x.refunds || []),
        {
          amount: back,
          mltp_tx_id: r.mltpTransactionId,
          pos_tran_id: posTranId,
          at: new Date().toISOString(),
        },
      ];
      if (rules.remainingOf(x) <= 0) {
        x.status = 'cancelled';
        x.cancelled_at = new Date().toISOString();
        x.cancel_method = 'credit';
      } else {
        x.status = 'partially_refunded';
      }
    });
    res.json({ record: db.getCollection(c.id).order.gift_vouchers[n], approved: back });
  }

  app.post('/api/admin/collections/:id/gift/:n/cancel', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const f = find(req, res);
    if (!f) return;
    const b = req.body || {};
    // With the number typed in: the full credit for what is left.
    if (b.code) return credit(res, f, b.code, rules.remainingOf(f.rec), { cancelling: true });
    // A credit already went back on this one, so deleting the original would
    // return that part twice: only a credit for the rest is right.
    if ((f.rec.refunds || []).length) {
      return res.status(409).json({ error: 'needs_code', remaining: rules.remainingOf(f.rec) });
    }
    let r;
    try {
      r = await multipass.deleteTransaction(f.rec.mltp_tx_id);
    } catch (e) {
      console.error(
        '[gift-voucher] ' +
          db.orderRef(f.c) +
          ': cancel outcome unknown: ' +
          ((e && e.message) || e)
      );
      db.updateGiftRecord(f.c.id, f.n, (x) => {
        x.unknown_ops = [
          ...(x.unknown_ops || []),
          { kind: 'cancel', at: new Date().toISOString() },
        ];
      });
      return res.status(502).json({ error: 'unknown' });
    }
    if (!r.ok) {
      return res.status(409).json({
        error: 'needs_code',
        remaining: rules.remainingOf(f.rec),
        message: String(r.error || '').slice(0, 200),
      });
    }
    db.updateGiftRecord(f.c.id, f.n, (x) => {
      x.status = 'cancelled';
      x.cancelled_at = new Date().toISOString();
      x.cancel_method = 'delete';
    });
    res.json({ record: db.getCollection(f.c.id).order.gift_vouchers[f.n] });
  });

  app.post('/api/admin/collections/:id/gift/:n/credit', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const f = find(req, res);
    if (!f) return;
    const b = req.body || {};
    return credit(res, f, b.code, b.amount);
  });

  app.get('/api/admin/gift-vouchers/report', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || ''))
      ? String(req.query.month)
      : israelMonth(new Date().toISOString());
    const report = rules.reportRows(db.listAllCollections(), month, {
      orderRef: db.orderRef,
      israelMonth,
    });
    if (req.query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="buyme-vouchers-${month}.csv"`);
      return res.send(rules.reportCsv(report));
    }
    res.json(report);
  });
}

module.exports = {
  registerGiftVouchers,
  registerGiftResolve,
  registerGiftVoucherAdmin,
  COPY_KEYS,
};
