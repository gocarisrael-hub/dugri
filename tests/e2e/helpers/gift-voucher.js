// The checkout's BUYME voucher box under test: a fake of the voucher routes and of Cloudflare's Turnstile script, and
// the owner's checkout opened on a 79 ₪ PDF order. Shared by gift-voucher.spec.js and gift-voucher-dialog.spec.js. The
// e2e server has no Multipass credentials; the server half is tested in tests/unit/gift-voucher-flow.test.js.
import { expect } from '@playwright/test';
import { openCheckout } from './checkout.js';

export const PRICE = 79;
export const PRICING = {
  store: { now: PRICE, was: PRICE },
  sale: { on: false },
  versions: {
    pdf: { enabled: true, price: PRICE },
    pickup: { enabled: false, price: 199 },
    delivery: { enabled: false, price: 199 },
    custom: { enabled: false, price: 599 },
  },
  delivery_fee: 0,
};
export const COPY = {
  error_invalid: 'מספר השובר לא תקין. מקלידים ספרות בלבד',
  error_refused: 'לא הצלחנו לאמת את השובר. בדקו את המספר ונסו שוב',
  error_unavailable: 'בדיקת השוברים לא זמינה כרגע. נסו שוב בעוד רגע',
  error_amount: 'הסכום למימוש לא יכול להיות גבוה מהיתרה בשובר',
  error_duplicate: 'השובר הזה כבר נוסף להזמנה',
  blocked: 'יותר מדי ניסיונות, נסו שוב בעוד כמה דקות',
  balance_note: 'יתרה בשובר: {balance} ₪',
  balance_changed: 'היתרה באחד השוברים השתנתה, אז עדכנו את הסכום. בדקו ולחצו שוב לתשלום',
  short: 'לא כל הסכום ירד מהשובר',
  error_captcha: 'לא הצלחנו לוודא שאתם לא רובוט. חכו רגע ונסו שוב',
  already_held: 'השובר כבר בהזמנה עם {amount} ₪. כדי לשנות את הסכום, הסירו אותו והוסיפו מחדש',
  title_check: 'לא הצלחנו לבדוק את השובר',
  title_add: 'לא הצלחנו לממש את השובר',
  error_company: 'השובר הזה לא של BUYME, ולכן אי אפשר לממש אותו כאן',
};
// The server's "already on the order" text, as heldText fills it.
export const heldText = (amount) => COPY.already_held.replace('{amount}', String(amount));
// Cloudflare's documented always-pass test site key.
export const SITE_KEY = '1x00000000000000000000AA';
export const TURNSTILE_JS = 'https://challenges.cloudflare.com/turnstile/v0/api.js*';

// A stand-in for Cloudflare's Turnstile script: a 300px widget (its real
// "flexible" minimum) that hands out tok-1, tok-2, … — one after render, one after
// every reset — and records what the page asked of it in window.__ts.
const FAKE_TURNSTILE = `
  window.turnstile = {
    render(el, opts) {
      const ts = (window.__ts = { opts: { ...opts, callback: undefined }, n: 0, resets: 0 });
      ts.give = () => setTimeout(() => opts.callback('tok-' + ++ts.n), 30);
      const w = document.createElement('div');
      w.style.cssText = 'width:300px;height:65px;border:1px solid #ccc';
      w.dataset.testid = 'fake-turnstile';
      el.appendChild(w);
      ts.give();
      return 'w1';
    },
    reset() {
      window.__ts.resets++;
      window.__ts.give();
    },
  };`;
async function fakeTurnstile(page) {
  const loads = [];
  await page.route(TURNSTILE_JS, (route) => {
    loads.push(route.request().url());
    return route.fulfill({ contentType: 'text/javascript', body: FAKE_TURNSTILE });
  });
  return loads;
}

export async function makeParty(request) {
  const r = await request.post('/api/collections', { data: { honoree_name: 'נועה' } });
  expect(r.ok()).toBe(true);
  return r.json();
}

// A fake of the voucher routes: balances by code, the holds the page has added.
// `foreign`: codes of another Multipass company, refused as the server refuses them (error 'company').
export async function fakeGift(
  page,
  { balances = {}, refuse = {}, foreign = [], enabled = true } = {}
) {
  const state = {
    holds: [],
    seq: 0,
    payInit: [],
    blocked: false,
    tokens: [],
    captchaFails: false,
    codes: {},
  };
  state.scriptLoads = await fakeTurnstile(page);
  await page.route('**/api/collections/*/gift/*', async (route) => {
    const op = route.request().url().split('/gift/')[1];
    const body = route.request().postDataJSON() || {};
    const json = (status, data) => route.fulfill({ status, json: data });
    if (op === 'list') {
      if (!enabled) return json(200, { enabled: false });
      return json(200, {
        enabled: true,
        copy: COPY,
        gift: state.holds,
        turnstile_site_key: SITE_KEY,
      });
    }
    if (op === 'remove') {
      state.holds = state.holds.filter((h) => h.id !== body.id);
      return json(200, { gift: state.holds });
    }
    if (state.blocked) return json(429, { error: 'blocked', message: COPY.blocked });
    // check and add each need a token, as the server does.
    state.tokens.push(body.turnstile_token);
    if (!body.turnstile_token || state.captchaFails)
      return json(403, { error: 'captcha', message: COPY.error_captcha });
    // Multipass's own words, as the server passes them on.
    if (refuse[body.code]) return json(400, { error: 'refused', message: refuse[body.code] });
    if (foreign.includes(body.code))
      return json(400, { error: 'company', message: COPY.error_company });
    const balance = balances[body.code];
    if (balance == null) return json(400, { error: 'refused', message: COPY.error_refused });
    // A voucher already on the order (matched on the code, as the server's store does).
    const held = state.holds.find((h) => state.codes[h.id] === body.code);
    if (op === 'check') {
      if (held) return json(200, { balance, held: held.amount, message: heldText(held.amount) });
      return json(200, { balance });
    }
    if (op === 'add') {
      if (body.amount > balance) return json(400, { error: 'amount', message: COPY.error_amount });
      if (held)
        return json(400, { error: 'duplicate', held: held.amount, message: heldText(held.amount) });
      const id = 'h' + ++state.seq;
      state.codes[id] = body.code;
      state.holds.push({
        id,
        last4: body.code.slice(-4),
        amount: body.amount,
        balance,
      });
      return json(200, { gift: state.holds });
    }
    return json(404, {});
  });
  return state;
}

export async function openOwnerCheckout(page, request) {
  await page.route('**/api/pricing', (r) => r.fulfill({ json: PRICING }));
  await page.route('**/api/collections/*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const body = await (await route.fetch()).json();
    body.card_enabled = true;
    return route.fulfill({ json: body });
  });
  const { id, owner_token: k } = await makeParty(request);
  await page.goto(`/collect.html?c=${id}&k=${k}`);
  await openCheckout(page);
  await expect(page.locator('#payTotal')).toHaveText(String(PRICE));
}
