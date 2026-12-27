// The checkout's total once BUYME vouchers are on the order (site/collect.html #payTotalRow / #giftSummary / #giftDue,
// js/gift-voucher.js render()). The owner saw "לתשלום: 239 ₪" stay put above "שובר מתנה −239 ₪" and "נשאר לתשלום באשראי
// 0 ₪" (2026-12-27). With a voucher it now reads top to bottom as a calculation: "סה״כ הזמנה", the voucher, and the big
// "לתשלום:" last, with what the card is charged; fully covered, no "secure card payment" line. With none, as before.
// Both looks, at 320px, and on WebKit (playwright.config.js WEBKIT_SPECS): it measures order and clipping.
import { test, expect } from '@playwright/test';
import { previewRedesign } from './helpers/redesign.js';
import { PRICE, fakeGift, openOwnerCheckout } from './helpers/gift-voucher.js';

async function redeem(page, code, amount) {
  if (await page.getByTestId('gift-more').isVisible()) await page.getByTestId('gift-more').click();
  else if (!(await page.getByTestId('gift-code').isVisible()))
    await page.getByTestId('gift-toggle').click();
  await page.getByTestId('gift-code').fill(code);
  await page.getByTestId('gift-check').click();
  await expect(page.getByTestId('gift-amount')).toBeVisible();
  await page.getByTestId('gift-amount').fill(String(amount));
  await page.getByTestId('gift-add').click();
  await expect(page.getByTestId('gift-amount')).toBeHidden();
}

// The calculation's lines, top to bottom, as the buyer reads them, with nothing in them cut.
async function lines(page) {
  return page.evaluate(() => {
    const vis = (el) => el && el.getClientRects().length > 0;
    const rows = [
      ['total', document.getElementById('payTotalRow')],
      ...[...document.querySelectorAll('#giftSummary > div')].map((d) => ['gift', d]),
      ['due', document.getElementById('giftDue')],
      ['trust', document.getElementById('payTrust')],
    ].filter(([, el]) => vis(el));
    const vw = document.documentElement.clientWidth;
    const cut = [];
    for (const [name, el] of rows)
      for (const n of [el, ...el.querySelectorAll('*')]) {
        const r = n.getBoundingClientRect();
        if (n.scrollWidth > n.clientWidth + 0.5) cut.push(`${name}: content wider than its box`);
        if (r.width && (r.left < -0.5 || r.right > vw + 0.5)) cut.push(`${name}: off screen`);
      }
    rows.sort((a, b) => a[1].getBoundingClientRect().top - b[1].getBoundingClientRect().top);
    return {
      order: rows.map(([n]) => n),
      text: rows.map(([, el]) => el.innerText.replace(/\s+/g, ' ').trim()),
      cut,
    };
  });
}

for (const mode of ['live', 'redesign']) {
  test.describe(mode, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      if (mode === 'redesign') await previewRedesign(page);
    });

    test('no voucher: the total as it was', async ({ page, request }) => {
      await fakeGift(page);
      await openOwnerCheckout(page, request);
      const l = await lines(page);
      expect(l.order).toEqual(['total', 'trust']);
      expect(l.text[0]).toBe(`לתשלום: ${PRICE} ₪`);
      await expect(page.getByTestId('gift-due')).toBeHidden();
      await expect(page.getByTestId('pay-bar-amount')).toHaveText(`${PRICE} ₪`);
      expect(l.cut).toEqual([]);
    });

    test('part covered: order total, voucher, then the big line with the card part; the secure line stays', async ({
      page,
      request,
    }) => {
      await fakeGift(page, { balances: { 101614724667: 30 } });
      await openOwnerCheckout(page, request);
      await redeem(page, '101614724667', 30);
      const l = await lines(page);
      expect(l.order).toEqual(['total', 'gift', 'due', 'trust']);
      expect(l.text.slice(0, 3)).toEqual([
        `סה״כ הזמנה ${PRICE} ₪`,
        'שובר מתנה −30 ₪',
        `לתשלום: ${PRICE - 30} ₪`,
      ]);
      // The big line is the big one.
      const size = (id) =>
        page.locator(id).evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(await size('#giftDue')).toBeGreaterThan(await size('#payTotalRow'));
      // The order total lines up with the voucher line under it: one column of figures.
      const edges = (id) =>
        page.locator(id).evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [Math.round(r.left), Math.round(r.right)];
        });
      expect(await edges('#payTotalRow')).toEqual(await edges('#giftSummary'));
      // The bar quotes what the card is charged.
      await expect(page.getByTestId('pay-bar-amount')).toHaveText(`${PRICE - 30} ₪`);
      expect(l.cut).toEqual([]);
    });

    test('fully covered: the big line says 0 and there is no card line', async ({
      page,
      request,
    }) => {
      await fakeGift(page, { balances: { 101614724667: 50, 111111118646: 116.04 } });
      await openOwnerCheckout(page, request);
      await redeem(page, '101614724667', 50);
      await redeem(page, '111111118646', PRICE - 50);
      const l = await lines(page);
      expect(l.order).toEqual(['total', 'gift', 'due']);
      expect(l.text).toEqual([`סה״כ הזמנה ${PRICE} ₪`, `שובר מתנה −${PRICE} ₪`, 'לתשלום: 0 ₪']);
      await expect(page.locator('#payTrust')).toBeHidden();
      await expect(page.locator('#cardPayBtn')).toHaveText('אישור הזמנה');
      await expect(page.getByTestId('pay-bar-amount')).toHaveText('0 ₪');
      expect(l.cut).toEqual([]);

      // Take one off: the card is back, and so is its line.
      await page.getByTestId('gift-remove').last().click();
      await expect(page.locator('#payTrust')).toBeVisible();
      await expect(page.getByTestId('gift-due')).toHaveText(`לתשלום: ${PRICE - 50} ₪`);
    });

    test('coupon and voucher: the coupon first, the voucher off what is left', async ({
      page,
      request,
    }) => {
      await fakeGift(page, { balances: { 101614724667: 30 } });
      await page.route('**/api/collections/*/coupon/validate', (r) =>
        r.fulfill({ json: { valid: true, discount_pct: 20 } })
      );
      await openOwnerCheckout(page, request);
      if (await page.getByTestId('coupon-toggle').isVisible())
        await page.getByTestId('coupon-toggle').click();
      await page.fill('#couponInput', 'TWENTY');
      await page.click('#couponApplyBtn');
      const after = Math.round(PRICE * 0.8); // 63, as pay/init prices it
      await expect(page.locator('#payTotal')).toHaveText(String(after));
      await redeem(page, '101614724667', 30);
      const l = await lines(page);
      expect(l.order).toEqual(['total', 'gift', 'due', 'trust']);
      // The total row keeps the struck full price beside the discounted one.
      expect(l.text[0]).toContain(`סה״כ הזמנה ${after} ₪`);
      expect(l.text[0]).toContain(String(PRICE));
      expect(l.text.slice(1, 3)).toEqual(['שובר מתנה −30 ₪', `לתשלום: ${after - 30} ₪`]);
      await expect(page.getByTestId('pay-bar-amount')).toHaveText(`${after - 30} ₪`);
      expect(l.cut).toEqual([]);
    });
  });
}
