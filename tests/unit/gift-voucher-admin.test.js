// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { TextDecoder } from 'node:util';

// The owner's side of BUYME gift vouchers (server/routes/gift-vouchers.js): cancel
// (DeleteTransaction, falling back to a full credit that needs the full voucher
// number), partial credit, the monthly report and its CSV, and the staff key kept
// out. Multipass is an in-memory fake; redemption records are seeded directly.
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(__dirname, '..', '..', 'server');
const realFetch = globalThis.fetch;

const MP_URL = 'https://mp.test.example/GenericTransactionsService.asmx';
const ENV = {
  ADMIN_KEY: 'owner-key',
  STAFF_KEY: 'staff-key',
  MULTIPASS_URL: MP_URL,
  MULTIPASS_ORG_ID: '44',
  MULTIPASS_USER: 'pos-user',
  MULTIPASS_PASSWORD: 'pw-secret',
  MULTIPASS_POS_ID: '11281',
  MULTIPASS_TIMEOUT_MS: '200',
};

let app;
let db;
let mpLib;
let rules;
let server;
let base;

const mp = { calls: [], deleteRefuses: false, hang: false, delayMs: 0, tx: 5000 };
const field = (xml, n) => mpLib.readTag(xml, n);
const soap = (m, inner) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${m}Response><${m}Result>${inner}</${m}Result></${m}Response></soap:Body></soap:Envelope>`;
function answer(body, action) {
  const m = action.replace(/"/g, '').split('/').pop();
  mp.calls.push({
    m,
    code: field(body, 'CardCode'),
    sum: field(body, 'TranSum'),
    id: field(body, 'TransactionId'),
  });
  if (m === 'DeleteTransaction') {
    if (mp.deleteRefuses)
      return soap(m, '<ResultId>14</ResultId><ErrorMessage>לא ניתן לבטל &lt;br&gt;</ErrorMessage>');
    for (const h of mp.history) if (String(h.id) === field(body, 'TransactionId')) h.active = false;
    return soap(
      m,
      `<ResultId>0</ResultId><MltpTransactionId>${field(body, 'TransactionId')}</MltpTransactionId>`
    );
  }
  if (m === 'AddTransaction') {
    if (mp.addRefuses)
      return soap(m, `<ResultId>12</ResultId><ErrorMessage>${mp.addRefuses}</ErrorMessage>`);
    const id = ++mp.tx;
    mp.history.unshift({
      id,
      pos: field(body, 'PosTranId'),
      approved: Number(field(body, 'TranSum')) / 100,
      active: true,
    });
    return soap(
      m,
      `<ResultId>0</ResultId><ApprovedSum>${mp.approveAgorot == null ? field(body, 'TranSum') : mp.approveAgorot}</ApprovedSum><MltpTransactionId>${id}</MltpTransactionId><CompanyId>1006</CompanyId>` +
        (mp.resultMessage ? `<ResultMessage>${mp.resultMessage}</ResultMessage>` : '')
    );
  }
  // The voucher's history, newest first, amounts in shekels (GetLastTransactions).
  if (m === 'GetLastTransactions') {
    return soap(
      m,
      '<ResultId>0</ResultId><lstHistoryTranInfo>' +
        mp.history
          .map(
            (h) =>
              `<HistoryTranInfo><TranId>${h.id}</TranId><ApprovedSum>${h.approved}</ApprovedSum>` +
              (h.active
                ? '<DeletedDate xsi:nil="true" />'
                : '<DeletedDate>2026-12-20T10:00:00</DeletedDate>') +
              `<IsActive>${h.active}</IsActive><PosTranId>${h.pos || ''}</PosTranId></HistoryTranInfo>`
          )
          .join('') +
        '</lstHistoryTranInfo>'
    );
  }
  throw new Error('fake: ' + m);
}

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dugri-gift-admin-'));
  Object.assign(process.env, ENV);
  for (const f of ['db.js', 'settings.js', 'multipass.js', 'index.js']) {
    const p = require.resolve(path.join(serverDir, f));
    if (require.cache[p]) delete require.cache[p];
  }
  // pdf orders, as the store sells them (off by default in the registry).
  require(path.join(serverDir, 'settings.js')).set('pricing', 'pdf_enabled', true);
  db = require(path.join(serverDir, 'db.js'));
  mpLib = require(path.join(serverDir, 'multipass.js'));
  rules = require(path.join(serverDir, 'gift-vouchers.js'));
  app = require(path.join(serverDir, 'index.js'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, opts) => {
      if (String(url) !== MP_URL) throw new Error('unexpected fetch ' + url);
      if (mp.hang) {
        mp.hang = false;
        // The request reaches Multipass and is carried out; only the answer is lost.
        answer(String(opts.body), opts.headers.SOAPAction);
        return new Promise((_, reject) =>
          opts.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          )
        );
      }
      if (mp.delayMs) await new Promise((r) => setTimeout(r, mp.delayMs));
      return {
        ok: true,
        status: 200,
        text: async () => answer(String(opts.body), opts.headers.SOAPAction),
      };
    })
  );
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  if (server) server.close();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

beforeEach(() => {
  mp.calls = [];
  mp.deleteRefuses = false;
  mp.addRefuses = null;
  mp.approveAgorot = null;
  mp.resultMessage = null;
  mp.hang = false;
  mp.delayMs = 0;
  // The original redemption, as every paidOrder() records it.
  mp.history = [{ id: 3639770, pos: 'DG-1-abc123-1-1', approved: 79, active: true }];
});

const CODE = '101614724667';
function paidOrder(approved = 79, redeemedAt = '2026-12-01T10:00:00.000Z') {
  const c = db.createCollection('אדמין');
  expect(db.setOrder(c.id, c.owner_token, { version: 'pdf' })).not.toHaveProperty('error');
  db.recordGiftRedemptions(c.id, [
    {
      last4: CODE.slice(-4),
      requested: approved,
      approved,
      mltp_tx_id: '3639770',
      pos_tran_id: 'DG-1-abc123-1-1',
      company_id: 1006,
      status: 'redeemed',
      redeemed_at: redeemedAt,
      cancelled_at: null,
      refunds: [],
    },
  ]);
  db.markPaid(c.id, { method: 'gift', charged_total: 0 });
  return c;
}
async function post(p, body, key = ENV.ADMIN_KEY) {
  const res = await realFetch(base + p + '?key=' + key, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const rec = (c) => db.getCollection(c.id).order.gift_vouchers[0];

describe('cancel', () => {
  it('gives the whole amount back with DeleteTransaction, by Multipass transaction id only', async () => {
    const c = paidOrder();
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r.status).toBe(200);
    expect(mp.calls).toEqual([{ m: 'DeleteTransaction', code: null, sum: null, id: '3639770' }]);
    expect(rec(c)).toMatchObject({ status: 'cancelled', cancel_method: 'delete' });
    expect(rules.remainingOf(rec(c))).toBe(0);
  });

  it('when Multipass refuse to cancel, asks for the full number, then credits the whole amount', async () => {
    const c = paidOrder();
    mp.deleteRefuses = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'needs_code', remaining: 79 });
    expect(rec(c).status).toBe('redeemed');

    const r2 = await post(`/api/admin/collections/${c.id}/gift/0/cancel`, { code: CODE });
    expect(r2.status).toBe(200);
    expect(mp.calls.at(-1)).toMatchObject({ m: 'AddTransaction', code: CODE, sum: '-7900' });
    expect(rec(c)).toMatchObject({ status: 'cancelled', cancel_method: 'credit' });
    // The number she typed is not kept anywhere.
    expect(JSON.stringify(db.getCollection(c.id))).not.toContain(CODE);
  });

  it('a second cancel has nothing to give back', async () => {
    const c = paidOrder();
    await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect((await post(`/api/admin/collections/${c.id}/gift/0/cancel`)).status).toBe(409);
  });

  // A credit already went back, so deleting the original would return it twice.
  it('after a partial credit, cancel is a credit for the rest, never a delete', async () => {
    const c = paidOrder();
    await post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 30 });
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r.body).toMatchObject({ error: 'needs_code', remaining: 49 });
    expect(mp.calls.some((x) => x.m === 'DeleteTransaction')).toBe(false);
  });

  it('an unanswered cancel is not followed by anything, and is marked for checking', async () => {
    const c = paidOrder();
    mp.hang = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r).toMatchObject({ status: 502, body: { error: 'unknown' } });
    expect(rec(c).status).toBe('redeemed');
    expect(rec(c).ops).toEqual([expect.objectContaining({ kind: 'delete', state: 'unknown' })]);
  });

  // Review #789 (1): the delete DID land, its answer was lost. A retry would be
  // refused by Multipass (already cancelled) → needs_code → a full credit: the
  // voucher refunded twice. Nothing more is sent until the owner has resolved it.
  it('after an unanswered cancel, nothing more is sent until the owner resolves it', async () => {
    const c = paidOrder();
    mp.hang = true;
    expect((await post(`/api/admin/collections/${c.id}/gift/0/cancel`)).body.error).toBe('unknown');
    mp.deleteRefuses = true; // Multipass now: "already cancelled"
    const retry = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(retry).toMatchObject({ status: 409, body: { error: 'unresolved' } });
    const credit = await post(`/api/admin/collections/${c.id}/gift/0/cancel`, { code: CODE });
    expect(credit.body.error).toBe('unresolved');
    expect(mp.calls).toHaveLength(1);

    // She looks in Multipass: it landed. The voucher reads cancelled, once.
    const ok = await post(`/api/admin/collections/${c.id}/gift/0/op/resolve`, { landed: true });
    expect(ok.status).toBe(200);
    expect(rec(c)).toMatchObject({ status: 'cancelled', cancel_method: 'delete' });
    expect((await post(`/api/admin/collections/${c.id}/gift/0/cancel`)).status).toBe(409);
    expect(mp.calls).toHaveLength(1);
  });
});

describe('after the owner ruled a lost cancel "did not land"', () => {
  // If that ruling was wrong, the voucher is already cancelled at Multipass: the
  // next delete is refused, and the needs_code credit would refund it twice.
  it('the next needs_code says to recheck before crediting', async () => {
    const c = paidOrder();
    mp.hang = true;
    await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(
      (await post(`/api/admin/collections/${c.id}/gift/0/op/resolve`, { landed: false })).status
    ).toBe(200);
    mp.deleteRefuses = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r).toMatchObject({ status: 409, body: { error: 'needs_code', recheck: true } });
  });

  it('without such a ruling, needs_code carries no warning', async () => {
    const c = paidOrder();
    mp.deleteRefuses = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r.body).toMatchObject({ error: 'needs_code', recheck: false });
  });
});

describe('review #789: one operation at a time', () => {
  // (2) Two credits read the same remaining amount before either answer came back:
  // both landed, 120 back on a 79 redemption, and the report hid it.
  it('two credits at once: one goes, the other is refused as busy', async () => {
    const c = paidOrder();
    mp.delayMs = 100;
    const [a, b] = await Promise.all([
      post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 60 }),
      post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 60 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a.body.error, b.body.error]).toContain('busy');
    expect(mp.calls.filter((x) => x.m === 'AddTransaction')).toHaveLength(1);
    expect(rules.refundedOf(rec(c))).toBe(60);
  });

  it('a cancel and a credit at once: only one reaches Multipass', async () => {
    const c = paidOrder();
    mp.delayMs = 100;
    const [a, b] = await Promise.all([
      post(`/api/admin/collections/${c.id}/gift/0/cancel`),
      post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 60 }),
    ]);
    expect([a.status, b.status]).toContain(409);
    expect(mp.calls).toHaveLength(1);
  });

  it('a call the restart cut off is unknown at boot, and blocks', async () => {
    const c = paidOrder();
    expect(
      db.openGiftOp(c.id, 0, { kind: 'credit', pos_tran_id: 'P-1', amount: 10 }).op
    ).toBeTruthy();
    db.interruptGiftOps();
    expect(rec(c).ops[0].state).toBe('unknown');
    expect(
      (await post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 5 })).body
        .error
    ).toBe('unresolved');
  });

  // (3) Only an unknown OUTCOME leaves the op open. A call refused before anything
  // was sent is a plain 400 and frees the voucher.
  it('a call refused before sending is a 400, and the voucher is free again', async () => {
    const c = paidOrder();
    const spy = vi
      .spyOn(mpLib, 'refund')
      .mockRejectedValueOnce(new Error('multipass PosTranId must be 1-50 characters'));
    try {
      const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
        code: CODE,
        amount: 5,
      });
      expect(r).toMatchObject({ status: 400, body: { error: 'invalid' } });
      expect(rec(c).ops[0].state).toBe('done');
    } finally {
      spy.mockRestore();
    }
    expect(
      (await post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 5 })).status
    ).toBe(200);
  });
});

describe("Multipass's own words in the dialog", () => {
  it('a refused cancel carries the text, cleaned', async () => {
    const c = paidOrder();
    mp.deleteRefuses = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    expect(r.body).toMatchObject({ error: 'needs_code', message: 'לא ניתן לבטל' });
  });

  it('a refused credit carries the text, cleaned, and never the voucher number', async () => {
    const c = paidOrder();
    mp.addRefuses = 'כרטיס ' + CODE + ' לא מאוקטב &lt;br&gt;';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
        code: CODE,
        amount: 10,
      });
      expect(r).toEqual({
        status: 400,
        body: { error: 'refused', message: 'כרטיס •••• לא מאוקטב' },
      });
      expect(warn.mock.calls.flat().join()).toContain('ResultId 12');
      expect(warn.mock.calls.flat().join()).not.toContain(CODE);
    } finally {
      warn.mockRestore();
    }
  });

  it('a credit Multipass approves only in part says how much of how much', async () => {
    const c = paidOrder();
    mp.approveAgorot = -1000;
    mp.resultMessage = 'אושר חלקית&lt;br&gt;';
    const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 30,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      approved: 10,
      requested: 30,
      partial: true,
      message: 'אושר חלקית',
    });
    // What went back is what Multipass approved, not what was asked.
    expect(rec(c).refunds).toEqual([expect.objectContaining({ amount: 10 })]);
  });

  it('a full credit is not marked partial', async () => {
    const c = paidOrder();
    const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 30,
    });
    expect(r.body).toMatchObject({ approved: 30, requested: 30 });
    expect(r.body).not.toHaveProperty('partial');
  });
});

describe('partial credit', () => {
  it('needs the same voucher: the last four digits must match', async () => {
    const c = paidOrder();
    const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: '101614729999',
      amount: 10,
    });
    expect(r.body.error).toBe('code_mismatch');
    expect(mp.calls).toHaveLength(0);
  });

  it('gives part back, and never more than was taken less earlier credits', async () => {
    const c = paidOrder();
    const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 30,
    });
    expect(r.status).toBe(200);
    expect(mp.calls[0]).toMatchObject({ m: 'AddTransaction', sum: '-3000' });
    expect(rec(c)).toMatchObject({
      status: 'partially_refunded',
      refunds: [expect.objectContaining({ amount: 30 })],
    });

    const over = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 49.01,
    });
    expect(over.body).toMatchObject({ error: 'amount', max: 49 });
    const rest = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 49,
    });
    expect(rest.status).toBe(200);
    expect(rec(c).status).toBe('cancelled');
  });

  it('an unanswered credit is not recorded as money back', async () => {
    const c = paidOrder();
    mp.hang = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 10,
    });
    expect(r.body.error).toBe('unknown');
    expect(rec(c).refunds).toEqual([]);
    expect(rec(c).ops[0]).toMatchObject({ kind: 'credit', amount: 10, state: 'unknown' });
  });

  it('an unanswered credit: Multipass is asked about OUR PosTranId, and the owner records it once', async () => {
    const c = paidOrder();
    mp.hang = true;
    const r = await post(`/api/admin/collections/${c.id}/gift/0/credit`, {
      code: CODE,
      amount: 10,
    });
    const pos = r.body.pos_tran_id;
    expect(pos).toBeTruthy();
    // The credit reached Multipass (only its answer was lost): it is in the
    // history under our PosTranId, at -10 shekels.
    const landed = mp.history.find((h) => h.pos === pos);
    expect(landed).toMatchObject({ approved: -10 });
    const look = await post(`/api/admin/collections/${c.id}/gift/0/op/lookup`, { code: CODE });
    expect(look.body.suggestion).toMatchObject({
      known: true,
      landed: true,
      approved: 10,
      mltp_tx_id: String(landed.id),
    });
    const done = await post(`/api/admin/collections/${c.id}/gift/0/op/resolve`, {
      landed: true,
      approved: 10,
      mltp_tx_id: String(landed.id),
    });
    expect(done.status).toBe(200);
    expect(rec(c).refunds).toEqual([
      expect.objectContaining({ amount: 10, mltp_tx_id: String(landed.id), owner_confirmed: true }),
    ]);
    expect(rec(c).status).toBe('partially_refunded');
    // Free again.
    expect(
      (await post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 5 })).status
    ).toBe(200);
  });

  // A lost cancel can be looked up now too: the ORIGINAL redemption's row goes
  // inactive once the delete has landed.
  it('an unanswered cancel: the history shows whether the redemption still stands', async () => {
    const c = paidOrder();
    mp.hang = true;
    await post(`/api/admin/collections/${c.id}/gift/0/cancel`);
    const look = await post(`/api/admin/collections/${c.id}/gift/0/op/lookup`, { code: CODE });
    expect(look.body.suggestion).toEqual({ known: true, landed: true });
  });

  it('a credit not in a short history did not land', async () => {
    const c = paidOrder();
    const spy = vi
      .spyOn(mpLib, 'refund')
      .mockRejectedValueOnce(
        Object.assign(new Error('multipass AddTransaction timed out'), { uncertain: true })
      );
    try {
      await post(`/api/admin/collections/${c.id}/gift/0/credit`, { code: CODE, amount: 10 });
    } finally {
      spy.mockRestore();
    }
    const look = await post(`/api/admin/collections/${c.id}/gift/0/op/lookup`, { code: CODE });
    expect(look.body.suggestion).toEqual({ known: true, landed: false });
  });
});

describe('the staff key', () => {
  it('cannot cancel, credit or read the report', async () => {
    const c = paidOrder();
    expect(
      (await post(`/api/admin/collections/${c.id}/gift/0/cancel`, {}, ENV.STAFF_KEY)).status
    ).toBe(403);
    expect(
      (await post(`/api/admin/collections/${c.id}/gift/0/credit`, {}, ENV.STAFF_KEY)).status
    ).toBe(403);
    const res = await realFetch(base + '/api/admin/gift-vouchers/report?key=' + ENV.STAFF_KEY);
    expect(res.status).toBe(403);
    expect(mp.calls).toHaveLength(0);
  });

  it('does not see the gift records on an order', () => {
    const c = paidOrder();
    const staff = require(path.join(serverDir, 'vouchers.js')).collectionForStaff(
      db.getCollection(c.id)
    );
    expect(staff.order.gift_vouchers).toBeUndefined();
    expect(staff.order.gift_settle).toBeUndefined();
  });
});

describe('the monthly report', () => {
  it('lists each redemption in its Israel month, totals by CompanyId, and exports CSV', async () => {
    // 23:30 UTC on 31 Jan is 1 Feb in Israel.
    const feb = paidOrder(120, '2027-01-31T23:30:00.000Z');
    paidOrder(50, '2027-01-15T10:00:00.000Z');
    const res = await realFetch(
      base + '/api/admin/gift-vouchers/report?month=2027-02&key=' + ENV.ADMIN_KEY
    );
    const data = await res.json();
    expect(data.month).toBe('2027-02');
    expect(data.rows).toEqual([
      expect.objectContaining({
        order_no: db.orderRef(db.getCollection(feb.id)),
        amount: 120,
        last4: '4667',
        company_id: 1006,
        status: 'redeemed',
      }),
    ]);
    expect(data.companies).toEqual([{ company_id: 1006, count: 1, amount: 120, refunded: 0 }]);

    const csv = await realFetch(
      base + '/api/admin/gift-vouchers/report?month=2027-02&format=csv&key=' + ENV.ADMIN_KEY
    );
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(csv.headers.get('content-disposition')).toContain('buyme-vouchers-2027-02.csv');
    // Read the bytes: text() decodes UTF-8 and silently drops a leading BOM.
    const bytes = new Uint8Array(await csv.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    const lines = text.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    // The Israel date, the clock the month filter uses: 23:30 UTC on 31 Jan.
    expect(lines[1].startsWith('2027-02-01 01:30,')).toBe(true);
    expect(lines[1]).toContain("'4667");
    expect(lines[1]).toContain('120');
    expect(text).not.toContain(CODE);
  });

  // Review #789 (2): `refunded` was `approved` for any cancelled row, which hid a
  // credit that went past what was taken.
  it('reports what actually went back, and flags more than was taken', () => {
    const rows = rules.reportRows(
      [
        {
          id: 'x',
          order: {
            gift_vouchers: [
              {
                approved: 79,
                redeemed_at: '2027-03-02T10:00:00Z',
                status: 'cancelled',
                cancel_method: 'credit',
                over_refunded: true,
                refunds: [{ amount: 60 }, { amount: 60 }],
                last4: '2222',
              },
            ],
          },
        },
      ],
      '2027-03',
      { orderRef: () => 'DG-8', israelMonth: (iso) => iso.slice(0, 7) }
    );
    expect(rows.rows[0]).toMatchObject({ amount: 79, refunded: 120, over_refunded: true });
    expect(rows.companies[0].refunded).toBe(120);
  });

  it('a cancelled redemption shows what went back', () => {
    const r = rules.reportRows(
      [
        {
          id: 'x',
          order: {
            gift_vouchers: [
              {
                cancel_method: 'delete',
                approved: 50,
                redeemed_at: '2027-03-02T10:00:00Z',
                status: 'cancelled',
                refunds: [],
                last4: '1111',
              },
            ],
          },
        },
      ],
      '2027-03',
      { orderRef: () => 'DG-9', israelMonth: (iso) => iso.slice(0, 7) }
    );
    expect(r.rows[0]).toMatchObject({ amount: 50, refunded: 50 });
  });

  it('a CSV cell that starts like a formula is defused, a tab or CR before one too', () => {
    const row = (over) => ({
      redeemed_at: '2027-01-01T10:00:00Z',
      order_no: 'DG-1',
      pos_tran_id: '',
      last4: '1',
      amount: 1,
      refunded: 0,
      company_id: '',
      status: 'redeemed',
      ...over,
    });
    const csv = rules.reportCsv({
      rows: [
        row({ order_no: '=HYPERLINK(1)' }),
        row({ order_no: '\t=1+1' }),
        row({ order_no: '\r@x', pos_tran_id: 'a\rb' }),
      ],
    });
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain("'\t=1+1");
    expect(csv).toContain(`"'\r@x"`);
    expect(csv).toContain('"a\rb"');
  });
});
