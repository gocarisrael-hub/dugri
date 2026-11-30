// BUYME gift vouchers on the checkout (site/js/gift-voucher.js), the three states the spec draws: closed, open (code
// → balance → amount → "מימוש"), and the vouchers added with the "שובר מתנה" and "נשאר לתשלום באשראי" lines. The
// voucher routes and pay/init are answered in the browser: the e2e server has no Multipass credentials, and the server
// half (holds, redemption after payment, the guessing block) is tested in tests/unit/gift-voucher-flow.test.js.
import { test, expect } from '@playwright/test';
import { openCheckout } from './helpers/checkout.js';
import { previewRedesign } from './helpers/redesign.js';

const PRICE = 79;
const PRICING = {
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
const COPY = {
  error_invalid: 'מספר השובר לא תקין. מקלידים ספרות בלבד',
  error_refused: 'לא הצלחנו לאמת את השובר. בדקו את המספר ונסו שוב',
  error_unavailable: 'בדיקת השוברים לא זמינה כרגע. נסו שוב בעוד רגע',
  error_amount: 'הסכום למימוש לא יכול להיות גבוה מהיתרה בשובר',
  error_duplicate: 'השובר הזה כבר נוסף להזמנה',
  blocked: 'יותר מדי ניסיונות, נסו שוב בעוד כמה דקות',
  balance_note: 'יתרה בשובר: {balance} ₪',
  balance_changed: 'היתרה באחד השוברים השתנתה, אז עדכנו את הסכום. בדקו ולחצו שוב לתשלום',
  short: 'לא כל הסכום ירד מהשובר',
};

async function makeParty(request) {
  const r = await request.post('/api/collections', { data: { honoree_name: 'נועה' } });
  expect(r.ok()).toBe(true);
  return r.json();
}

// A fake of the voucher routes: balances by code, the holds the page has added.
async function fakeGift(page, { balances = {}, refuse = {} } = {}) {
  const state = { holds: [], seq: 0, payInit: [], blocked: false };
  await page.route('**/api/collections/*/gift/*', async (route) => {
    const op = route.request().url().split('/gift/')[1];
    const body = route.request().postDataJSON() || {};
    const json = (status, data) => route.fulfill({ status, json: data });
    if (op === 'list') return json(200, { enabled: true, copy: COPY, gift: state.holds });
    if (op === 'remove') {
      state.holds = state.holds.filter((h) => h.id !== body.id);
      return json(200, { gift: state.holds });
    }
    if (state.blocked) return json(429, { error: 'blocked', message: COPY.blocked });
    if (refuse[body.code]) return json(400, { error: 'refused', message: COPY.error_refused });
    const balance = balances[body.code];
    if (balance == null) return json(400, { error: 'refused', message: COPY.error_refused });
    if (op === 'check') return json(200, { balance });
    if (op === 'add') {
      if (body.amount > balance) return json(400, { error: 'amount', message: COPY.error_amount });
      state.holds.push({
        id: 'h' + ++state.seq,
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

async function openOwnerCheckout(page, request) {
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

for (const mode of ['live', 'redesign']) {
  test(`${mode}: closed, open, added — and the lines under the total`, async ({
    page,
    request,
  }) => {
    if (mode === 'redesign') await previewRedesign(page);
    await fakeGift(page, { balances: { 101614724667: 50 } });
    await openOwnerCheckout(page, request);

    // 1. Closed: one row with the BUYME tag, no field yet.
    const toggle = page.getByTestId('gift-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toContainText('יש לכם שובר מתנה?');
    await expect(toggle).toContainText('BUYME');
    await expect(page.getByTestId('gift-code')).toBeHidden();

    // 2. Open: digits only, no expiry field.
    await toggle.click();
    const code = page.getByTestId('gift-code');
    await expect(code).toBeVisible();
    await expect(code).toHaveAttribute('inputmode', 'numeric');
    await expect(code).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('#giftBox input')).toHaveCount(2); // code + amount; nothing for an expiry

    await code.fill('1016-1472 4667');
    await page.getByTestId('gift-check').click();
    await expect(page.getByTestId('gift-msg')).toHaveText('יתרה בשובר: 50 ₪');
    // The lower of the balance and what is due.
    await expect(page.getByTestId('gift-amount')).toHaveValue('50');

    // 3. Added: last four digits, the amount, a remove button; the summary lines.
    await page.getByTestId('gift-add').click();
    const item = page.getByTestId('gift-item');
    await expect(item).toHaveCount(1);
    await expect(item).toContainText('4667');
    await expect(item).not.toContainText('101614724667');
    await expect(item).toContainText('50 ₪');
    await expect(page.getByTestId('gift-summary')).toBeVisible();
    await expect(page.getByTestId('gift-summary')).toContainText('שובר מתנה');
    await expect(page.getByTestId('gift-remainder')).toHaveText(String(PRICE - 50));
    await expect(page.locator('#cardPayBtn')).not.toHaveText('אישור הזמנה');
    await expect(page.getByTestId('gift-more')).toBeVisible();
  });
}

test('a refused voucher, a code with letters, and an amount above the balance each say so', async ({
  page,
  request,
}) => {
  await fakeGift(page, { balances: { 222: 30 } });
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();

  await page.getByTestId('gift-code').fill('12ab');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_invalid);

  await page.getByTestId('gift-code').fill('999');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_refused);

  await page.getByTestId('gift-code').fill('222');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-amount').fill('31');
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_amount);
  await expect(page.getByTestId('gift-item')).toHaveCount(0);
});

test('removing a voucher takes its lines away', async ({ page, request }) => {
  await fakeGift(page, { balances: { 333: 20 } });
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill('333');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-summary')).toBeVisible();
  await page.getByTestId('gift-remove').click();
  await expect(page.getByTestId('gift-item')).toHaveCount(0);
  await expect(page.getByTestId('gift-summary')).toBeHidden();
});

test('after too many failures the box says to wait', async ({ page, request }) => {
  const state = await fakeGift(page);
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  state.blocked = true;
  await page.getByTestId('gift-code').fill('444');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.blocked);
});

test('vouchers that cover everything: "אישור הזמנה", no card window, the success page', async ({
  page,
  request,
}) => {
  await fakeGift(page, { balances: { 555: 200, 666: 30 } });
  // The provider's page, should anything try to open it.
  let opened = false;
  await page.route('https://pay.provider.example/**', (route) => {
    opened = true;
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>card</title>' });
  });
  await page.route('**/api/collections/*/pay/init', (route) =>
    route.fulfill({ json: { paid: true, gift: true, total: 0 } })
  );
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  // Two vouchers: the first leaves 49 ₪, the second's default is capped at what is left.
  await page.getByTestId('gift-code').fill('666');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-add').click();
  await page.getByTestId('gift-more').click();
  await page.getByTestId('gift-code').fill('555');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-amount')).toHaveValue(String(PRICE - 30));
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-item')).toHaveCount(2);
  await expect(page.getByTestId('gift-remainder')).toHaveText('0');
  await expect(page.locator('#cardPayBtn')).toHaveText('אישור הזמנה');

  // Removing a voucher that was needed gives the button its card label back.
  await page.getByTestId('gift-remove').last().click();
  await expect(page.locator('#cardPayBtn')).not.toHaveText('אישור הזמנה');
  await expect(page.locator('#cardPayBtn')).toContainText('כרטיס אשראי');
  await page.getByTestId('gift-more').click();
  await page.getByTestId('gift-code').fill('555');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-add').click();
  await expect(page.locator('#cardPayBtn')).toHaveText('אישור הזמנה');

  await page.locator('#cardPayBtn').click();
  await page.waitForURL(/pay-success\.html/);
  expect(opened).toBe(false);
});

test('part voucher, part card: the card window opens on the remainder', async ({
  page,
  request,
}) => {
  await fakeGift(page, { balances: { 777: 30 } });
  const sent = [];
  await page.route('https://pay.provider.example/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>card</title>' })
  );
  await page.route('**/api/collections/*/pay/init', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        url: 'https://pay.provider.example/iframe?sum=49',
        total: PRICE,
        charged: PRICE - 30,
      },
    });
  });
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill('777');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-remainder')).toHaveText(String(PRICE - 30));
  await page.locator('#cardPayBtn').click();
  await expect(page.locator('#payModal')).toBeVisible();
  await expect(page.locator('#payFrame')).toHaveAttribute('src', /pay\.provider\.example/);
  // The page never sends a voucher code or amount to pay/init: the server prices from its own holds.
  expect(JSON.stringify(sent[0])).not.toContain('777');
});

