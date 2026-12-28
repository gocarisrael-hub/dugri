// A failed "בדיקת יתרה" or "מימוש" opens a dialog (site/collect.html #giftDialog, js/gift-voucher.js fail()): a title
// saying which step failed, the message (Multipass's own words, or the owner's text), and "הבנתי". Focus moves into it,
// Esc and the button close it, and focus goes back to the code field. Successes stay inline. Both looks, at 320px, and on
// WebKit (playwright.config.js WEBKIT_SPECS): it measures that nothing in the dialog is cut.
import { test, expect } from '@playwright/test';
import { previewRedesign } from './helpers/redesign.js';
import { COPY, fakeGift, heldText, openOwnerCheckout } from './helpers/gift-voucher.js';

// BUYME's inactive test card (ResultId 34) and the words Multipass sends with it, as the server passes them on.
const INACTIVE = '111863716278';
const INACTIVE_TEXT = 'כרטיס לא פעיל';
// A test card of another Multipass company (CompanyId 1321): BUYME vouchers only, so the server refuses it at the check.
const FOREIGN = '141979618646';

async function expectDialog(page, title, text) {
  const dialog = page.getByTestId('gift-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('gift-dialog-title')).toHaveText(title);
  await expect(page.getByTestId('gift-dialog-text')).toHaveText(text);
  await expect(page.getByTestId('gift-dialog-ok')).toBeFocused();
  // Nothing cut: every box's content fits it, and the card lies inside the screen.
  const cut = await dialog.evaluate((d) => {
    const out = [];
    const vw = document.documentElement.clientWidth;
    for (const el of [d, ...d.querySelectorAll('*')]) {
      if (el.scrollWidth > el.clientWidth + 0.5)
        out.push(`${el.id || el.className}: ${el.scrollWidth} > ${el.clientWidth}`);
      const r = el.getBoundingClientRect();
      if (r.left < -0.5 || r.right > vw + 0.5) out.push(`${el.id || el.className}: off screen`);
    }
    return out;
  });
  expect(cut).toEqual([]);
}

async function expectClosedToCode(page) {
  await expect(page.getByTestId('gift-dialog')).toBeHidden();
  await expect(page.getByTestId('gift-code')).toBeFocused();
}

for (const mode of ['live', 'redesign']) {
  test.describe(mode, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 700 });
      if (mode === 'redesign') await previewRedesign(page);
    });

    test("a refused check: Multipass's own words in the dialog; Esc closes it", async ({
      page,
      request,
    }) => {
      await fakeGift(page, { refuse: { [INACTIVE]: INACTIVE_TEXT } });
      await openOwnerCheckout(page, request);
      await page.getByTestId('gift-toggle').click();
      await page.getByTestId('gift-code').fill(INACTIVE);
      await page.getByTestId('gift-check').click();
      await expectDialog(page, COPY.title_check, INACTIVE_TEXT);
      // Said inline too.
      await expect(page.getByTestId('gift-msg')).toHaveText(INACTIVE_TEXT);
      await page.keyboard.press('Escape');
      await expectClosedToCode(page);
    });

    test('a voucher of another company (not BUYME): the dialog says it cannot be used here, and no amount is offered', async ({
      page,
      request,
    }) => {
      const state = await fakeGift(page, { foreign: [FOREIGN] });
      await openOwnerCheckout(page, request);
      await page.getByTestId('gift-toggle').click();
      await page.getByTestId('gift-code').fill(FOREIGN);
      await page.getByTestId('gift-check').click();
      await expectDialog(page, COPY.title_check, COPY.error_company);
      await expect(page.getByTestId('gift-msg')).toHaveText(COPY.error_company);
      await page.getByTestId('gift-dialog-ok').click();
      await expectClosedToCode(page);
      await expect(page.getByTestId('gift-amount')).toBeHidden();
      expect(state.holds).toEqual([]);
    });

    test('a captcha that fails: the dialog says so; "הבנתי" closes it', async ({
      page,
      request,
    }) => {
      const state = await fakeGift(page, { balances: { 123: 40 } });
      state.captchaFails = true;
      await openOwnerCheckout(page, request);
      await page.getByTestId('gift-toggle').click();
      await page.getByTestId('gift-code').fill('123');
      await page.getByTestId('gift-check').click();
      await expectDialog(page, COPY.title_check, COPY.error_captcha);
      await page.getByTestId('gift-dialog-ok').click();
      await expectClosedToCode(page);
    });

    test('a voucher already on the order: checked again it says so inline with no amount offered; redeemed again, the dialog', async ({
      page,
      request,
    }) => {
      const state = await fakeGift(page, { balances: { 101614724667: 122.96 } });
      await openOwnerCheckout(page, request);
      await page.getByTestId('gift-toggle').click();
      await page.getByTestId('gift-code').fill('101614724667');
      await page.getByTestId('gift-check').click();
      // A success: inline, no dialog.
      await expect(page.getByTestId('gift-msg')).toHaveText('יתרה בשובר: 122.96 ₪');
      await expect(page.getByTestId('gift-dialog')).toBeHidden();
      await page.getByTestId('gift-amount').fill('20');
      await page.getByTestId('gift-add').click();
      await expect(page.getByTestId('gift-item')).toHaveCount(1);

      // The same code checked again: the full balance (nothing is taken until paying), how much is on the order, and
      // no amount to redeem.
      await page.getByTestId('gift-more').click();
      await page.getByTestId('gift-code').fill('101614724667');
      await page.getByTestId('gift-check').click();
      await expect(page.getByTestId('gift-msg')).toHaveText(
        'יתרה בשובר: 122.96 ₪. ' + heldText(20)
      );
      await expect(page.getByTestId('gift-amount')).toBeHidden();
      await expect(page.getByTestId('gift-dialog')).toBeHidden();

      // Redeemed again from a balance read before it was on the order (say, in another tab): the dialog, with the amount.
      await page.getByTestId('gift-code').fill('101614724667');
      const id = state.holds[0].id;
      state.holds = [];
      await page.getByTestId('gift-check').click();
      await expect(page.getByTestId('gift-amount')).toBeVisible();
      state.holds = [{ id, last4: '4667', amount: 20, balance: 122.96 }];
      await page.getByTestId('gift-amount').fill('122.96');
      await page.getByTestId('gift-add').click();
      await expectDialog(page, COPY.title_add, heldText(20));
      await page.getByTestId('gift-dialog-ok').click();
      await expectClosedToCode(page);
      await expect(page.getByTestId('gift-amount')).toBeHidden();
    });
  });
}
