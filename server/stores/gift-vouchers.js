// Agent A (Commerce): BUYME gift vouchers (Multipass) — the store block.
// Rules live in server/gift-vouchers.js, the client in server/multipass.js.
//
// TWO PLACES, on purpose:
//
//   _db.gift_holds[collectionId] — the vouchers a buyer has ADDED but that have
//     not been redeemed. This is the only place the FULL code is kept, and it is
//     kept apart from the collection so that no route that hands out a
//     collection or an order (the admin list, a backup export of one order, the
//     staff view) can ever carry it. A hold is dropped once its redemption has
//     finished either way, when the buyer removes it, or once it is a day old.
//
//   order.gift_vouchers — what each redemption actually did: the last four
//     digits, the amounts, Multipass's transaction id, the company, the status.
//     Never the code.
//
//   order.gift_settle — the redemption run in progress or last finished: its
//     run id (part of every PosTranId, so no id is ever sent twice across runs),
//     the attempt in flight, and — on a mixed order — the CARD charge that has
//     already settled. That card transaction counts as spent at once
//     (isTransactionUsed), and the order is not marked paid until the vouchers
//     have come through.
//
// Nothing is required at the top level (see server/stores/delivery-link.js).

const HOLD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_HOLDS = 20;

const hasCard = (gs, card) =>
  !!(gs && Array.isArray(gs.cards)) &&
  gs.cards.some(
    (k) => k.method === card.method && String(k.transaction_id) === String(card.transaction_id)
  );

