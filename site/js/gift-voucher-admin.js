// BUYME gift vouchers on an order, in the admin's order dialog (Agent A): each
// redemption with its amount, last four digits, CompanyId, Multipass transaction,
// date and status, and the owner's two actions:
//
//   ביטול שובר — the whole amount back to the voucher (DeleteTransaction). If
//     Multipass will not cancel it any more, the same result needs the FULL
//     voucher number, which the order does not keep: the row asks for it.
//   זיכוי שובר — part of it back. Always needs the full voucher number.
//
// Why the number: a credit is a new transaction on the voucher, and Multipass
// identifies the voucher only by its full number. We keep the last four digits
// on purpose (BUYME's security terms), so the owner gets it from the buyer or
// from BUYME. It is sent once and never stored.
//
// No alert/confirm/prompt: every step is an inline form in the row.

// The same words as the CSV (STATUS_LABELS in server/gift-vouchers.js).
const STATUS_LABELS = {
  redeemed: 'מומש',
  partially_refunded: 'זוכה חלקית',
  cancelled: 'בוטל',
  refused: 'נדחה',
  unknown: 'לא ידוע',
  not_attempted: 'לא נוסה',
};

const WHY_CODE =
  'לזיכוי צריך את מספר השובר המלא. אנחנו שומרים רק 4 ספרות אחרונות (דרישת אבטחה של BUYME), ' +
  'אז את המספר המלא מקבלים מהלקוח/ה או מ-BUYME. הוא נשלח פעם אחת ולא נשמר.';

const ERRORS = {
  code_mismatch: 'המספר לא מתאים לשובר הזה (4 הספרות האחרונות שונות)',
  amount: 'הסכום גבוה ממה שאפשר להחזיר לשובר',
  refused: 'מולטיפאס סירבו',
  unknown: 'לא התקבלה תשובה ממולטיפאס, אז לא ידוע אם הפעולה בוצעה. בדקו במולטיפאס לפני שמנסים שוב.',
  'nothing to give back': 'אין מה להחזיר לשובר הזה',
  busy: 'פעולה אחרת על השובר הזה עדיין רצה. נסו שוב בעוד רגע.',
  unresolved: 'יש על השובר פעולה שלא ידוע אם בוצעה. קודם מכריעים עליה (למטה).',
  invalid: 'הפעולה לא נשלחה',
};

// A note to show once on a row after it is redrawn: Multipass credited less than
// asked. Keyed by collection and record.
const notes = new Map();

const remaining = (r) => {
  if (r.status === 'cancelled') return 0;
  const back = (r.refunds || []).reduce((s, f) => s + Math.round(Number(f.amount) * 100), 0);
  return Math.max(0, Math.round(Number(r.approved || 0) * 100) - back) / 100;
};

export function renderGiftVouchers(box, body, c, { key }) {
  // Removed for the staff key (js/admin-role.js strips every [data-money]): the
  // dialog must still open for her, with nothing here.
  if (!box || !body) return;
  const records = (c && c.order && c.order.gift_vouchers) || [];
  const gs = c && c.order && c.order.gift_settle;
  const interrupted = !!(gs && gs.state === 'interrupted');
  body.textContent = '';
  box.hidden = !records.length && !interrupted;
  if (interrupted) body.appendChild(interruptedPanel(c, gs, key, () => rerender()));
  records.forEach((rec, n) => body.appendChild(row(c, rec, n, key, () => rerender())));

  function rerender() {
    renderGiftVouchers(box, body, c, { key });
  }
}

