// @vitest-environment node
//
// BUYME'S REVIEWER KEY (GIFT_REVIEW_KEY, server/review-access.js).
//
// She tests the voucher flow on staging: the voucher section of orders the owner
// marked for review, and nothing else. The proof that matters is the walk below:
// EVERY registered route that the admin guard protects is called with her key,
// against an unmarked order and against a marked one, and only the allowlist
// gets through. A route added tomorrow is in that walk without anyone adding it.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(__dirname, '..', '..', 'server');
const realFetch = globalThis.fetch;

const MP_URL = 'https://mp.test.example/GenericTransactionsService.asmx';
const ENV = {
  ADMIN_KEY: 'owner-key-rv',
  STAFF_KEY: 'staff-key-rv',
  GIFT_REVIEW_KEY: 'review-key-rv',
  MULTIPASS_URL: MP_URL,
  MULTIPASS_ORG_ID: '44',
  MULTIPASS_USER: 'pos-user',
  MULTIPASS_PASSWORD: 'pw-secret',
  MULTIPASS_POS_ID: '11281',
  MULTIPASS_TIMEOUT_MS: '200',
};
const OWNER = ENV.ADMIN_KEY;
const STAFF = ENV.STAFF_KEY;
const REVIEW = ENV.GIFT_REVIEW_KEY;

// What her key may reach, as METHOD + route pattern. Anything else is refused.
const ALLOWLIST = new Set([
  'GET /api/admin/whoami',
  'GET /api/admin/collections',
  'GET /api/admin/collections/:id/gift/resolve',
  'POST /api/admin/collections/:id/gift/resolve',
  'POST /api/admin/collections/:id/gift/:n/cancel',
  'POST /api/admin/collections/:id/gift/:n/credit',
  'POST /api/admin/collections/:id/gift/:n/op/lookup',
  'POST /api/admin/collections/:id/gift/:n/op/resolve',
]);

let app;
let db;
let server;
let base;
const mpCalls = [];
const logs = [];

