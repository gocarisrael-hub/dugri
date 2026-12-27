// BUYME gift vouchers on the checkout (site/js/gift-voucher.js), the three states the spec draws: closed, open (code
// → balance → amount → "מימוש"), and the vouchers added with the "שובר מתנה" and "נשאר לתשלום באשראי" lines. The
// voucher routes and pay/init are answered in the browser: the e2e server has no Multipass credentials, and the server
// half (holds, redemption after payment, the guessing block) is tested in tests/unit/gift-voucher-flow.test.js.
import { test, expect } from '@playwright/test';
import { previewRedesign } from './helpers/redesign.js';

import {
  PRICE,
  COPY,
  SITE_KEY,
  fakeGift,
  openOwnerCheckout,
  TURNSTILE_JS,
} from './helpers/gift-voucher.js';

for (const mode of ['live', 'redesign']) {
  test(`${mode}: closed, open, added — and the lines under the total`, async ({
    page,
    request,
  }) => {
    if (mode === 'redesign') await previewRedesign(page);
    await fakeGift(page, { balances: { 101614724667: 50 } });
    await openOwnerCheckout(page, request);

    // 1. Closed: one row with BUYME's logo, no field yet.
    const toggle = page.getByTestId('gift-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toContainText('יש לכם שובר מתנה?');
    await expect(toggle.getByRole('img', { name: 'BUYME' })).toBeVisible();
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

  // Each failure opens the dialog (tests/e2e/gift-voucher-dialog.spec.js) and is said inline too.
  const ok = async (title) => {
    await expect(page.getByTestId('gift-dialog-title')).toHaveText(title);
    await page.getByTestId('gift-dialog-ok').click();
    await expect(page.getByTestId('gift-dialog')).toBeHidden();
  };
  await page.getByTestId('gift-code').fill('12ab');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_invalid);
  await ok(COPY.title_check);

  await page.getByTestId('gift-code').fill('999');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_refused);
  await ok(COPY.title_check);

  await page.getByTestId('gift-code').fill('222');
  await page.getByTestId('gift-check').click();
  await page.getByTestId('gift-amount').fill('31');
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_amount);
  await ok(COPY.title_add);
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

// BUYME: a captcha on every voucher check (Cloudflare Turnstile).
test('every check carries a fresh captcha token, and the widget is reset after each', async ({
  page,
  request,
}) => {
  const state = await fakeGift(page, { balances: { 777: 40 } });
  await openOwnerCheckout(page, request);
  // Not loaded until the box is opened.
  expect(state.scriptLoads).toHaveLength(0);
  await page.getByTestId('gift-toggle').click();
  await expect(page.getByTestId('fake-turnstile')).toBeVisible();
  expect(state.scriptLoads).toHaveLength(1);
  expect(state.scriptLoads[0]).toContain('render=explicit');
  const opts = await page.evaluate(() => window.__ts.opts);
  expect(opts).toMatchObject({ sitekey: SITE_KEY, language: 'he' });

  await page.getByTestId('gift-code').fill('777');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText('יתרה בשובר: 40 ₪');
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-item')).toHaveCount(1);
  // "מימוש" re-reads the balance, so it needs its own token: never the same one twice.
  expect(state.tokens).toEqual(['tok-1', 'tok-2']);
  expect(await page.evaluate(() => window.__ts.resets)).toBe(2);
});

test('the widget fits inside the voucher box (RTL, and on a phone)', async ({ page, request }) => {
  await fakeGift(page);
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  const widget = await page.getByTestId('fake-turnstile').boundingBox();
  const box = await page.getByTestId('gift-box').boundingBox();
  const vw = page.viewportSize().width;
  expect(widget.x).toBeGreaterThanOrEqual(box.x - 1);
  expect(widget.x + widget.width).toBeLessThanOrEqual(Math.min(box.x + box.width, vw) + 1);
});

test('a refused captcha shows the owner message and asks Multipass nothing', async ({
  page,
  request,
}) => {
  const state = await fakeGift(page, { balances: { 888: 40 } });
  state.captchaFails = true;
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill('888');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_captcha);
  await expect(page.getByTestId('gift-amount')).toBeHidden();
  // A new token is on its way for the next try.
  await expect.poll(() => page.evaluate(() => window.__ts.resets)).toBe(1);
});

test('with the box off, the captcha script never loads', async ({ page, request }) => {
  const state = await fakeGift(page, { enabled: false });
  await openOwnerCheckout(page, request);
  await expect(page.getByTestId('gift-box')).toBeHidden();
  expect(state.scriptLoads).toHaveLength(0);
});

test("a voucher Multipass refuses shows Multipass's own words", async ({ page, request }) => {
  await fakeGift(page, { refuse: { 999: 'כרטיס לא מאוקטב' } });
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill('999');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText('כרטיס לא מאוקטב');
});

// The real Cloudflare script with Cloudflare's always-pass TEST site key, which
// hands out the dummy token XXXX.DUMMY.TOKEN.XXXX. Chromium only: it is the one
// test here that needs the network, and once is enough to prove the real widget
// renders in the box and its token reaches the request.
test('the real Turnstile widget, with the test site key, sends its token', async ({
  page,
  request,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the network test runs once, in Chromium');
  const state = await fakeGift(page, { balances: { 123: 40 } });
  await page.unroute(TURNSTILE_JS);
  await openOwnerCheckout(page, request);
  await page.getByTestId('gift-toggle').click();
  // The widget's iframe sits in a closed shadow root; its token lands in this input.
  await expect(page.locator('#giftCaptcha input[name="cf-turnstile-response"]')).toHaveValue(
    'XXXX.DUMMY.TOKEN.XXXX',
    { timeout: 20000 }
  );
  await page.getByTestId('gift-code').fill('123');
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-msg')).toHaveText('יתרה בשובר: 40 ₪', { timeout: 25000 });
  expect(state.tokens).toEqual(['XXXX.DUMMY.TOKEN.XXXX']);
});