function giftVouchersBlock({ _db, saveDb, uid, nowIso, now = () => Date.now() }) {
  const recordAt = (cid, n) => {
    const c = _db.collections.find((x) => x.id === cid);
    return c && c.order && Array.isArray(c.order.gift_vouchers) ? c.order.gift_vouchers[n] : null;
  };
  function holdsMap() {
    if (!_db.gift_holds || typeof _db.gift_holds !== 'object') _db.gift_holds = {};
    return _db.gift_holds;
  }

  // A collection's live holds, oldest first; stale ones are dropped on the way.
  function liveHolds(cid) {
    const map = holdsMap();
    const list = Array.isArray(map[cid]) ? map[cid] : [];
    const fresh = list.filter((h) => now() - Date.parse(h.added_at) < HOLD_TTL_MS);
    if (fresh.length !== list.length) {
      if (fresh.length) map[cid] = fresh;
      else delete map[cid];
      saveDb();
    }
    return fresh;
  }

  const publicHold = (h) => ({
    id: h.id,
    last4: h.last4,
    amount: h.amount,
    balance: h.balance,
  });

  return {
    // The holds as the buyer's page sees them: never the code.
    giftHolds(cid) {
      return liveHolds(cid).map(publicHold);
    },

    // The holds WITH their codes, for redemption only. Never sent anywhere.
    giftHoldsForRedeem(cid) {
      return liveHolds(cid).map((h) => ({ ...h }));
    },

    // How much of this voucher is already on the order (a live hold), or null.
    // Matched on the code exactly as addGiftHold refuses a second one; only the
    // amount comes back.
    heldGiftAmount(cid, code) {
      const h = liveHolds(cid).find((x) => x.code === String(code));
      return h ? h.amount : null;
    },

    // Add a voucher the buyer checked. The same code twice is refused, so one
    // balance can never be counted twice toward an order; the refusal says how
    // much of it is already on.
    addGiftHold(cid, { code, amount, balance, companyId }) {
      const list = liveHolds(cid);
      const dup = list.find((h) => h.code === String(code));
      if (dup) return { error: 'duplicate', held: dup.amount };
      if (list.length >= MAX_HOLDS) return { error: 'too_many' };
      const hold = {
        id: uid(),
        code: String(code),
        last4: String(code).slice(-4),
        amount: Number(amount),
        balance: Number(balance),
        company_id: companyId == null ? null : companyId,
        added_at: nowIso(),
      };
      holdsMap()[cid] = [...list, hold];
      saveDb();
      return { hold: publicHold(hold) };
    },

    removeGiftHold(cid, id) {
      const list = liveHolds(cid);
      const next = list.filter((h) => h.id !== id);
      if (next.length === list.length) return false;
      if (next.length) holdsMap()[cid] = next;
      else delete holdsMap()[cid];
      saveDb();
      return true;
    },

    // A fresh balance read at pay/init: the amount comes down to it, never up.
    updateGiftHold(cid, id, { amount, balance }) {
      const h = liveHolds(cid).find((x) => x.id === id);
      if (!h) return false;
      if (amount != null) h.amount = Number(amount);
      if (balance != null) h.balance = Number(balance);
      saveDb();
      return true;
    },

    // Drop holds whose redemption has finished (redeemed or not): the code has
    // done its job, or failed it, and is not kept.
    dropGiftHolds(cid, ids) {
      const keep = liveHolds(cid).filter((h) => !ids.includes(h.id));
      if (keep.length) holdsMap()[cid] = keep;
      else delete holdsMap()[cid];
      saveDb();
    },

    // Record redemptions on the order (no code), in the same write.
    recordGiftRedemptions(cid, records) {
      const c = _db.collections.find((x) => x.id === cid);
      if (!c || !c.order) return false;
      c.order.gift_vouchers = [...(c.order.gift_vouchers || []), ...records];
      saveDb();
      return true;
    },

    // --- the owner's cancels and credits, one at a time -------------------------
    // rec.ops: [{ id, kind, pos_tran_id?, amount, state, at }]. state 'open' while a
    // call to Multipass is out; 'unknown' when its answer never came (or the server
    // restarted under it); 'done' / 'resolved' once settled. An open or unknown op
    // blocks every further cancel and credit on that voucher.
    openGiftOp(cid, n, op) {
      const rec = recordAt(cid, n);
      if (!rec) return { error: 'no such voucher' };
      const live = (rec.ops || []).find((o) => o.state === 'open' || o.state === 'unknown');
      if (live) return { error: live.state === 'unknown' ? 'unresolved' : 'busy' };
      const full = { id: uid(), ...op, state: 'open', at: nowIso() };
      rec.ops = [...(rec.ops || []), full];
      saveDb();
      return { op: full };
    },

    closeGiftOp(cid, n, id, apply) {
      const rec = recordAt(cid, n);
      const op = rec && (rec.ops || []).find((o) => o.id === id);
      if (!op) return false;
      op.state = 'done';
      op.closed_at = nowIso();
      if (apply) apply(rec);
      saveDb();
      return true;
    },

    leaveGiftOpUnknown(cid, n, id) {
      const rec = recordAt(cid, n);
      const op = rec && (rec.ops || []).find((o) => o.id === id);
      if (!op) return false;
      op.state = 'unknown';
      saveDb();
      return true;
    },

    // Whether BUYME's reviewer may see this order (server/review-access.js). Only
    // `true` opens it; the field is removed, not set false, when it is closed.
    setGiftReview(cid, on) {
      const c = _db.collections.find((x) => x.id === cid);
      if (!c) return false;
      if (on) c.gift_review = true;
      else delete c.gift_review;
      saveDb();
      return true;
    },

    // The owner's word on an unknown op, after looking in Multipass. `by` is the
    // admin role that gave it (the owner, or BUYME's reviewer on a marked order).
    resolveGiftOp(cid, n, { landed, approved, mltpTxId, rules, by = null }) {
      const rec = recordAt(cid, n);
      const op = rec && (rec.ops || []).find((o) => o.state === 'unknown');
      if (!op) return { error: 'nothing open' };
      const at = nowIso();
      if (landed) {
        if (op.kind === 'delete') rules.applyDelete(rec, at);
        else {
          const amt = Number(approved);
          if (!(amt > 0)) return { error: 'amount' };
          if (!/^\d+$/.test(String(mltpTxId || ''))) return { error: 'mltp_tx_id' };
          rules.applyRefund(rec, {
            amount: Math.round(amt * 100) / 100,
            mltp_tx_id: String(mltpTxId),
            pos_tran_id: op.pos_tran_id || null,
            at,
            owner_confirmed: true,
          });
        }
      }
      op.state = 'resolved';
      op.landed = !!landed;
      op.resolved_at = at;
      if (by) op.resolved_by = by;
      saveDb();
      return { ok: true };
    },

    // At boot: an op still 'open' had its call cut off by the restart. Its outcome
    // is unknown, and it blocks the voucher until the owner resolves it.
    interruptGiftOps() {
      let n = 0;
      for (const c of _db.collections) {
        for (const rec of (c.order && c.order.gift_vouchers) || []) {
          for (const op of rec.ops || []) {
            if (op.state === 'open') {
              op.state = 'unknown';
              n++;
            }
          }
        }
      }
      if (n) saveDb();
      return n;
    },

    // One redemption record on the order, changed in place (admin cancel and
    // credit). `fn(rec)` mutates it; saved in one write. False when absent.
    updateGiftRecord(cid, n, fn) {
      const c = _db.collections.find((x) => x.id === cid);
      const rec =
        c && c.order && Array.isArray(c.order.gift_vouchers) ? c.order.gift_vouchers[n] : null;
      if (!rec) return false;
      fn(rec);
      saveDb();
      return true;
    },

    // A redemption run starts: the card charge of a mixed order has settled
    // (`card` set), or the vouchers cover everything (`card` null). Refused while
    // another run on the order is still going, so two requests can never redeem
    // the same holds twice.
    beginGiftSettle(cid, { run, card = null }) {
      const c = _db.collections.find((x) => x.id === cid);
      if (!c || !c.order) return false;
      const gs = c.order.gift_settle;
      // Another run is going, or one was cut off and waits for the owner: a new
      // run could redeem a line the cut-off one already took.
      if (gs && (gs.state === 'redeeming' || gs.state === 'interrupted')) return false;
      // The same card charge twice (a replayed callback, a second sweep) is one
      // card part, never two.
      if (card && hasCard(gs, card)) return false;
      // Card parts accumulate: a short run leaves its card charge here, and the
      // buyer's next payment for the difference may bring a card part of its own.
      const cards = gs && Array.isArray(gs.cards) ? gs.cards : [];
      c.order.gift_settle = {
        state: 'redeeming',
        run,
        started_at: nowIso(),
        cards: card ? [...cards, card] : cards,
        inflight: null,
      };
      saveDb();
      return true;
    },

    setGiftSettle(cid, patch) {
      const c = _db.collections.find((x) => x.id === cid);
      if (!c || !c.order || !c.order.gift_settle) return false;
      Object.assign(c.order.gift_settle, patch);
      saveDb();
      return true;
    },

    // A card charge that settled while the order's vouchers wait for the owner
    // (an interrupted run): kept, once, so it counts as spent and is in her alert.
    recordGiftCard(cid, card) {
      const c = _db.collections.find((x) => x.id === cid);
      if (!c || !c.order || !c.order.gift_settle) return false;
      const gs = c.order.gift_settle;
      if (hasCard(gs, card)) return false;
      gs.cards = [...(gs.cards || []), card];
      saveDb();
      return true;
    },

    // The owner has checked an interrupted run in Multipass and rules on the
    // attempt that was in flight: `redeemed` (with what Multipass approved and its
    // transaction id) or `not_redeemed`. The ruling is recorded on the order like
    // any redemption, the line's hold is dropped either way, and the order can
    // take payments again. Without an attempt in flight no ruling is needed.
    resolveGiftInterruption(cid, { verdict, approved, mltpTxId, by = null } = {}) {
      const c = _db.collections.find((x) => x.id === cid);
      const gs = c && c.order && c.order.gift_settle;
      if (!gs || gs.state !== 'interrupted') return { error: 'nothing interrupted' };
      const f = gs.inflight;
      if (f) {
        if (verdict !== 'redeemed' && verdict !== 'not_redeemed')
          return { error: 'verdict_required' };
        const amt = Number(approved);
        if (verdict === 'redeemed' && !(amt > 0 && amt <= Number(f.amount || Infinity))) {
          return { error: 'amount' };
        }
        if (verdict === 'redeemed' && !/^\d+$/.test(String(mltpTxId || ''))) {
          return { error: 'mltp_tx_id' };
        }
        const at = nowIso();
        c.order.gift_vouchers = [
          ...(c.order.gift_vouchers || []),
          {
            last4: f.last4,
            requested: Number(f.amount) || 0,
            approved: verdict === 'redeemed' ? Math.round(amt * 100) / 100 : 0,
            mltp_tx_id: verdict === 'redeemed' ? String(mltpTxId) : null,
            pos_tran_id: f.pos_tran_id || null,
            company_id: f.company_id == null ? null : f.company_id,
            status: verdict === 'redeemed' ? 'redeemed' : 'refused',
            redeemed_at: verdict === 'redeemed' ? at : null,
            cancelled_at: null,
            refunds: [],
            resolved_by_owner: at,
          },
        ];
        if (f.hold_id && holdsMap()[cid]) {
          const keep = holdsMap()[cid].filter((h) => h.id !== f.hold_id);
          if (keep.length) holdsMap()[cid] = keep;
          else delete holdsMap()[cid];
        }
      }
      gs.state = 'resolved';
      gs.resolved_at = nowIso();
      if (by) gs.resolved_by = by;
      gs.resolved_inflight = f || null;
      gs.inflight = null;
      saveDb();
      return { ok: true };
    },

    // A card window whose purchase came up short: no longer "in flight", so the
    // buyer can add another voucher or pay the rest without waiting out its TTL.
    resolvePaySession(cid, token) {
      const c = _db.collections.find((x) => x.id === cid);
      const ss = c && c.order && c.order.pelecard && c.order.pelecard.sessions;
      const sess = Array.isArray(ss) ? ss.find((x) => x.token === token) : null;
      if (!sess || sess.resolved) return false;
      sess.resolved = true;
      saveDb();
      return true;
    },

    // Drop every hold past its day, across the store. Run at boot and hourly, so
    // an abandoned checkout's full codes do not sit in the data file (and its
    // backups) until somebody happens to open that collection again.
    sweepGiftHolds() {
      const map = holdsMap();
      let dropped = 0;
      for (const cid of Object.keys(map)) {
        const list = Array.isArray(map[cid]) ? map[cid] : [];
        const fresh = list.filter((h) => now() - Date.parse(h.added_at) < HOLD_TTL_MS);
        dropped += list.length - fresh.length;
        if (fresh.length) map[cid] = fresh;
        else delete map[cid];
      }
      if (dropped) saveDb();
      return dropped;
    },

    // Runs a restart cut off in the middle. They are NOT resumed: an attempt may
    // have reached Multipass, and a blind second send could redeem twice. Each is
    // marked interrupted and handed to the owner.
    interruptGiftSettles() {
      const out = [];
      for (const c of _db.collections) {
        const gs = c.order && c.order.gift_settle;
        if (gs && gs.state === 'redeeming') {
          gs.state = 'interrupted';
          gs.interrupted_at = nowIso();
          out.push(c.id);
        }
      }
      if (out.length) saveDb();
      return out;
    },
  };
}

module.exports = { giftVouchersBlock, HOLD_TTL_MS, MAX_HOLDS };
