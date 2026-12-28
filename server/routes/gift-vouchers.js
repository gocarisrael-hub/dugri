// Agent A (Commerce): BUYME gift vouchers (Multipass) — the buyer's routes on
// the checkout. Rules: server/gift-vouchers.js. Store: server/stores/gift-vouchers.js.
// Redemption itself happens only after payment, in the payment block of
// server/index.js (pay/init and settleVerifiedPayment), never here.
//
//   POST /api/collections/:id/gift/list    { owner_token }               → { enabled, copy, gift, turnstile_site_key }
//   POST /api/collections/:id/gift/check   { owner_token, code, turnstile_token }         → { balance }
//   POST /api/collections/:id/gift/add     { owner_token, code, amount, turnstile_token } → { gift }
//   POST /api/collections/:id/gift/remove  { owner_token, id }           → { gift }
//
// A CAPTCHA ON EVERY CHECK (BUYME's requirement, the owner's choice of Cloudflare
// Turnstile, 27.12.2026; this reverses the earlier "no reCAPTCHA"): check and add
// both ask Multipass for the balance, so each needs a fresh Turnstile token,
// verified with Cloudflare (server/turnstile.js) BEFORE the guessing block's
// reservation and before Multipass is called. Missing, refused, reused or
// unverifiable (Cloudflare did not answer) → 403 with the settings message
// error_captcha, and Multipass is never asked. Not counted as a guess. Without
// TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY the box is off, like a missing
// MULTIPASS_* variable. pay/init re-reads the balance of vouchers already held,
// but those codes passed a captcha on add and the buyer sends no code there, so
// it is not a guessing path and asks for no token.
//
// THE GUESSING BLOCK, kept beside the captcha: ten failed checks or adds inside a
// minute, from the same collection or the same client address, block voucher
// entry for fifteen minutes. A failure is a code that is not a voucher code at
// all, or one Multipass refuses. Every route is also under a general per-client
// rate limit, like pay/init.
//
// BUYME ONLY (the owner's decision, 28.12.2026): a balance answer whose CompanyId
// is not in gift_voucher.allowed_companies (default [1006]), or that has none, is
// refused with error_company, counted as a failed attempt, and never becomes a
// hold. Multipass would refuse such a card at AddTransaction anyway ("כרטיס לא
// מוכר"), after the card part of the order had already been charged.
//
// MULTIPASS'S OWN WORDS (BUYME's requirement): a refusal shows the buyer the text
// Multipass sent, cleaned (rules.textFor: no tags, no long digit runs, 200
// characters at most), and our settings message only when it sent none.
//
// The code is never logged, never echoed back, and never sent to the Meta pixel
// or analytics; the page receives the last four digits only.

const COPY_KEYS = [
  'error_invalid',
  'error_refused',
  'error_unavailable',
  'error_amount',
  'error_duplicate',
  'error_company',
  'already_held',
  'title_check',
  'title_add',
  'blocked',
  'error_captcha',
  'balance_note',
  'balance_changed',
  'short',
];

