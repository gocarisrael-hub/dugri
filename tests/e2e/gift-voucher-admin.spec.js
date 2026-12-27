// BUYME gift vouchers on the owner's side (site/js/gift-voucher-admin.js, site/admin-revenue.html): the vouchers on an
// order in its edit dialog with cancel and credit, the full-number form and why it is needed, the ruling on an
// interrupted redemption, the staff key kept out, and the monthly report. The routes are answered in the browser; the
// server half is tests/unit/gift-voucher-admin.test.js.
import { test, expect } from '@playwright/test';

const KEY = 'dugri-admin';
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

async function seed(request, name) {
  const create = await request.post('/api/collections', {
    data: { honoree_name: name, email: 'gift@example.com', phone: '0521234567' },
  });
  const { id, owner_token } = await create.json();
  await request.post(`/api/collections/${id}/order`, { data: { owner_token, version: 'pickup' } });
  return id;
}

async function withGift(page, name, orderFields) {
  await page.route('**/api/admin/collections*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const body = await (await route.fetch()).json();
    for (const c of body.collections || []) {
      if (c.honoree_name === name && c.order) Object.assign(c.order, orderFields);
    }
    return route.fulfill({ json: body });
  });
}

async function openDialog(page, name, key = KEY) {
  await page.goto(`/admin.html?key=${key}`);
  await page.locator('tr', { hasText: name }).getByRole('button', { name: 'ערוך' }).click();
}

test('the dialog lists each voucher, and a cancel goes back in one click', async ({
  page,
  request,
}) => {
  const name = uniq('שובר');
  await seed(request, name);
  await withGift(page, name, {
    paid: true,
    paid_method: 'gift',
    charged_total: 0,
    gift_vouchers: [{ ...REC }],
  });
  const sent = [];
  await page.route('**/api/admin/collections/*/gift/0/cancel*', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        record: {
          ...REC,
          status: 'cancelled',
          cancelled_at: '2026-12-02T10:00:00Z',
          cancel_method: 'delete',
        },
      },
    });
  });
  await openDialog(page, name);

  const rec = page.getByTestId('gift-rec');
  await expect(page.getByTestId('e-gift')).toBeVisible();
  await expect(rec).toContainText('4667');
  await expect(rec).toContainText('79 ₪');
  await expect(rec).toContainText('מומש');
  await expect(rec).toContainText('3639770');
  await expect(rec).toContainText('1006');

  await rec.getByTestId('gift-cancel').click();
  await expect(rec).toContainText('בוטל');
  await expect(rec.getByTestId('gift-cancel')).toHaveCount(0);
  expect(sent).toEqual([{}]);
});

test('a cancel Multipass refuse asks for the full number, and says why and where to get it', async ({
  page,
  request,
}) => {
  const name = uniq('בלי ביטול');
  await seed(request, name);
  await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
  const sent = [];
  await page.route('**/api/admin/collections/*/gift/0/cancel*', (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    if (!body.code)
      return route.fulfill({ status: 409, json: { error: 'needs_code', remaining: 79 } });
    if (!body.code.endsWith('4667'))
      return route.fulfill({ status: 400, json: { error: 'code_mismatch' } });
    return route.fulfill({
      json: { record: { ...REC, status: 'cancelled', cancel_method: 'credit' } },
    });
  });
  await openDialog(page, name);
  const rec = page.getByTestId('gift-rec');
  await rec.getByTestId('gift-cancel').click();

  const form = rec.getByTestId('gift-code-form');
  await expect(form).toBeVisible();
  await expect(form).toContainText('מספר השובר המלא');
  await expect(form).toContainText('BUYME');
  await expect(form).toContainText('מהלקוח/ה');
  await expect(rec.getByTestId('gift-rec-msg')).toContainText('79 ₪');

  await form.getByTestId('gift-admin-code').fill('101614729999');
  await form.getByTestId('gift-admin-go').click();
  await expect(rec.getByTestId('gift-rec-msg')).toContainText('לא מתאים');

  await form.getByTestId('gift-admin-code').fill('1016-1472 4667');
  await form.getByTestId('gift-admin-go').click();
  await expect(rec).toContainText('בוטל');
  expect(sent.at(-1)).toEqual({ code: '101614724667' });
});