const soap = (m, inner) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${m}Response><${m}Result>${inner}</${m}Result></${m}Response></soap:Body></soap:Envelope>`;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dugri-review-'));
  Object.assign(process.env, ENV);
  for (const f of ['db.js', 'settings.js', 'multipass.js', 'index.js']) {
    const p = require.resolve(path.join(serverDir, f));
    if (require.cache[p]) delete require.cache[p];
  }
  require(path.join(serverDir, 'settings.js')).set('pricing', 'pdf_enabled', true);
  db = require(path.join(serverDir, 'db.js'));
  app = require(path.join(serverDir, 'index.js'));
  // Nothing a walked route does may leave the process; Multipass answers a
  // DeleteTransaction for the one real cancel below.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, opts) => {
      if (String(url) !== MP_URL) throw new Error('no network in this test: ' + url);
      const m = String(opts.headers.SOAPAction).replace(/"/g, '').split('/').pop();
      mpCalls.push(m);
      return {
        ok: true,
        status: 200,
        text: async () =>
          m === 'DeleteTransaction'
            ? soap(m, '<ResultId>0</ResultId><MltpTransactionId>3639770</MltpTransactionId>')
            : soap(m, '<ResultId>99</ResultId><ErrorMessage>fake</ErrorMessage>'),
      };
    })
  );
  for (const k of ['log', 'warn', 'error']) {
    vi.spyOn(console, k).mockImplementation((...a) => logs.push(a.join(' ')));
  }
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (server) server.close();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

const CODE = '101614724667';
// A paid order carrying one voucher redemption and the buyer's personal data.
function paidOrder() {
  const c = db.createCollection('בדיקה');
  expect(db.setOrder(c.id, c.owner_token, { version: 'pdf' })).not.toHaveProperty('error');
  db.adminUpdateCollection(c.id, {
    email: 'buyer@example.com',
    phone: '0501234567',
    comment: 'please call after five',
    buyer_name: 'Buyer Person',
  });
  db.recordGiftRedemptions(c.id, [
    {
      last4: CODE.slice(-4),
      requested: 79,
      approved: 79,
      mltp_tx_id: '3639770',
      pos_tran_id: 'DG-1-abc123-1-1',
      company_id: 1006,
      status: 'redeemed',
      redeemed_at: '2026-12-01T10:00:00.000Z',
      cancelled_at: null,
      refunds: [],
    },
  ]);
  db.markPaid(c.id, { method: 'gift', charged_total: 0 });
  return db.getCollection(c.id);
}

async function call(method, p, key, body) {
  const url = base + p + (key ? (p.includes('?') ? '&' : '?') + 'key=' + key : '');
  const res = await realFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const mark = (c, on = true) =>
  call('PATCH', '/api/admin/collections/' + c.id, OWNER, { gift_review: on });

// Every registered route, as METHOD + pattern.
function routes() {
  const out = [];
  for (const layer of app._router.stack) {
    if (!layer.route || typeof layer.route.path !== 'string') continue;
    if (layer.route.path === '*') continue;
    for (const m of Object.keys(layer.route.methods)) {
      if (m === '_all') continue;
      out.push({ method: m.toUpperCase(), pattern: layer.route.path });
    }
  }
  return out;
}
// A concrete path for a pattern: the order id where it takes one, a voucher
// index of 0, and a harmless word for any other parameter.
const fill = (pattern, id) =>
  pattern
    .replace(/:(\w+)(\([^)]*\))?\??/g, (_, name) =>
      name === 'id' || name === 'cid' ? id : name === 'n' ? '0' : 'x'
    )
    .replace(/\*/g, 'x');

const refusedByScope = (r) =>
  (r.status === 403 && r.body.reason === 'reviewer') ||
  (r.status === 404 && r.body.error === 'not found');

describe('the key itself', () => {
  it('names its role, and is a real third key beside owner and staff', async () => {
    expect((await call('GET', '/api/admin/whoami', REVIEW)).body).toMatchObject({
      role: 'reviewer',
    });
    expect((await call('GET', '/api/admin/whoami', OWNER)).body.role).toBe('owner');
    expect((await call('GET', '/api/admin/whoami', STAFF)).body.role).toBe('staff');
  });
});

describe('every admin route refuses her, except the allowlist', () => {
  it('walks the whole app: against an unmarked order nothing is reached', async () => {
    const other = paidOrder(); // never marked
    let admin = 0;
    const leaks = [];
    for (const { method, pattern } of routes()) {
      const p = fill(pattern, other.id);
      const stranger = await call(method, p, 'not-a-key');
      const r = await call(method, p, REVIEW);
      if (pattern.startsWith('/api/admin/')) {
        admin++;
        // Every admin route sits behind the guard…
        if (!(stranger.status === 403 && stranger.body.error === 'forbidden')) {
          leaks.push(`unguarded: ${method} ${pattern} → ${stranger.status}`);
        }
        // …and the guard refuses her on an order that is not marked. The two
        // allowlisted routes that name no order (whoami, the filtered list) are
        // the second walk's and the list test's.
        const orderless = ALLOWLIST.has(`${method} ${pattern}`) && !pattern.includes(':id');
        if (!orderless && !refusedByScope(r)) leaks.push(`${method} ${pattern} → ${r.status}`);
      } else if (r.status !== stranger.status || r.body.error !== stranger.body.error) {
        // Outside the admin her key is worth exactly what no key is.
        leaks.push(`public: ${method} ${pattern} → ${r.status} vs ${stranger.status}`);
      }
    }
    expect(leaks).toEqual([]);
    // The walk really covered the admin: well over a hundred routes.
    expect(admin).toBeGreaterThan(100);
    // and nothing was sent to Multipass on her behalf.
    expect(mpCalls).toEqual([]);
  });

  it('walks it again against a MARKED order: only the allowlist gets past the guard', async () => {
    const c = paidOrder();
    expect((await mark(c)).status).toBe(200);
    const leaks = [];
    const reached = [];
    for (const { method, pattern } of routes()) {
      const key = `${method} ${pattern}`;
      // The real cancel is tested on its own below; here it would spend the voucher.
      if (/\/gift\/:n\/cancel$/.test(pattern)) continue;
      if (!pattern.startsWith('/api/admin/')) continue; // the first walk covers those
      const p = fill(pattern, c.id);
      const r = await call(method, p, REVIEW);
      if (ALLOWLIST.has(key)) {
        if (refusedByScope(r)) leaks.push(`allowlisted but refused: ${key} → ${r.status}`);
        else reached.push(key);
      } else if (!(r.status === 403 && r.body.reason === 'reviewer')) {
        leaks.push(`${key} → ${r.status}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(reached.sort()).toEqual(
      [...ALLOWLIST].filter((k) => !/\/gift\/:n\/cancel$/.test(k)).sort()
    );
  });

  it('a spelling the router accepts does not step around the order check', async () => {
    const other = paidOrder();
    for (const p of [
      `/api/admin/collections/${other.id}/gift/0/cancel/`,
      `/api/admin/collections/${other.id}/GIFT/0/Cancel`,
      `/api/admin/collections/${encodeURIComponent(other.id)}/gift/0/credit`,
    ]) {
      const r = await call('POST', p, REVIEW, { code: CODE, amount: 1 });
      expect(r.status, p).toBe(404);
    }
    expect(mpCalls).toEqual([]);
  });

  it('an unmarked order and one that does not exist answer exactly alike', async () => {
    const other = paidOrder();
    const a = await call('POST', `/api/admin/collections/${other.id}/gift/0/cancel`, REVIEW);
    const b = await call('POST', '/api/admin/collections/no-such-order/gift/0/cancel', REVIEW);
    expect(a).toEqual(b);
    expect(a).toEqual({ status: 404, body: { error: 'not found' } });
  });
});

