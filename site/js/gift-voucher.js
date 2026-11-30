// BUYME gift vouchers (Multipass) on the checkout (Agent A). The box under the
// coupon field on collect.html: closed ("יש לכם שובר מתנה?"), open (code → balance
// → amount → "מימוש"), and the list of vouchers added, each removable.
//
// "מימוש" here only ADDS the voucher to the order. No money leaves it until the
// order is paid (server/index.js, pay/init). The page never holds the code after
// adding it: the server answers with the last four digits.
//
// The fixed labels are data-edit text in collect.html; the messages come from the
// server (settings section gift_voucher), so every word is the owner's to change.
// Nothing here reaches analytics or the Meta pixel.

const CODE_RE = /^\d{1,40}$/;
const cents = (n) => Math.round(Number(n) * 100);
const nis = (c) => c / 100;
const fmt = (n) => String(Math.round(Number(n) * 100) / 100);

export function createGiftVoucher({ api, ownerToken, onChange = () => {} }) {
  const $ = (id) => document.getElementById(id);
  const box = $('giftBox');
  const toggle = $('giftToggle');
  const list = $('giftList');
  const entry = $('giftEntry');
  const codeIn = $('giftCode');
  const checkBtn = $('giftCheckBtn');
  const redeem = $('giftRedeem');
  const amountIn = $('giftAmount');
  const addBtn = $('giftAddBtn');
  const moreBtn = $('giftMoreBtn');
  const msg = $('giftMsg');
  const summary = $('giftSummary');
  if (!box) return null;

  let enabled = false;
  let copy = {};
  let holds = [];
  let due = 0;
  let checked = null; // { code, balance }
  let wasCovered = false; // whether the pay button currently reads "אישור הזמנה"

  const post = (path, body) =>
    api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner_token: ownerToken, ...body }),
    });

  function setMsg(text, kind) {
    msg.textContent = text || '';
    msg.classList.toggle('ok', kind === 'ok');
    msg.classList.toggle('err', kind === 'err');
  }
  function setOpen(open) {
    box.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
  }
  function sumCents() {
    return holds.reduce((s, h) => s + cents(h.amount), 0);
  }
  function resetEntry() {
    checked = null;
    codeIn.value = '';
    amountIn.value = '';
    redeem.classList.add('hidden');
  }

  function renderList() {
    list.textContent = '';
    for (const h of holds) {
      const li = document.createElement('li');
      li.className = 'gift-item';
      li.dataset.testid = 'gift-item';
      const label = document.createElement('span');
      label.className = 'gift-item-label';
      label.dir = 'ltr';
      label.textContent = '•••• ' + h.last4;
      const amt = document.createElement('span');
      amt.className = 'amt';
      amt.textContent = fmt(h.amount) + ' ₪';
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'coupon-remove';
      rm.dataset.testid = 'gift-remove';
      rm.textContent = (document.getElementById('giftRemoveLabel') || {}).textContent || 'הסרה';
      rm.onclick = () => remove(h.id);
      li.append(label, amt, rm);
      list.appendChild(li);
    }
    const any = holds.length > 0;
    // With vouchers on the order the entry folds behind "+ הוספת שובר נוסף".
    entry.classList.toggle('hidden', any && !box.classList.contains('adding'));
    moreBtn.classList.toggle('hidden', !any || box.classList.contains('adding'));
  }

  function changed() {
    renderList();
    onChange();
  }

  async function check() {
    const code = codeIn.value.replace(/[\s-]/g, '');
    if (!CODE_RE.test(code)) return setMsg(copy.error_invalid, 'err');
    checkBtn.disabled = true;
    setMsg('');
    try {
      const r = await post('/gift/check', { code });
      checked = { code, balance: r.balance };
      const left = Math.max(0, cents(due) - sumCents());
      amountIn.value = fmt(nis(Math.min(cents(r.balance), left)));
      redeem.classList.remove('hidden');
      setMsg(String(copy.balance_note || '').replace('{balance}', fmt(r.balance)), 'ok');
      amountIn.focus();
    } catch (err) {
      checked = null;
      redeem.classList.add('hidden');
      setMsg((err.body && err.body.message) || copy.error_unavailable, 'err');
    } finally {
      checkBtn.disabled = false;
    }
  }

  async function add() {
    if (!checked) return;
    const amount = Number(String(amountIn.value).replace(',', '.'));
    if (!(amount > 0) || cents(amount) > cents(checked.balance)) {
      return setMsg(copy.error_amount, 'err');
    }
    addBtn.disabled = true;
    try {
      const r = await post('/gift/add', { code: checked.code, amount });
      holds = r.gift || [];
      box.classList.remove('adding');
      resetEntry();
      setMsg('');
      changed();
    } catch (err) {
      setMsg((err.body && err.body.message) || copy.error_unavailable, 'err');
    } finally {
      addBtn.disabled = false;
    }
  }

  async function remove(id) {
    try {
      const r = await post('/gift/remove', { id });
      holds = r.gift || [];
      changed();
    } catch (err) {
      setMsg((err.body && err.body.message) || copy.error_unavailable, 'err');
    }
  }

  toggle.onclick = () => {
    const open = !box.classList.contains('open');
    setOpen(open);
    if (open && !holds.length) codeIn.focus();
  };
  checkBtn.onclick = check;
  addBtn.onclick = add;
  codeIn.addEventListener('input', () => {
    // A different code is a different balance.
    if (checked && codeIn.value.replace(/[\s-]/g, '') !== checked.code) {
      checked = null;
      redeem.classList.add('hidden');
    }
  });
  moreBtn.onclick = () => {
    box.classList.add('adding');
    resetEntry();
    renderList();
    codeIn.focus();
  };

  return {
    async load() {
      try {
        const r = await post('/gift/list', {});
        enabled = !!r.enabled;
        if (!enabled) return;
        copy = r.copy || {};
        holds = r.gift || [];
        box.classList.remove('hidden');
        if (holds.length) setOpen(true);
        changed();
      } catch {
        /* the field stays hidden: paying by card is unaffected */
      }
    },
    // Called by renderTotal with the order's total after coupon and shipping.
    // Draws the "שובר מתנה −X ₪" and "נשאר לתשלום באשראי" lines, and turns the
    // pay button into "אישור הזמנה" when the vouchers cover everything.
    render(total, cardBtn) {
      due = Number(total) || 0;
      const g = enabled ? Math.min(sumCents(), cents(due)) : 0;
      summary.classList.toggle('hidden', g <= 0);
      if (g > 0) {
        $('giftSumAmt').textContent = fmt(nis(g));
        $('giftRemainAmt').textContent = fmt(nis(cents(due) - g));
      }
      // The button is relabelled only when the vouchers start or stop covering
      // the whole order, and never while the feature is off: rewriting it on every
      // total would wipe anything else inside the button, for no change.
      if (cardBtn && enabled) {
        const covered = g > 0 && g >= cents(due);
        if (covered !== wasCovered) {
          if (covered) {
            cardBtn.dataset.cardLabel = cardBtn.textContent.trim();
            cardBtn.textContent = (
              ($('giftConfirmLabel') || {}).textContent || 'אישור הזמנה'
            ).trim();
          } else if (wasCovered) {
            cardBtn.textContent = cardBtn.dataset.cardLabel;
          }
          wasCovered = covered;
        }
      }
    },
    // A pay/init refusal about vouchers: refresh from the server's list and return
    // the message to show, or null when it is not ours.
    payError(err) {
      const b = (err && err.body) || {};
      if (!/^gift_/.test(String(b.error || ''))) return null;
      if (Array.isArray(b.gift)) holds = b.gift;
      setOpen(true);
      changed();
      return b.message || copy.error_unavailable || '';
    },
  };
}