for (const recheck of [true, false]) {
  test(`needs_code ${recheck ? 'after a "did not land" ruling warns' : 'otherwise does not warn'} to recheck the portal`, async ({
    page,
    request,
  }) => {
    const name = uniq('בדיקה חוזרת');
    await seed(request, name);
    await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
    await page.route('**/api/admin/collections/*/gift/0/cancel*', (route) =>
      route.fulfill({ status: 409, json: { error: 'needs_code', remaining: 79, recheck } })
    );
    await openDialog(page, name);
    const rec = page.getByTestId('gift-rec');
    await rec.getByTestId('gift-cancel').click();
    await expect(rec.getByTestId('gift-code-form')).toBeVisible();
    const warn = rec.getByTestId('gift-recheck-warning');
    if (recheck) {
      await expect(warn).toBeVisible();
      await expect(warn).toContainText('פעם שנייה');
      await expect(warn).toContainText('3639770');
    } else {
      await expect(warn).toHaveCount(0);
    }
  });
}

test('a partial credit takes the full number and an amount', async ({ page, request }) => {
  const name = uniq('זיכוי');
  await seed(request, name);
  await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
  let sent = null;
  await page.route('**/api/admin/collections/*/gift/0/credit*', (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({
      json: {
        record: {
          ...REC,
          status: 'partially_refunded',
          refunds: [{ amount: 30, at: '2026-12-02T10:00:00Z' }],
        },
      },
    });
  });
  await openDialog(page, name);
  const rec = page.getByTestId('gift-rec');
  await rec.getByTestId('gift-credit').click();
  const form = rec.getByTestId('gift-code-form');
  await expect(form).toContainText('עד 79 ₪');
  await form.getByTestId('gift-admin-code').fill('101614724667');
  await form.getByTestId('gift-admin-amount').fill('30');
  await form.getByTestId('gift-admin-go').click();
  await expect(rec).toContainText('זוכה חלקית');
  await expect(rec).toContainText('זוכה 30 ₪');
  expect(sent).toEqual({ code: '101614724667', amount: 30 });
});

// BUYME: Multipass may approve less than asked, and its own words are shown.
test('a credit Multipass approves only in part says how much of how much', async ({
  page,
  request,
}) => {
  const name = uniq('זיכוי חלקי');
  await seed(request, name);
  await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
  await page.route('**/api/admin/collections/*/gift/0/credit*', (route) =>
    route.fulfill({
      json: {
        record: {
          ...REC,
          status: 'partially_refunded',
          refunds: [{ amount: 10, at: '2026-12-02T10:00:00Z' }],
        },
        approved: 10,
        requested: 30,
        partial: true,
        message: 'אושר חלקית',
      },
    })
  );
  await openDialog(page, name);
  const rec = page.getByTestId('gift-rec');
  await rec.getByTestId('gift-credit').click();
  const form = rec.getByTestId('gift-code-form');
  await form.getByTestId('gift-admin-code').fill('101614724667');
  await form.getByTestId('gift-admin-amount').fill('30');
  await form.getByTestId('gift-admin-go').click();
  await expect(rec.getByTestId('gift-partial-note')).toHaveText(
    'מולטיפאס זיכו 10 ₪ מתוך 30 ₪ שביקשתם. (אושר חלקית)'
  );
  await expect(rec).toContainText('זוכה 10 ₪');
});