test('a balance that moved before paying: the message, the new amount, no card window', async ({
  page,
  request,
}) => {
  await fakeGift(page, { balances: { 888: 40 } });
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill('888');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-add').click();
  await page.route('**/api/collections/*/pay/init', (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: 'gift_changed',
        message: COPY.balance_changed,
        gift: [{ id: 'h1', last4: '0888', amount: 25, balance: 25 }],
      },
    })
  );
  await page.locator('#cardPayBtn').click();
  await expect(page.locator('#payErr')).toHaveText(COPY.balance_changed);
  await expect(page.getByTestId('gift-item')).toContainText('25 ₪');
  await expect(page.getByTestId('gift-remainder')).toHaveText(String(PRICE - 25));
  await expect(page.locator('#payModal')).toBeHidden();
});

// The total re-renders on every copy change; the voucher box must not rewrite the
// pay button each time (that would wipe anything else inside it).
test('with no voucher covering the order, the pay button is left alone', async ({
  page,
  request,
}) => {
  await fakeGift(page, { balances: { 999: 10 } });
  await openOwnerCheckout(page, request);
  await page.locator('#cardPayBtn').evaluate((b) => {
    const mark = document.createElement('span');
    mark.id = 'btnMark';
    b.appendChild(mark);
  });
  await page.getByTestId('qty-plus').click();
  await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill('999');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-summary')).toBeVisible();
  await expect(page.locator('#cardPayBtn #btnMark')).toHaveCount(1);
});