describe('what she sees of a marked order', () => {
  it('the list holds only marked orders, with no personal data', async () => {
    const c = paidOrder();
    const other = paidOrder();
    await mark(c);
    const r = await call('GET', '/api/admin/collections', REVIEW);
    expect(r.status).toBe(200);
    const ids = r.body.collections.map((x) => x.id);
    expect(ids).toContain(c.id);
    expect(ids).not.toContain(other.id);
    const row = r.body.collections.find((x) => x.id === c.id);
    expect(row.order.gift_vouchers[0]).toMatchObject({ last4: '4667', approved: 79 });
    expect(row.order.paid).toBe(true);
    const text = JSON.stringify(r.body);
    for (const pii of ['buyer@example.com', '0501234567', 'please call', 'Buyer Person', 'בדיקה']) {
      expect(text).not.toContain(pii);
    }
    for (const k of ['owner_token', 'owner_email', 'owner_phone', 'comment', 'honoree_name']) {
      expect(row).not.toHaveProperty(k);
    }
  });

  it('unmarking closes it again', async () => {
    const c = paidOrder();
    await mark(c);
    await mark(c, false);
    expect(db.getCollection(c.id)).not.toHaveProperty('gift_review');
    const r = await call('GET', '/api/admin/collections', REVIEW);
    expect(r.body.collections.map((x) => x.id)).not.toContain(c.id);
    expect((await call('GET', `/api/admin/collections/${c.id}/gift/resolve`, REVIEW)).status).toBe(
      404
    );
  });

  it('she can cancel a voucher on it, and the record and the log say it was her', async () => {
    const c = paidOrder();
    await mark(c);
    logs.length = 0;
    const r = await call('POST', `/api/admin/collections/${c.id}/gift/0/cancel`, REVIEW);
    expect(r.status).toBe(200);
    expect(r.body.record).toMatchObject({ status: 'cancelled' });
    expect(mpCalls).toContain('DeleteTransaction');
    const rec = db.getCollection(c.id).order.gift_vouchers[0];
    expect(rec.ops.at(-1)).toMatchObject({ kind: 'delete', by: 'reviewer' });
    expect(logs.join('\n')).toMatch(/cancel on voucher 1 .* by reviewer/);
    expect(logs.join('\n')).toMatch(/cancelled \(by reviewer\)/);
    // and never the full voucher number.
    expect(logs.join('\n')).not.toContain(CODE);
  });
});

describe('only the owner opens an order to her', () => {
  it('the staff key cannot mark an order, and neither can she', async () => {
    const c = paidOrder();
    const s = await call('PATCH', '/api/admin/collections/' + c.id, STAFF, { gift_review: true });
    expect(s.status).toBe(403);
    const r = await call('PATCH', '/api/admin/collections/' + c.id, REVIEW, { gift_review: true });
    // Not on her list at all, whatever the order: refused before any order lookup.
    expect(r).toMatchObject({ status: 403, body: { reason: 'reviewer' } });
    expect(db.getCollection(c.id)).not.toHaveProperty('gift_review');
  });

  it('a marked order is still refused to her for editing', async () => {
    const c = paidOrder();
    await mark(c);
    const r = await call('PATCH', '/api/admin/collections/' + c.id, REVIEW, { gift_review: false });
    expect(r).toMatchObject({ status: 403, body: { reason: 'reviewer' } });
    expect(db.getCollection(c.id).gift_review).toBe(true);
  });
});

describe('reviewerScope on its own', () => {
  const { reviewerScope } = require(path.join(serverDir, 'review-access.js'));
  const marked = (id) => id === 'm1';
  it('an order id that will not decode is refused, never waved through', () => {
    expect(reviewerScope('POST', '/api/admin/collections/%E0%A4%A/gift/0/cancel', () => true)).toBe(
      'not_found'
    );
  });
  it('checks the method as well as the path', () => {
    expect(reviewerScope('POST', '/api/admin/collections/m1/gift/0/cancel', marked)).toBe('ok');
    expect(reviewerScope('GET', '/api/admin/collections/m1/gift/0/cancel', marked)).toBe(
      'forbidden'
    );
    expect(reviewerScope('DELETE', '/api/admin/collections', marked)).toBe('forbidden');
    expect(reviewerScope('HEAD', '/api/admin/collections/m1/gift/resolve', marked)).toBe('ok');
    expect(reviewerScope('POST', '/api/admin/collections/m2/gift/0/credit', marked)).toBe(
      'not_found'
    );
  });
});