test("a credit Multipass refuses shows Multipass's text", async ({ page, request }) => {
  const name = uniq('זיכוי נדחה');
  await seed(request, name);
  await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
  await page.route('**/api/admin/collections/*/gift/0/credit*', (route) =>
    route.fulfill({ status: 400, json: { error: 'refused', message: 'כרטיס לא מאוקטב' } })
  );
  await openDialog(page, name);
  const rec = page.getByTestId('gift-rec');
  await rec.getByTestId('gift-credit').click();
  const form = rec.getByTestId('gift-code-form');
  await form.getByTestId('gift-admin-code').fill('101614724667');
  await form.getByTestId('gift-admin-amount').fill('30');
  await form.getByTestId('gift-admin-go').click();
  await expect(rec.getByTestId('gift-rec-msg')).toHaveText('מולטיפאס סירבו (כרטיס לא מאוקטב)');
});

// Review #789: a cancel or credit whose answer never came blocks the voucher until
// the owner says whether it landed, so a retry can never refund it twice.
test('an unanswered credit: no buttons, a Multipass check, then her word', async ({
  page,
  request,
}) => {
  const name = uniq('לא ידוע');
  await seed(request, name);
  await withGift(page, name, {
    paid: true,
    gift_vouchers: [
      {
        ...REC,
        ops: [
          { id: 'o1', kind: 'credit', amount: 10, pos_tran_id: 'DG-1-r1-aaa', state: 'unknown' },
        ],
      },
    ],
  });
  const asked = [];
  await page.route('**/api/admin/collections/*/gift/0/op/lookup*', (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({
      json: { suggestion: { known: true, landed: true, approved: 10, mltp_tx_id: '777' } },
    });
  });
  let resolved = null;
  await page.route('**/api/admin/collections/*/gift/0/op/resolve*', (route) => {
    resolved = route.request().postDataJSON();
    return route.fulfill({
      json: {
        record: {
          ...REC,
          status: 'partially_refunded',
          refunds: [{ amount: 10, at: '2026-12-02T10:00:00Z' }],
          ops: [],
        },
      },
    });
  });
  await openDialog(page, name);
  const rec = page.getByTestId('gift-rec');
  await expect(rec.getByTestId('gift-op-unknown')).toBeVisible();
  await expect(rec.getByTestId('gift-cancel')).toHaveCount(0);
  await expect(rec.getByTestId('gift-credit')).toHaveCount(0);
  await expect(rec).toContainText('DG-1-r1-aaa');

  await rec.getByTestId('gift-op-code').fill('101614724667');
  await rec.getByTestId('gift-op-lookup').click();
  await expect(rec.getByTestId('gift-op-amount')).toHaveValue('10');
  await expect(rec.getByTestId('gift-op-mltp')).toHaveValue('777');
  await rec.getByTestId('gift-op-landed').click();
  await expect(rec).toContainText('זוכה חלקית');
  await expect(rec.getByTestId('gift-op-unknown')).toHaveCount(0);
  expect(asked).toEqual([{ code: '101614724667' }]);
  expect(resolved).toEqual({ landed: true, approved: 10, mltp_tx_id: '777' });
});

test('a cancel that times out turns the row into the unknown panel at once', async ({
  page,
  request,
}) => {
  const name = uniq('תם הזמן');
  await seed(request, name);
  await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
  await page.route('**/api/admin/collections/*/gift/0/cancel*', (route) =>
    route.fulfill({
      status: 502,
      json: {
        error: 'unknown',
        record: { ...REC, ops: [{ id: 'o2', kind: 'delete', amount: 79, state: 'unknown' }] },
      },
    })
  );
  await openDialog(page, name);
  const rec = page.getByTestId('gift-rec');
  await rec.getByTestId('gift-cancel').click();
  await expect(rec.getByTestId('gift-op-unknown')).toBeVisible();
  await expect(rec.getByTestId('gift-cancel')).toHaveCount(0);
});