function row(c, rec, n, key, rerender) {
  const sec = document.createElement('div');
  sec.className = 'pay-charge';
  sec.dataset.testid = 'gift-rec';
  const head = document.createElement('div');
  head.className = 'pay-head';
  head.textContent = [
    '•••• ' + rec.last4,
    (rec.approved || 0) + ' ₪',
    STATUS_LABELS[rec.status] || rec.status,
    rec.redeemed_at ? new Date(rec.redeemed_at).toLocaleString('he-IL') : null,
  ]
    .filter(Boolean)
    .join(' · ');
  sec.appendChild(head);
  const noteKey = c.id + ':' + n;
  if (notes.has(noteKey)) {
    const note = document.createElement('div');
    note.className = 'gift-warn';
    note.dataset.testid = 'gift-partial-note';
    note.setAttribute('role', 'status');
    note.textContent = notes.get(noteKey);
    notes.delete(noteKey);
    sec.appendChild(note);
  }
  const refs = [
    ['MltpTransactionId', rec.mltp_tx_id],
    ['PosTranId', rec.pos_tran_id],
    ['CompanyId', rec.company_id],
  ];
  for (const [k, v] of refs) {
    if (v == null || v === '') continue;
    const line = document.createElement('div');
    line.className = 'pay-ref';
    const val = document.createElement('bdi');
    val.textContent = String(v);
    line.append(k + ': ', val);
    sec.appendChild(line);
  }
  for (const f of rec.refunds || []) {
    const line = document.createElement('div');
    line.className = 'muted';
    line.textContent = 'זוכה ' + f.amount + ' ₪ · ' + new Date(f.at).toLocaleString('he-IL');
    sec.appendChild(line);
  }

  // A cancel or credit whose answer never came: nothing more on this voucher until
  // she has looked in Multipass and said whether it landed.
  const unknownOp = (rec.ops || []).find((o) => o.state === 'unknown');
  if (unknownOp) {
    sec.appendChild(unknownPanel(c, rec, n, unknownOp, key, rerender));
    return sec;
  }

  const left = remaining(rec);
  if (left > 0 && ['redeemed', 'partially_refunded'].includes(rec.status)) {
    const msg = document.createElement('div');
    msg.className = 'muted';
    msg.dataset.testid = 'gift-rec-msg';
    const actions = document.createElement('div');
    actions.className = 'gift-actions';
    const cancelBtn = button('ביטול שובר', 'gift-cancel');
    const creditBtn = button('זיכוי שובר', 'gift-credit');
    actions.append(cancelBtn, creditBtn);
    sec.append(actions, msg);

    const post = async (op, data) => {
      const res = await fetch(
        '/api/admin/collections/' +
          c.id +
          '/gift/' +
          n +
          '/' +
          op +
          '?key=' +
          encodeURIComponent(key),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }
      );
      const json = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, json };
    };
    const done = (r) => {
      c.order.gift_vouchers[n] = r.json.record;
      // Multipass's own text comes cleaned from the server (no tags, no numbers).
      if (r.json.partial) {
        notes.set(
          c.id + ':' + n,
          'מולטיפאס זיכו ' +
            r.json.approved +
            ' ₪ מתוך ' +
            r.json.requested +
            ' ₪ שביקשתם.' +
            (r.json.message ? ' (' + r.json.message + ')' : '')
        );
      }
      rerender();
    };
    const fail = (r) => {
      // The server's own copy of the record (an op left open by a timeout): redraw,
      // so the row shows the unknown op and its questions instead of the buttons.
      if (r.json.record) {
        c.order.gift_vouchers[n] = r.json.record;
        if ((r.json.record.ops || []).some((o) => o.state === 'unknown')) return rerender();
      }
      msg.textContent =
        (ERRORS[r.json.error] || 'הפעולה נכשלה') +
        (r.json.message ? ' (' + r.json.message + ')' : '');
    };

    // The full-number form, for a cancel Multipass refused or a partial credit.
    function codeForm({ withAmount, op, label }) {
      actions.hidden = true;
      const form = document.createElement('div');
      form.className = 'gift-form';
      form.dataset.testid = 'gift-code-form';
      const why = document.createElement('div');
      why.className = 'muted';
      why.textContent = WHY_CODE;
      const code = input('מספר השובר המלא', 'gift-admin-code', 'numeric');
      form.append(why, code);
      let amount = null;
      if (withAmount) {
        amount = input('סכום לזיכוי (עד ' + left + ' ₪)', 'gift-admin-amount', 'decimal');
        form.appendChild(amount);
      }
      const go = button(label, 'gift-admin-go');
      const back = button('חזרה', 'gift-admin-back');
      form.append(go, back);
      sec.insertBefore(form, msg);
      back.onclick = () => {
        form.remove();
        actions.hidden = false;
        msg.textContent = '';
      };
      go.onclick = async () => {
        go.disabled = true;
        const data = { code: code.value.replace(/[\s-]/g, '') };
        if (amount) data.amount = Number(String(amount.value).replace(',', '.'));
        const r = await post(op, data);
        go.disabled = false;
        if (r.ok) return done(r);
        fail(r);
      };
    }

    cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      msg.textContent = '';
      const r = await post('cancel', {});
      cancelBtn.disabled = false;
      if (r.ok) return done(r);
      if (r.json.error === 'needs_code') {
        msg.textContent =
          'מולטיפאס כבר לא מאפשרים לבטל את העסקה הזאת, אז מחזירים את הסכום (' +
          r.json.remaining +
          ' ₪) כזיכוי.' +
          (r.json.message ? ' (' + r.json.message + ')' : '');
        codeForm({ withAmount: false, op: 'cancel', label: 'החזרת כל הסכום לשובר' });
        if (r.json.recheck) {
          // Her earlier "did not land" on a lost cancel may have been wrong, and then
          // Multipass refused this one because it is ALREADY cancelled: crediting now
          // would give the money back a second time.
          const warn = document.createElement('div');
          warn.className = 'gift-warn';
          warn.dataset.testid = 'gift-recheck-warning';
          warn.setAttribute('role', 'alert');
          warn.textContent =
            'רגע לפני הזיכוי: קודם סימנתם שביטול קודם של השובר הזה "לא בוצע". אם הוא כן בוצע, ' +
            'מולטיפאס דוחים עכשיו כי השובר כבר מבוטל, וזיכוי יחזיר את הכסף פעם שנייה. ' +
            'בדקו בפורטל של מולטיפאס את העסקה ' +
            (rec.mltp_tx_id || '') +
            ' לפני שממשיכים.';
          const form = sec.querySelector('[data-testid="gift-code-form"]');
          (form || sec).prepend(warn);
        }
        return;
      }
      fail(r);
    };
    creditBtn.onclick = () => codeForm({ withAmount: true, op: 'credit', label: 'זיכוי' });
  }
  return sec;
}

