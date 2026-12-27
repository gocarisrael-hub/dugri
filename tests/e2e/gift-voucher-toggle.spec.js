// The BUYME row on the checkout ("יש לכם שובר מתנה?" + BUYME's logo, site/collect.html #giftToggle): the logo loads, and
// no word of the row is cut at any width, in both looks. The owner saw the redesign's checkout pill (css/rd/collect.css,
// `#payPanel button`) land on this row and cut "יש" at its right edge (2026-12-27), so the measure is the one that
// failed: every box's content fits inside it (scrollWidth <= clientWidth), and every box lies inside the row. Runs on
// WebKit too (playwright.config.js WEBKIT_SPECS): it measures layout.
import { test, expect } from '@playwright/test';
import { openCheckout } from './helpers/checkout.js';
import { previewRedesign } from './helpers/redesign.js';

const PRICING = {
  store: { now: 79, was: 79 },
  sale: { on: false },
  versions: {
    pdf: { enabled: true, price: 79 },
    pickup: { enabled: false, price: 199 },
    delivery: { enabled: false, price: 199 },
    custom: { enabled: false, price: 599 },
  },
  delivery_fee: 0,
};

async function openWithGift(page, request) {
  await page.route('**/api/pricing', (r) => r.fulfill({ json: PRICING }));
  await page.route('**/api/collections/*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const body = await (await route.fetch()).json();
    body.card_enabled = true;
    return route.fulfill({ json: body });
  });
  // On, with Cloudflare's always-pass test key; the widget's script is never fetched.
  await page.route('https://challenges.cloudflare.com/**', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: '' })
  );
  await page.route('**/api/collections/*/gift/list', (r) =>
    r.fulfill({
      json: { enabled: true, copy: {}, gift: [], turnstile_site_key: '1x00000000000000000000AA' },
    })
  );
  const res = await request.post('/api/collections', { data: { honoree_name: 'נועה' } });
  const { id, owner_token: k } = await res.json();
  await page.goto(`/collect.html?c=${id}&k=${k}`);
  await openCheckout(page);
}

// Every box in the row: the row itself, the text span and the logo. What cut "יש" was not overflow (scrollWidth equalled
// clientWidth): it was the row's own box, a 999px-round pill with overflow: hidden and no inline padding, whose curve
// clipped the first letter's ink. So the row and the text must draw no box that could clip: no border, no rounding, no
// overflow clip. Then every box fits, and lies inside the row, and the row inside the page.
async function clipping(toggle) {
  return toggle.evaluate((btn) => {
    const row = btn.getBoundingClientRect();
    const out = [];
    for (const el of [btn, btn.querySelector('[data-edit="collect-gift-toggle"]')]) {
      const cs = getComputedStyle(el);
      const name = el === btn ? 'row' : 'text';
      if (parseFloat(cs.borderRightWidth) || parseFloat(cs.borderLeftWidth))
        out.push(`${name}: draws a border (${cs.borderRightWidth})`);
      if (parseFloat(cs.borderTopRightRadius) || parseFloat(cs.borderTopLeftRadius))
        out.push(`${name}: rounded (${cs.borderTopRightRadius})`);
      if (cs.overflowX !== 'visible') out.push(`${name}: clips its content (${cs.overflowX})`);
    }
    for (const el of [btn, ...btn.querySelectorAll('*')]) {
      const r = el.getBoundingClientRect();
      const name =
        el === btn
          ? 'row'
          : el.tagName.toLowerCase() + (el.dataset.edit ? '#' + el.dataset.edit : '');
      if (el.scrollWidth > el.clientWidth + 0.5 && el.tagName !== 'IMG')
        out.push(`${name}: content ${el.scrollWidth} > box ${el.clientWidth}`);
      if (el !== btn && (r.left < row.left - 0.5 || r.right > row.right + 0.5))
        out.push(`${name}: [${r.left}, ${r.right}] outside the row [${row.left}, ${row.right}]`);
    }
    // And the row inside the page: nothing pushed past the screen's edge.
    if (row.left < 0 || row.right > document.documentElement.clientWidth + 0.5)
      out.push(`row: [${row.left}, ${row.right}] outside the page`);
    return out;
  });
}

for (const mode of ['live', 'redesign']) {
  for (const width of [320, 390, 1280]) {
    test(`${mode} at ${width}px: BUYME's logo loads and nothing in the row is cut`, async ({
      page,
      request,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      if (mode === 'redesign') await previewRedesign(page);
      await openWithGift(page, request);

      const toggle = page.getByTestId('gift-toggle');
      await expect(toggle).toBeVisible();
      await toggle.scrollIntoViewIfNeeded();
      const text = toggle.locator('[data-edit="collect-gift-toggle"]');
      await expect(text).toHaveText('יש לכם שובר מתנה?');

      const logo = toggle.getByRole('img', { name: 'BUYME' });
      await expect(logo).toBeVisible();
      await expect
        .poll(() => logo.evaluate((img) => img.complete && img.naturalWidth))
        .toBeGreaterThan(0);
      // Read at a glance next to the text, and drawn at its own proportions (215x199), not squashed.
      const box = await logo.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(30);
      expect(box.height).toBeLessThanOrEqual(42);
      expect(Math.abs(box.width / box.height - 215 / 199)).toBeLessThan(0.03);

      // One line: the text does not wrap under the logo.
      const lines = await text.evaluate((el) => el.getClientRects().length);
      expect(lines).toBe(1);

      expect(await clipping(toggle)).toEqual([]);

      await testInfo.attach(`gift-toggle-${mode}-${width}`, {
        body: await page.locator('#giftBox').screenshot(),
        contentType: 'image/png',
      });
    });
  }
}