function registerGiftVouchers(
  app,
  { db, settings, multipass, turnstile, rules, clientKey, makeRateLimiter, positiveNumber }
) {
  const captcha = turnstile.makeVerifier();
  const block = rules.makeAttemptBlock({
    limit: positiveNumber(process.env.GIFT_VOUCHER_FAIL_LIMIT, 10),
  });
  const rate = makeRateLimiter({
    limit: positiveNumber(process.env.GIFT_VOUCHER_RATE_LIMIT_IP, 60),
    windowMs: 10 * 60 * 1000,
    maxKeys: 10000,
  });

  // On only when the owner switched it on AND every MULTIPASS_* variable is set
  // AND both TURNSTILE_* keys are. A missing variable hides the field: there is no
  // fallback to the test service, and no voucher check without the captcha.
  const enabled = () =>
    settings.get('gift_voucher', 'enabled') === true &&
    multipass.isConfigured() &&
    turnstile.isConfigured();
  const copy = () => Object.fromEntries(COPY_KEYS.map((k) => [k, settings.get('gift_voucher', k)]));
  const allowedCompanies = () => settings.get('gift_voucher', 'allowed_companies');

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
    return { c, keys, ip };
  }

  // The captcha, before anything else that touches Multipass or the block.
  // Answers the refusal itself and returns false.
  async function human(req, res, g) {
    const v = await captcha.verify((req.body || {}).turnstile_token, { remoteip: g.ip });
    if (v.ok) return true;
    res
      .status(403)
      .json({ error: 'captcha', message: settings.get('gift_voucher', 'error_captcha') });
    return false;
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
    // A voucher of a company we do not accept counts as a failure, like a card
    // Multipass refuses: to the buyer it is a code that cannot be used here.
    const foreign = r.ok && !rules.companyAllowed(r.companyId, allowedCompanies());
    failed = !r.ok || foreign || !(Number(r.balance) > 0);
    block.end(keys, failed);
    if (foreign) {
      // A balance answer with no CompanyId is refused too (fail closed), and
      // said in the log, since Multipass always sent one so far.
      if (r.companyId == null)
        console.warn('[gift-voucher] balance answer without CompanyId: refused');
      else console.warn('[gift-voucher] refused: CompanyId ' + r.companyId + ' not accepted');
      res
        .status(400)
        .json({ error: 'company', message: settings.get('gift_voucher', 'error_company') });
      return null;
    }
    if (!r.ok) {
      // Multipass's own text, cleaned, to the log (with its ResultId, never the
      // code) and to the buyer; ours only when it sent none.
      const text = rules.textFor(r);
      console.warn('[gift-voucher] refused: ResultId ' + r.resultId + ' ' + text);
      res.status(400).json({
        error: 'refused',
        message: text || settings.get('gift_voucher', 'error_refused'),
      });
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

  // "Already on the order with X ₪": the owner's text with the amount, or the
  // older amount-less one if she saved that empty.
  function heldText(amount) {
    const shekels = String(Math.round(Number(amount) * 100) / 100);
    const tpl = settings.get('gift_voucher', 'already_held');
    return (
      (tpl && settings.interpolate(tpl, { amount: shekels })) ||
      settings.get('gift_voucher', 'error_duplicate')
    );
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
    res.json({
      enabled: true,
      copy: copy(),
      gift: db.giftHolds(c.id),
      turnstile_site_key: turnstile.siteKey(),
    });
  });

  app.post('/api/collections/:id/gift/check', async (req, res) => {
    const g = gate(req, res);
    if (!g) return;
    if (!(await human(req, res, g))) return;
    const code = cleanCode(res, (req.body || {}).code, g.keys);
    if (!code) return;
    const r = await budget(res, code, g.keys);
    if (!r) return;
    // Already on this order: the balance still (nothing is taken until the order
    // is paid), with how much of it is on, and no redeem step on the page.
    const held = db.heldGiftAmount(g.c.id, code);
    if (held != null) return res.json({ balance: r.balance, held, message: heldText(held) });
    res.json({ balance: r.balance });
  });

  // "Redeem" on the page: the voucher joins the order as a HOLD. No money moves
  // until the order is paid. The balance is read again here — the page's own
  // figure is never trusted — and the amount may not pass it.
  app.post('/api/collections/:id/gift/add', async (req, res) => {
    const g = gate(req, res);
    if (!g) return;
    if (!(await human(req, res, g))) return;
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
    if (out.error === 'duplicate') {
      return res
        .status(400)
        .json({ error: 'duplicate', held: out.held, message: heldText(out.held) });
    }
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
      by: req.adminRole || null,
    });
    if (out.error) return res.status(out.error === 'nothing interrupted' ? 409 : 400).json(out);
    console.log(
      '[gift-voucher] ' +
        db.orderRef(db.getCollection(req.params.id)) +
        ': interrupted redemption ruled ' +
        (b.verdict || '-') +
        ' by ' +
        (req.adminRole || 'owner')
    );
    res.json({ ok: true, gift_settle: db.getCollection(req.params.id).order.gift_settle });
  });
}

