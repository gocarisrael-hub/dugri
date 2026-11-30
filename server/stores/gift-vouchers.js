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

function giftVouchersBlock({ _db, saveDb, uid, nowIso, now = Date.now }) {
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

    // Add a voucher the buyer checked. The same code twice is refused, so one
    // balance can never be counted twice toward an order.
    addGiftHold(cid, { code, amount, balance, companyId }) {
      const list = liveHolds(cid);
      if (list.some((h) => h.code === code)) return { error: 'duplicate' };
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

    // A redemption run starts: the card charge of a mixed order has settled
    // (`card` set), or the vouchers cover everything (`card` null). Refused while
    // another run on the order is still going, so two requests can never redeem
    // the same holds twice.
    beginGiftSettle(cid, { run, card = null }) {
      const c = _db.collections.find((x) => x.id === cid);
      if (!c || !c.order) return false;
      const gs = c.order.gift_settle;
      if (gs && gs.state === 'redeeming') return false;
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