// A redemption the server restart cut off. The order takes no payment until the
// owner rules on the attempt that was in flight: did Multipass take it or not?
// When Multipass gave a definite answer at boot for our own PosTranId, it is
// pre-filled; she confirms it (or corrects it from the Multipass portal).
function interruptedPanel(c, gs, key, rerender) {
  const sec = document.createElement('div');
  sec.className = 'pay-charge';
  sec.dataset.testid = 'gift-interrupted';
  const f = gs.inflight || null;
  const head = document.createElement('div');
  head.className = 'pay-head';
  head.textContent = 'מימוש נקטע: השרת הופעל מחדש באמצע. ההזמנה לא תקבל תשלום עד שמכריעים.';
  sec.appendChild(head);
  const msg = document.createElement('div');
  msg.className = 'muted';
  msg.dataset.testid = 'gift-interrupted-msg';

  const post = (data) =>
    fetch('/api/admin/collections/' + c.id + '/gift/resolve?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }).then(async (r) => ({ ok: r.ok, json: await r.json().catch(() => ({})) }));
  const done = (r) => {
    if (!r.ok) {
      msg.textContent =
        {
          verdict_required: 'בחרו אם השובר מומש או לא',
          amount: 'הסכום לא תקין (לא יותר ממה שנשלח למימוש)',
          mltp_tx_id: 'חסר מספר עסקה של מולטיפאס (ספרות בלבד)',
        }[r.json.error] || 'הפעולה נכשלה';
      return;
    }
    c.order.gift_settle = r.json.gift_settle;
    // The ruling is now one of the order's redemptions; the list reloads with the dialog.
    rerender();
  };

  if (!f) {
    const note = document.createElement('div');
    note.textContent = 'לא הייתה פעולה באמצע שליחה, אז אין על מה להכריע.';
    const go = button('שחרור ההזמנה', 'gift-resolve-go');
    go.onclick = async () => done(await post({}));
    sec.append(note, go, msg);
    return sec;
  }

  const what = document.createElement('div');
  what.textContent =
    'שובר •••• ' + f.last4 + ', ' + f.amount + ' ₪, PosTranId ' + (f.pos_tran_id || '—');
  const sug = f.suggestion || {};
  const hint = document.createElement('div');
  hint.className = 'muted';
  hint.dataset.testid = 'gift-interrupted-hint';
  hint.textContent = sug.known
    ? sug.redeemed
      ? 'לפי מולטיפאס המימוש נקלט: ' + sug.approved + ' ₪, עסקה ' + sug.mltp_tx_id + '.'
      : 'לפי מולטיפאס המימוש נדחה' + (sug.error ? ' (' + sug.error + ')' : '') + '.'
    : 'מולטיפאס לא נתנו תשובה ברורה. בדקו בפורטל של מולטיפאס לפי ה-PosTranId.';
  sec.append(what, hint);

  const approved = input('סכום שמומש (₪)', 'gift-resolve-amount', 'decimal');
  const mltp = input('מספר עסקה במולטיפאס', 'gift-resolve-mltp', 'numeric');
  if (sug.known && sug.redeemed) {
    approved.querySelector('input').value = String(sug.approved);
    mltp.querySelector('input').value = String(sug.mltp_tx_id || '');
  }
  const yes = button('מומש — לרשום', 'gift-resolve-redeemed');
  const no = button('לא מומש', 'gift-resolve-not');
  yes.onclick = async () =>
    done(
      await post({
        verdict: 'redeemed',
        approved: Number(String(approved.value).replace(',', '.')),
        mltp_tx_id: String(mltp.value).trim(),
      })
    );
  no.onclick = async () => done(await post({ verdict: 'not_redeemed' }));
  sec.append(approved, mltp, yes, no, msg);
  return sec;
}

// The op whose answer never came. For a credit, Multipass can be asked (the full
// number again: the lookup is by card) and only an answer with OUR PosTranId counts.
// A delete leaves nothing to match, so for it she reads the Multipass portal.
function unknownPanel(c, rec, n, op, key, rerender) {
  const box = document.createElement('div');
  box.className = 'gift-form';
  box.dataset.testid = 'gift-op-unknown';
  const what = document.createElement('div');
  what.textContent =
    (op.kind === 'delete' ? 'ביטול' : 'זיכוי') +
    ' של ' +
    op.amount +
    ' ₪ נשלח למולטיפאס ולא חזרה תשובה' +
    (op.pos_tran_id ? ' (PosTranId ' + op.pos_tran_id + ')' : '') +
    '. עד שמכריעים אם בוצע, אין עוד ביטול או זיכוי על השובר הזה, כדי לא להחזיר פעמיים.';
  const msg = document.createElement('div');
  msg.className = 'muted';
  msg.dataset.testid = 'gift-op-msg';
  box.appendChild(what);

  const post = (op2, data) =>
    fetch(
      '/api/admin/collections/' +
        c.id +
        '/gift/' +
        n +
        '/op/' +
        op2 +
        '?key=' +
        encodeURIComponent(key),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }
    ).then(async (r) => ({ ok: r.ok, json: await r.json().catch(() => ({})) }));

  let approved = null;
  let mltp = null;
  // Multipass's own answer, from the voucher's history (the full number again: it
  // is looked up by card). For a credit, the row with OUR PosTranId; for a cancel,
  // whether the original redemption still stands.
  const isDelete = op.kind === 'delete';
  const code = input('מספר השובר המלא (לבדיקה במולטיפאס)', 'gift-op-code', 'numeric');
  const look = button('לבדוק במולטיפאס', 'gift-op-lookup');
  if (!isDelete) {
    approved = input('סכום שזוכה (₪)', 'gift-op-amount', 'decimal');
    mltp = input('מספר עסקה במולטיפאס', 'gift-op-mltp', 'numeric');
  }
  const what2 = isDelete ? 'הביטול' : 'הזיכוי';
  look.onclick = async () => {
    const r = await post('lookup', { code: code.value.replace(/[\s-]/g, '') });
    const sug = (r.json && r.json.suggestion) || {};
    if (!r.ok) return (msg.textContent = ERRORS[r.json.error] || 'הבדיקה נכשלה');
    if (sug.known && sug.landed) {
      if (!isDelete) {
        approved.querySelector('input').value = String(sug.approved);
        mltp.querySelector('input').value = String(sug.mltp_tx_id || '');
      }
      msg.textContent = 'לפי מולטיפאס ' + what2 + ' בוצע.';
    } else if (sug.known) msg.textContent = 'לפי מולטיפאס ' + what2 + ' לא בוצע.';
    else
      msg.textContent =
        'מולטיפאס לא נתנו תשובה ברורה. בדקו בפורטל' +
        (isDelete ? ' אם העסקה ' + (rec.mltp_tx_id || '') + ' בוטלה.' : ' לפי ה-PosTranId.');
  };
  box.append(code, look);
  if (!isDelete) box.append(approved, mltp);
  const yes = button('בוצע', 'gift-op-landed');
  const no = button('לא בוצע', 'gift-op-not');
  const done = async (data) => {
    const r = await post('resolve', data);
    if (!r.ok) {
      msg.textContent =
        { amount: 'הסכום לא תקין', mltp_tx_id: 'חסר מספר עסקה של מולטיפאס (ספרות בלבד)' }[
          r.json.error
        ] || 'הפעולה נכשלה';
      return;
    }
    c.order.gift_vouchers[n] = r.json.record;
    rerender();
  };
  yes.onclick = () =>
    done(
      op.kind === 'delete'
        ? { landed: true }
        : {
            landed: true,
            approved: Number(String(approved.value).replace(',', '.')),
            mltp_tx_id: String(mltp.value).trim(),
          }
    );
  no.onclick = () => done({ landed: false });
  box.append(yes, no, msg);
  return box;
}

function button(text, testid) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ghost';
  b.dataset.testid = testid;
  b.textContent = text;
  return b;
}

function input(label, testid, mode) {
  const wrap = document.createElement('label');
  wrap.className = 'fld';
  const span = document.createElement('span');
  span.textContent = label;
  const i = document.createElement('input');
  i.type = 'text';
  i.dir = 'ltr';
  i.inputMode = mode;
  i.autocomplete = 'off';
  i.dataset.testid = testid;
  wrap.append(span, i);
  // The input, with its label around it, behaves as the input for .value.
  Object.defineProperty(wrap, 'value', { get: () => i.value });
  return wrap;
}