// --- the owner's side: cancel, credit, the monthly report ---------------------
//
//   POST /api/admin/collections/:id/gift/:n/cancel        { code? }        → { record }
//   POST /api/admin/collections/:id/gift/:n/credit        { code, amount } → { record }
//   POST /api/admin/collections/:id/gift/:n/op/lookup     { code }         → { suggestion }
//   POST /api/admin/collections/:id/gift/:n/op/resolve    { landed, mltp_tx_id? } → { record }
//   GET  /api/admin/gift-vouchers/report?month=YYYY-MM[&format=csv]
//
// Owner key, and BUYME's reviewer on an order the owner marked for review
// (server/review-access.js). The staff key cannot reach these (STAFF_DENIED in
// index.js). Every op records the role that ran it (op.by, op.resolved_by), and
// every log line names it, so the owner can see what the reviewer did.
//
// CANCEL gives the whole amount back with DeleteTransaction, which needs only
// Multipass's transaction id. If Multipass REFUSES it (a cancel is no longer
// possible, say after the day closed), the same result is a negative
// AddTransaction for what is left, and that needs the FULL voucher number, which
// the order no longer keeps (only its last four). So the refusal answers
// `needs_code`, and the owner types the number in; it is checked against the last
// four, used for that one call, and never stored. A partial CREDIT works the same.
//
// ONE OPERATION AT A TIME, AND NONE AFTER AN UNKNOWN. Every cancel or credit opens
// an op on the record (rec.ops) in the same synchronous step that checks there is
// none open, before the call to Multipass. A definite answer closes it. An answer
// that never came (a timeout) leaves it OPEN, and so does a crash mid-call: no
// cancel or credit on that voucher until the owner has looked in Multipass and
// said whether it landed (op/resolve), because a retry after a delete that did
// land is refused by Multipass, which reads as `needs_code`, which credits the
// whole amount a second time. She can ask Multipass first
// (op/lookup: the voucher's history, GetLastTransactions, by our own PosTranId).
function registerGiftVoucherAdmin(
  app,
  { requireAdmin, db, multipass, rules, crypto, israelMonth }
) {
  const roleOf = (req) => req.adminRole || 'owner';
  // One line per voucher op, with the role, before anything is sent.
  const audit = (req, f, what) =>
    console.log(
      '[gift-voucher] ' +
        db.orderRef(f.c) +
        ': ' +
        what +
        ' on voucher ' +
        (f.n + 1) +
        ' (•••• ' +
        f.rec.last4 +
        ') by ' +
        roleOf(req)
    );

  function find(req, res, { needRemaining = true } = {}) {
    const c = db.getCollection(req.params.id);
    const n = Number(req.params.n);
    const rec =
      c && c.order && Array.isArray(c.order.gift_vouchers) ? c.order.gift_vouchers[n] : null;
    if (!rec || !Number.isInteger(n)) {
      res.status(404).json({ error: 'no such voucher' });
      return null;
    }
    if (
      needRemaining &&
      (!['redeemed', 'partially_refunded'].includes(rec.status) || !(rules.remainingOf(rec) > 0))
    ) {
      res.status(409).json({ error: 'nothing to give back', record: rec });
      return null;
    }
    return { c, n, rec };
  }

  // The owner once ruled an unanswered DELETE on this voucher "did not land". If
  // that ruling was wrong, the voucher is already cancelled at Multipass, the next
  // delete is refused, and the needs_code credit that follows is a second refund:
  // the last road to one. The answer says so, and the page asks her to look again.
  const ruledNotLanded = (rec) =>
    (rec.ops || []).some(
      (o) => o.kind === 'delete' && o.state === 'resolved' && o.landed === false
    );

  const refId = (c, n, kind) =>
    db.orderRef(c) + '-' + kind + (n + 1) + '-' + crypto.randomBytes(3).toString('hex');
  const recordOf = (c, n) => db.getCollection(c.id).order.gift_vouchers[n];

  // Open an op, or answer why not. Synchronous with the check, so two requests
  // can never both pass it.
  function open(res, f, op) {
    const opened = db.openGiftOp(f.c.id, f.n, op);
    if (opened.error) {
      res.status(409).json({ error: opened.error, record: recordOf(f.c, f.n) });
      return null;
    }
    return opened.op;
  }

  // A negative AddTransaction of `amount` ₪ onto this voucher, recorded.
  async function credit(req, res, f, code, amount, { cancelling = false } = {}) {
    const { c, n, rec } = f;
    const cardCode = multipass.normalizeCode(code);
    if (!cardCode || !rules.codeMatches(cardCode, rec)) {
      return res.status(400).json({ error: 'code_mismatch' });
    }
    const max = rules.remainingOf(rec);
    const amt = rules.cleanAmount(cancelling ? max : amount, max);
    if (amt == null) return res.status(400).json({ error: 'amount', max });
    const posTranId = refId(c, n, cancelling ? 'x' : 'r');
    const op = open(res, f, {
      kind: cancelling ? 'cancel_credit' : 'credit',
      pos_tran_id: posTranId,
      amount: amt,
      by: roleOf(req),
    });
    if (!op) return;
    let r;
    try {
      r = await multipass.refund({ cardCode, posTranId, amount: amt });
    } catch (e) {
      if (!(e && e.uncertain)) {
        // Refused before anything was sent (a bad amount, an id too long).
        db.closeGiftOp(c.id, n, op.id);
        return res.status(400).json({ error: 'invalid', message: String((e && e.message) || e) });
      }
      console.error(
        '[gift-voucher] ' +
          db.orderRef(c) +
          ': credit outcome unknown (by ' +
          roleOf(req) +
          '): ' +
          e.message
      );
      db.leaveGiftOpUnknown(c.id, n, op.id);
      return res
        .status(502)
        .json({ error: 'unknown', pos_tran_id: posTranId, record: recordOf(c, n) });
    }
    if (!r.ok) {
      db.closeGiftOp(c.id, n, op.id);
      const text = rules.textFor(r);
      console.warn(
        '[gift-voucher] ' +
          db.orderRef(c) +
          ': credit refused (by ' +
          roleOf(req) +
          '): ResultId ' +
          r.resultId +
          ' ' +
          text
      );
      return res.status(400).json({ error: 'refused', message: text });
    }
    const back = Math.abs(Number(r.approved) || 0);
    console.log(
      '[gift-voucher] ' +
        db.orderRef(c) +
        ': credited ' +
        back +
        ' of ' +
        amt +
        ' ₪ (by ' +
        roleOf(req) +
        ')'
    );
    db.closeGiftOp(c.id, n, op.id, (x) =>
      rules.applyRefund(x, {
        amount: back,
        mltp_tx_id: r.mltpTransactionId,
        pos_tran_id: posTranId,
        at: new Date().toISOString(),
      })
    );
    // Multipass may credit less than asked: the dialog says how much of how much.
    res.json({
      record: recordOf(c, n),
      approved: back,
      requested: amt,
      ...(back < amt ? { partial: true, message: rules.textFor(r.resultMessage) } : {}),
    });
  }

  app.post('/api/admin/collections/:id/gift/:n/cancel', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const f = find(req, res);
    if (!f) return;
    const b = req.body || {};
    audit(req, f, b.code ? 'cancel (as a credit)' : 'cancel');
    // With the number typed in: the full credit for what is left.
    if (b.code) return credit(req, res, f, b.code, null, { cancelling: true });
    // A credit already went back on this one, so deleting the original would
    // return that part twice: only a credit for the rest is right.
    if ((f.rec.refunds || []).length) {
      return res.status(409).json({
        error: 'needs_code',
        remaining: rules.remainingOf(f.rec),
        recheck: ruledNotLanded(f.rec),
      });
    }
    const op = open(res, f, { kind: 'delete', amount: rules.remainingOf(f.rec), by: roleOf(req) });
    if (!op) return;
    let r;
    try {
      r = await multipass.deleteTransaction(f.rec.mltp_tx_id);
    } catch (e) {
      if (!(e && e.uncertain)) {
        db.closeGiftOp(f.c.id, f.n, op.id);
        return res.status(400).json({ error: 'invalid', message: String((e && e.message) || e) });
      }
      console.error(
        '[gift-voucher] ' +
          db.orderRef(f.c) +
          ': cancel outcome unknown (by ' +
          roleOf(req) +
          '): ' +
          e.message
      );
      db.leaveGiftOpUnknown(f.c.id, f.n, op.id);
      return res.status(502).json({ error: 'unknown', record: recordOf(f.c, f.n) });
    }
    if (!r.ok) {
      db.closeGiftOp(f.c.id, f.n, op.id);
      const text = rules.textFor(r);
      console.warn(
        '[gift-voucher] ' +
          db.orderRef(f.c) +
          ': cancel refused (by ' +
          roleOf(req) +
          '): ResultId ' +
          r.resultId +
          ' ' +
          text
      );
      return res.status(409).json({
        error: 'needs_code',
        remaining: rules.remainingOf(f.rec),
        recheck: ruledNotLanded(recordOf(f.c, f.n)),
        message: text,
      });
    }
    db.closeGiftOp(f.c.id, f.n, op.id, (x) => rules.applyDelete(x, new Date().toISOString()));
    console.log('[gift-voucher] ' + db.orderRef(f.c) + ': cancelled (by ' + roleOf(req) + ')');
    res.json({ record: recordOf(f.c, f.n) });
  });

  app.post('/api/admin/collections/:id/gift/:n/credit', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const f = find(req, res);
    if (!f) return;
    const b = req.body || {};
    audit(req, f, 'credit');
    return credit(req, res, f, b.code, b.amount);
  });

  // The open op's outcome, from the voucher's recent history (GetLastTransactions,
  // by card, so the owner types the full number; amounts in shekels):
  //   • a credit: the row carrying OUR PosTranId — there and active means it
  //     landed, at the amount it shows; not there (with the history not full)
  //     means it did not;
  //   • a delete: the ORIGINAL redemption's row (TranId = its MltpTransactionId)
  //     — inactive, with a DeletedDate, means the cancel landed; still active
  //     means it did not.
  // Anything else (the lookup failed, the history full without the row) is no
  // answer, and she reads the Multipass portal. Not GetLastOperation, which live
  // did not see our own transactions at all.
  app.post('/api/admin/collections/:id/gift/:n/op/lookup', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const f = find(req, res, { needRemaining: false });
    if (!f) return;
    const op = (f.rec.ops || []).find((o) => o.state === 'unknown');
    if (!op) return res.status(409).json({ error: 'nothing open' });
    audit(req, f, 'lookup');
    const cardCode = multipass.normalizeCode((req.body || {}).code);
    if (!cardCode || !rules.codeMatches(cardCode, f.rec)) {
      return res.status(400).json({ error: 'code_mismatch' });
    }
    let history;
    try {
      history = await multipass.getLastTransactions(cardCode);
    } catch {
      return res.json({ suggestion: { known: false, note: 'lookup failed' } });
    }
    const list = history.transactions || [];
    const full = list.length >= history.records;
    if (op.kind === 'delete') {
      const orig = list.find((t) => String(t.tranId) === String(f.rec.mltp_tx_id));
      if (!orig)
        return res.json({ suggestion: { known: false, note: 'not in the voucher history' } });
      return res.json({ suggestion: { known: true, landed: !orig.isActive } });
    }
    const ours = list.find((t) => t.posTranId === op.pos_tran_id);
    if (ours && ours.isActive) {
      return res.json({
        suggestion: {
          known: true,
          landed: true,
          approved: Math.abs(Number(ours.approved) || 0),
          mltp_tx_id: ours.tranId || null,
        },
      });
    }
    if (!ours && !full) return res.json({ suggestion: { known: true, landed: false } });
    res.json({ suggestion: { known: false, note: ours ? 'cancelled since' : 'history full' } });
  });

  // The owner's word on the open op, after looking in Multipass: it landed (a
  // credit with the amount Multipass shows and its transaction id), or it did not.
  app.post('/api/admin/collections/:id/gift/:n/op/resolve', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const f = find(req, res, { needRemaining: false });
    if (!f) return;
    const b = req.body || {};
    const out = db.resolveGiftOp(f.c.id, f.n, {
      landed: b.landed === true,
      approved: b.approved,
      mltpTxId: b.mltp_tx_id,
      rules,
      by: roleOf(req),
    });
    if (out.error) return res.status(out.error === 'nothing open' ? 409 : 400).json(out);
    audit(req, f, 'unknown op ruled ' + (b.landed === true ? 'landed' : 'not landed'));
    res.json({ record: recordOf(f.c, f.n) });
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
