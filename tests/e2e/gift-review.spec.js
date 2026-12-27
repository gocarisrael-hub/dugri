// BUYME's reviewer key (GIFT_REVIEW_KEY, site/admin-review.html): the orders page
// sends her to her own page, which lists only the orders the owner marked, with
// their payment and the real voucher section (cancel / credit), and none of the
// buyer's details. The server half (every admin route walked with her key) is
// tests/unit/gift-review-key.test.js.
import { test, expect } from '@playwright/test';

const OWNER = 'dugri-admin';
const REVIEW = 'dugri-review';
const uniq = (p) => `${p}-${Math.random().toString(36).slice(2, 10)}`;

const REC = {
  last4: '4667',
  requested: 79,
  approved: 79,
  mltp_tx_id: '3639770',
  pos_tran_id: 'DG-1-abc123-1-1',
  company_id: 1006,
  status: 'redeemed',
  redeemed_at: '2026-12-01T10:00:00.000Z',
  cancelled_at: null,
  refunds: [],
};

async function seed(request, name, { mark }) {
  const create = await request.post('/api/collections', {
    data: { honoree_name: name, email: 'review-buyer@example.com', phone: '0527654321' },
  });
  const { id, owner_token } = await create.json();
  await request.post(`/api/collections/${id}/order`, { data: { owner_token, version: 'pickup' } });
  if (mark) {
    const r = await request.patch(`/api/admin/collections/${id}?key=${OWNER}`, {
      data: { gift_review: true },
    });
    expect(r.ok()).toBe(true);
  }
  return id;
}

// The orders have no real redemption in E2E: add one to the list as the server
// would send it, for the ids given.
async function withVoucher(page, ids) {
  await page.route('**/api/admin/collections?*', async (route) => {
    const body = await (await route.fetch()).json();
    for (const c of body.collections || []) {
      if (ids.includes(c.id) && c.order) {
        Object.assign(c.order, {
          paid: true,
          paid_method: 'gift',
          charged_total: 0,
          gift_vouchers: [{ ...REC }],
        });
      }
    }
    return route.fulfill({ json: body });
  });
}

test('the orders page sends her to the marked orders, and she cancels a voucher there', async ({
  page,
  request,
}) => {
  const marked = await seed(request, uniq('נבדקת'), { mark: true });
  const other = await seed(request, uniq('לא-נבדקת'), { mark: false });
  await withVoucher(page, [marked, other]);
  const sent = [];
  await page.route('**/api/admin/collections/*/gift/0/cancel*', (route) => {
    sent.push(route.request().url());
    return route.fulfill({
      json: { record: { ...REC, status: 'cancelled', cancel_method: 'delete' } },
    });
  });

  await page.goto(`/admin.html?key=${REVIEW}`);
  await expect(page).toHaveURL(/admin-review\.html\?key=dugri-review/);

  const order = page.locator(`[data-testid="review-order"][data-id="${marked}"]`);
  await expect(order).toBeVisible();
  await expect(page.locator(`[data-testid="review-order"][data-id="${other}"]`)).toHaveCount(0);
  await expect(order.getByTestId('review-pay')).toContainText('שולם בשוברים: 79 ₪');
  const rec = order.getByTestId('gift-rec');
  await expect(rec).toContainText('4667');
  await expect(rec).toContainText('מומש');

  // None of the buyer's details reach the page.
  const text = await page.locator('body').innerText();
  for (const pii of ['review-buyer@example.com', '0527654321', 'נבדקת']) {
    expect(text).not.toContain(pii);
  }

  await rec.getByRole('button', { name: 'ביטול שובר' }).click();
  await expect(order.getByTestId('gift-rec')).toContainText('בוטל');
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(`/api/admin/collections/${marked}/gift/0/cancel`);

  // It fits a phone: nothing wider than the screen.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test('any other admin page sends her to the same place', async ({ page }) => {
  await page.goto(`/admin-pricing.html?key=${REVIEW}`);
  await expect(page).toHaveURL(/admin-review\.html/);
});

test('with nothing marked for her, the page says so', async ({ page }) => {
  await page.route('**/api/admin/collections?*', (route) =>
    route.fulfill({ json: { collections: [] } })
  );
  await page.goto(`/admin-review.html?key=${REVIEW}`);
  await expect(page.getByTestId('review-empty')).toBeVisible();
});

test('a wrong key is told so, not shown an empty list', async ({ page }) => {
  await page.goto('/admin-review.html?key=wrong');
  await expect(page.getByTestId('review-error')).toContainText('המפתח לא תקין');
});