test('an interrupted redemption: the ruling starts from what Multipass said', async ({
  page,
  request,
}) => {
  const name = uniq('נקטע');
  await seed(request, name);
  await withGift(page, name, {
    gift_settle: {
      state: 'interrupted',
      inflight: {
        line: 1,
        last4: '7883',
        amount: 79,
        pos_tran_id: 'DG-2-cut001-1-1',
        suggestion: { known: true, redeemed: true, approved: 79, mltp_tx_id: '4242' },
      },
      cards: [],
    },
  });
  let sent = null;
  await page.route('**/api/admin/collections/*/gift/resolve*', (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true, gift_settle: { state: 'resolved' } } });
  });
  await openDialog(page, name);
  const panel = page.getByTestId('gift-interrupted');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('7883');
  await expect(page.getByTestId('gift-interrupted-hint')).toContainText('4242');
  await expect(panel.getByTestId('gift-resolve-amount')).toHaveValue('79');
  await expect(panel.getByTestId('gift-resolve-mltp')).toHaveValue('4242');
  await panel.getByTestId('gift-resolve-redeemed').click();
  await expect(panel).toHaveCount(0);
  expect(sent).toEqual({ verdict: 'redeemed', approved: 79, mltp_tx_id: '4242' });
});

// js/admin-role.js removes every [data-money] for the worker's key; the dialog
// still opens for her (it used to throw on the missing section and stay shut).
test('the staff key sees no voucher section, and the dialog still opens', async ({
  page,
  request,
}) => {
  const name = uniq('צוות');
  await seed(request, name);
  await withGift(page, name, { paid: true, gift_vouchers: [{ ...REC }] });
  await openDialog(page, name, 'dugri-staff');
  await expect(page.locator('#edit')).toBeVisible();
  await expect(page.getByTestId('e-gift')).toHaveCount(0);
});

test('the revenue page reports the month, by CompanyId, with a CSV of it', async ({ page }) => {
  const asked = [];
  await page.route('**/api/admin/gift-vouchers/report*', (route) => {
    asked.push(new URL(route.request().url()).searchParams.get('month'));
    return route.fulfill({
      json: {
        month: '2026-12',
        rows: [
          {
            redeemed_at: '2026-12-01T10:00:00.000Z',
            order_no: 'DG-1028',
            pos_tran_id: 'DG-1028-abc123-1-1',
            mltp_tx_id: '3639770',
            last4: '4667',
            amount: 79,
            refunded: 0,
            company_id: 1006,
            status: 'redeemed',
          },
          {
            redeemed_at: '2026-12-03T10:00:00.000Z',
            order_no: 'DG-1029',
            pos_tran_id: 'DG-1029-abc123-1-1',
            mltp_tx_id: '3639771',
            last4: '1111',
            amount: 79,
            refunded: 120,
            over_refunded: true,
            company_id: 1006,
            status: 'cancelled',
          },
        ],
        companies: [{ company_id: 1006, count: 2, amount: 158, refunded: 120 }],
      },
    });
  });
  await page.goto(`/admin-revenue.html?key=${KEY}`);
  const sec = page.getByTestId('gift-report');
  await expect(sec.getByTestId('gift-rows')).toContainText('DG-1028');
  await expect(sec.getByTestId('gift-rows')).toContainText('4667');
  await expect(sec.getByTestId('gift-rows')).toContainText('מומש');
  await expect(sec.getByTestId('gift-companies')).toContainText('1006');
  await expect(sec.getByTestId('gift-rows')).toContainText('120 ⚠ יותר מהמימוש');
  await expect(sec).toContainText('גם כשנעשו בחודש מאוחר יותר');
  await expect(sec.getByTestId('gift-month')).toHaveValue('2026-12');
  const href = await sec.getByTestId('gift-csv').getAttribute('href');
  expect(href).toContain('month=2026-12');
  expect(href).toContain('format=csv');

  await sec.getByTestId('gift-month').fill('2026-11');
  await sec.getByTestId('gift-month').dispatchEvent('change');
  await expect.poll(() => asked.at(-1)).toBe('2026-11');
});
