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
//
// THE CAPTCHA (BUYME's requirement): every balance check — "בדיקת יתרה" and
// "מימוש", which re-reads the balance — carries a fresh Cloudflare Turnstile
// token, which the server verifies before it asks Multipass. A token is good for
// one call, so the widget is reset after each. Cloudflare's script loads only
// when the box is shown and opened, never on a page without the box.

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TOKEN_WAIT_MS = 20000;
let scriptLoad = null;
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!scriptLoad) {
    scriptLoad = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TURNSTILE_SRC;
      s.async = true;
      s.onload = () =>
        window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile'));
      s.onerror = () => {
        scriptLoad = null;
        s.remove();
        reject(new Error('turnstile'));
      };
      document.head.appendChild(s);
    });
  }
  return scriptLoad;
}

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
  const captchaEl = $('giftCaptcha');
  const dialog = $('giftDialog');
  if (!box) return null;

  let enabled = false;
  let copy = {};
  let holds = [];
  let due = 0;
  let checked = null; // { code, balance }
  let wasCovered = false; // whether the pay button currently reads "אישור הזמנה"
  let siteKey = null;
  let widget = null; // the Turnstile widget id
  let token = null; // a fresh token not yet spent
  const waiting = []; // callers waiting for the next token

  // Draw the widget once, the first time the box is open.
  async function ensureCaptcha() {
    if (widget != null || !siteKey || !captchaEl) return;
    const ts = await loadTurnstile();
    if (widget != null) return;
    widget = ts.render(captchaEl, {
      sitekey: siteKey,
      language: 'he',
      theme: 'light',
      size: 'flexible',
      callback: (t) => {
        const w = waiting.shift();
        if (w) w(t);
        else token = t;
      },
      'expired-callback': () => {
        token = null;
      },
      'error-callback': () => {
        token = null;
      },
    });
  }
  // The next unspent token, or null after TOKEN_WAIT_MS (say, a challenge the
  // buyer has not solved).
  async function nextToken() {
    await ensureCaptcha();
    if (token) {
      const t = token;
      token = null;
      return t;
    }
    return new Promise((resolve) => {
      const w = (t) => {
        clearTimeout(timer);
        resolve(t);
      };
      const timer = setTimeout(() => {
        const i = waiting.indexOf(w);
        if (i >= 0) waiting.splice(i, 1);
        resolve(null);
      }, TOKEN_WAIT_MS);
      waiting.push(w);
    });
  }
  // A token was sent: it is spent whatever the answer, so ask for a new one.
  function spent() {
    token = null;
    if (widget != null && window.turnstile) window.turnstile.reset(widget);
  }
  // Post with a fresh token; the token is spent after the call either way.
  async function postHuman(path, body) {
    let t;
    try {
      t = await nextToken();
    } catch {
      t = null;
    }
    if (!t) throw { body: { error: 'captcha', message: copy.error_captcha } };
    try {
      return await post(path, { ...body, turnstile_token: t });
    } finally {
      spent();
    }
  }
  const openCaptcha = () => ensureCaptcha().catch(() => {});

  const post = (path, body) =>
    api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner_token: ownerToken, ...body }),
    });

  // A failed check or redeem: the message inline AND in a dialog, so it cannot be
  // missed. `which` picks the title ('check' or 'add'). Successes stay inline.
  function fail(which, text) {
    const message = text || copy.error_unavailable || '';
    setMsg(message, 'err');
    if (!dialog || typeof dialog.showModal !== 'function') return;
    $('giftDialogTitle').textContent = (which === 'add' ? copy.title_add : copy.title_check) || '';
    $('giftDialogText').textContent = message;
    if (!dialog.open) dialog.showModal();
    $('giftDialogOk').focus();
  }
  if (dialog) {
    $('giftDialogOk').onclick = () => dialog.close();
    // Esc, the button, or anything else that closes it: back to the code field.
    dialog.addEventListener('close', () => codeIn.focus());
    // A click on the backdrop (the dialog element itself, outside its card).
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close();
    });
  }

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
    if (!CODE_RE.test(code)) return fail('check', copy.error_invalid);
    checkBtn.disabled = true;
    setMsg('');
    try {
      const r = await postHuman('/gift/check', { code });
      const note = String(copy.balance_note || '').replace('{balance}', fmt(r.balance));
      if (r.held != null) {
        // Already on the order: say with how much and how to change it, and offer
        // no amount (the server would refuse a second hold on the same voucher).
        checked = null;
        redeem.classList.add('hidden');
        return setMsg([note, r.message].filter(Boolean).join('. '), 'ok');
      }
      checked = { code, balance: r.balance };
      const left = Math.max(0, cents(due) - sumCents());
      amountIn.value = fmt(nis(Math.min(cents(r.balance), left)));
      redeem.classList.remove('hidden');
      setMsg(note, 'ok');
      amountIn.focus();
    } catch (err) {
      checked = null;
      redeem.classList.add('hidden');
      fail('check', err.body && err.body.message);
    } finally {
      checkBtn.disabled = false;
    }
  }

  async function add() {
    if (!checked) return;
    const amount = Number(String(amountIn.value).replace(',', '.'));
    if (!(amount > 0) || cents(amount) > cents(checked.balance)) {
      return fail('add', copy.error_amount);
    }
    addBtn.disabled = true;
    try {
      const r = await postHuman('/gift/add', { code: checked.code, amount });
      holds = r.gift || [];
      box.classList.remove('adding');
      resetEntry();
      setMsg('');
      changed();
    } catch (err) {
      if (err.body && err.body.error === 'duplicate') {
        // On the order already (say, added from another tab): no amount to offer.
        checked = null;
        redeem.classList.add('hidden');
      }
      fail('add', err.body && err.body.message);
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
    if (open) openCaptcha();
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
    openCaptcha();
    codeIn.focus();
  };

  return {
    async load() {
      try {
        const r = await post('/gift/list', {});
        // No site key, no box: a check without the captcha would be refused anyway.
        enabled = !!r.enabled && !!r.turnstile_site_key;
        if (!enabled) return;
        siteKey = r.turnstile_site_key;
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
    // With vouchers on, the checkout reads as a calculation: the total row turns
    // into "סה״כ הזמנה", then "שובר מתנה −X ₪", then the big "לתשלום:" with what
    // is left for the card (0 when covered, and then no "secure card payment"
    // line). With none, everything is as it was. The pay button becomes
    // "אישור הזמנה" when the vouchers cover everything.
    render(total, cardBtn) {
      due = Number(total) || 0;
      const g = enabled ? Math.min(sumCents(), cents(due)) : 0;
      const on = g > 0;
      const left = cents(due) - g;
      summary.classList.toggle('hidden', !on);
      const row = $('payTotalRow');
      if (row) row.classList.toggle('is-subtotal', on);
      const dueRow = $('giftDue');
      if (dueRow) dueRow.classList.toggle('hidden', !on);
      const trust = $('payTrust');
      if (trust) trust.classList.toggle('hidden', on && left <= 0);
      if (on) {
        $('giftSumAmt').textContent = fmt(nis(g));
        $('giftRemainAmt').textContent = fmt(nis(left));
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
