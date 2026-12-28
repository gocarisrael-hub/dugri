// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The pure rules of BUYME gift vouchers at checkout (server/gift-vouchers.js):
// the guessing block, how vouchers meet the amount due, and redemption with
// timeout recovery. The Multipass client is a fake here.
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const gv = require(path.join(__dirname, '..', '..', 'server', 'gift-vouchers.js'));

const uncertain = () => Object.assign(new Error('timed out'), { uncertain: true });

describe('the guessing block', () => {
  it('ten failures inside a minute block for fifteen minutes, then attempts return', () => {
    let t = 0;
    const b = gv.makeAttemptBlock({ now: () => t });
    for (let i = 0; i < 9; i++) b.fail('ip:1');
    expect(b.blocked('ip:1')).toBe(false);
    b.fail('ip:1');
    expect(b.blocked('ip:1')).toBe(true);
    t += 14 * 60 * 1000;
    expect(b.blocked('ip:1')).toBe(true);
    t += 61 * 1000;
    expect(b.blocked('ip:1')).toBe(false);
  });

  it('failures spread over more than a minute do not add up', () => {
    let t = 0;
    const b = gv.makeAttemptBlock({ now: () => t });
    for (let i = 0; i < 20; i++) {
      b.fail('ip:1');
      t += 7 * 1000;
    }
    expect(b.blocked('ip:1')).toBe(false);
  });

  it('counts the session and the address separately, and either one blocks', () => {
    const b = gv.makeAttemptBlock({ now: () => 0 });
    for (let i = 0; i < 10; i++) b.fail(['col:a', 'ip:1']);
    expect(b.blocked(['col:b', 'ip:1'])).toBe(true);
    expect(b.blocked(['col:a', 'ip:2'])).toBe(true);
    expect(b.blocked(['col:b', 'ip:2'])).toBe(false);
  });
});

// Review #788 (6): a burst of parallel guesses must not all pass blocked() before
// the first of them has failed.
describe('the guessing block, under parallel attempts', () => {
  it('counts attempts in flight, so no more than the limit can be out at once', () => {
    const b = gv.makeAttemptBlock({ now: () => 0 });
    let admitted = 0;
    for (let i = 0; i < 15; i++) if (b.begin('ip:1')) admitted++;
    expect(admitted).toBe(10);
    for (let i = 0; i < 10; i++) b.end('ip:1', true);
    expect(b.blocked('ip:1')).toBe(true);
  });

  it('a success gives its slot back and counts nothing', () => {
    const b = gv.makeAttemptBlock({ now: () => 0 });
    for (let i = 0; i < 30; i++) {
      expect(b.begin('ip:1')).toBe(true);
      b.end('ip:1', false);
    }
    expect(b.blocked('ip:1')).toBe(false);
  });
});

describe('pricing: vouchers come last, and never past what is due', () => {
  it('one voucher on part of the charge', () => {
    expect(gv.allocate(279, [{ id: 'a', amount: 100 }])).toEqual({
      lines: [{ id: 'a', amount: 100 }],
      covered: 100,
      remainder: 179,
    });
  });

  it('several vouchers, the last one capped at what is left', () => {
    const r = gv.allocate(279, [
      { id: 'a', amount: 200 },
      { id: 'b', amount: 150 },
    ]);
    expect(r.lines).toEqual([
      { id: 'a', amount: 200 },
      { id: 'b', amount: 79 },
    ]);
    expect(r.remainder).toBe(0);
  });

  it('a voucher that covers everything leaves nothing for the card', () => {
    expect(gv.allocate(119.9, [{ id: 'a', amount: 500 }])).toMatchObject({
      covered: 119.9,
      remainder: 0,
    });
  });

  it('works in agorot', () => {
    expect(
      gv.allocate(0.3, [
        { id: 'a', amount: 0.1 },
        { id: 'b', amount: 0.2 },
      ]).remainder
    ).toBe(0);
  });

  it('the default amount is the lower of the balance and what is due', () => {
    expect(gv.defaultAmount(500, 279)).toBe(279);
    expect(gv.defaultAmount(50.5, 279)).toBe(50.5);
    expect(gv.defaultAmount(0, 279)).toBe(0);
  });

  it('the buyer may only lower the amount', () => {
    expect(gv.cleanAmount(100, 150)).toBe(100);
    expect(gv.cleanAmount(150, 150)).toBe(150);
    expect(gv.cleanAmount(150.01, 150)).toBe(null);
    expect(gv.cleanAmount(0, 150)).toBe(null);
    expect(gv.cleanAmount(-5, 150)).toBe(null);
    expect(gv.cleanAmount(1.005, 150)).toBe(null);
    expect(gv.cleanAmount('x', 150)).toBe(null);
  });
});

function fakeClient(script) {
  const sent = [];
  return {
    sent,
    addTransaction: vi.fn(async (args) => {
      sent.push(args);
      const step = script.add.shift();
      if (step instanceof Error) throw step;
      return step;
    }),
    // Recovery reads the voucher's HISTORY (GetLastTransactions), never
    // GetLastOperation: live, the latter did not see our own transactions.
    getLastTransactions: vi.fn(async () => {
      const step = (script.history || []).shift();
      if (step instanceof Error) throw step;
      return step;
    }),
    getLastOperation: vi.fn(async () => {
      throw new Error('recovery must not use GetLastOperation');
    }),
  };
}

// One page of the voucher's history, newest first; amounts in SHEKELS.
const hist = (rows, records = 10) => ({ transactions: rows, records });
const row = (posTranId, approved, over = {}) => ({
  tranId: '901',
  posTranId,
  approved,
  isActive: true,
  deletedDate: null,
  ...over,
});
const someoneElse = row('OTHER-SHOP-7', 50, { tranId: '555' });

const ok = (approved, id = '900') => ({
  ok: true,
  approved,
  mltpTransactionId: id,
  companyId: 1006,
});

describe('redeeming one voucher', () => {
  const base = {
    code: '101614724667',
    amount: 100,
    total: 279,
    orderRef: 'DG-1028',
    line: 1,
    wait: async () => {},
  };

  it('a full approval', async () => {
    const client = fakeClient({ add: [ok(100)], history: [] });
    const r = await gv.redeemOne({ client, ...base });
    expect(r).toMatchObject({
      status: 'redeemed',
      approved: 100,
      mltpTransactionId: '900',
      posTranId: 'DG-1028-1-1',
    });
    expect(client.sent[0]).toEqual({
      cardCode: base.code,
      posTranId: 'DG-1028-1-1',
      amount: 100,
      total: 279,
    });
  });

  it('a refusal takes nothing and is not retried', async () => {
    const client = fakeClient({ add: [{ ok: false, error: 'כרטיס לא פעיל' }], history: [] });
    expect(await gv.redeemOne({ client, ...base })).toMatchObject({
      status: 'refused',
      error: 'כרטיס לא פעיל',
    });
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
  });

  it('a timeout that DID go through is found in the history by its own PosTranId, never sent again', async () => {
    const client = fakeClient({
      add: [uncertain()],
      history: [hist([row('DG-1028-1-1', 100, { tranId: '901' }), someoneElse])],
    });
    const r = await gv.redeemOne({ client, ...base });
    expect(r).toMatchObject({ status: 'redeemed', approved: 100, mltpTransactionId: '901' });
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
    expect(client.getLastOperation).not.toHaveBeenCalled();
  });

  // The history is in shekels (ApprovedSum 1.5 for 1.50 ₪), like the rest of the
  // rules; agorot exist only on the wire of the other calls.
  it('the amount found is taken in shekels', async () => {
    const client = fakeClient({ add: [uncertain()], history: [hist([row('DG-1028-1-1', 1.5)])] });
    expect((await gv.redeemOne({ client, ...base, amount: 1.5 })).approved).toBe(1.5);
  });

  it('a timeout that never arrived is tried once more under a NEW PosTranId', async () => {
    const client = fakeClient({
      add: [uncertain(), ok(100, '902')],
      history: [hist([someoneElse]), hist([someoneElse])],
    });
    const r = await gv.redeemOne({ client, ...base });
    expect(r).toMatchObject({ status: 'redeemed', posTranId: 'DG-1028-1-2' });
    expect(client.sent.map((s) => s.posTranId)).toEqual(['DG-1028-1-1', 'DG-1028-1-2']);
  });

  // Live behaviour of GetLastOperation (2026-12-20): code 176 "nothing found" right
  // after our own successful AddTransaction. Trusting it resent the redemption.
  // The history shows it, so nothing is resent.
  it('a redemption GetLastOperation cannot see is still found, and not sent twice', async () => {
    const client = fakeClient({
      add: [uncertain(), ok(100, '999')],
      history: [hist([row('DG-1028-1-1', 100, { tranId: '904' })])],
    });
    client.getLastOperation.mockResolvedValue({ found: false });
    const r = await gv.redeemOne({ client, ...base });
    expect(r).toMatchObject({ status: 'redeemed', mltpTransactionId: '904' });
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
  });

  it('our row found but cancelled since: unknown, nothing resent', async () => {
    const client = fakeClient({
      add: [uncertain()],
      history: [
        hist([row('DG-1028-1-1', 100, { isActive: false, deletedDate: '2026-12-20T10:00:00' })]),
      ],
    });
    expect((await gv.redeemOne({ client, ...base })).status).toBe('unknown');
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
  });

  // A full page may have pushed our (older) row out: absence is not proven.
  it('a full history without our row is no proof: unknown, nothing resent', async () => {
    const full = Array.from({ length: 3 }, (_, i) => row('OTHER-' + i, 10));
    const client = fakeClient({ add: [uncertain()], history: [hist(full, 3)] });
    expect((await gv.redeemOne({ client, ...base })).status).toBe('unknown');
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
  });

  // Review #788 (7): "not there" right after a timeout can mean "still on its way
  // inside Multipass". Read it back once more after a pause, before any resend.
  it('waits and looks again before resending, and finds the slow one', async () => {
    const wait = vi.fn(async () => {});
    const client = fakeClient({
      add: [uncertain()],
      history: [
        hist([someoneElse]),
        hist([row('DG-1028-1-1', 100, { tranId: '903' }), someoneElse]),
      ],
    });
    const r = await gv.redeemOne({ client, ...base, wait, recheckMs: 2500 });
    expect(r).toMatchObject({ status: 'redeemed', mltpTransactionId: '903' });
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(2500);
  });

  it('a recovery lookup that fails too leaves the outcome unknown, and nothing is retried', async () => {
    const client = fakeClient({ add: [uncertain()], history: [uncertain()] });
    expect((await gv.redeemOne({ client, ...base })).status).toBe('unknown');
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
  });

  it('two timeouts that never arrived stop at two attempts', async () => {
    const client = fakeClient({
      add: [uncertain(), uncertain()],
      history: [hist([]), hist([]), hist([]), hist([])],
    });
    expect((await gv.redeemOne({ client, ...base })).status).toBe('unknown');
    expect(client.addTransaction).toHaveBeenCalledTimes(2);
  });

  it('records each attempt before it is sent', async () => {
    const persist = vi.fn();
    const client = fakeClient({
      add: [uncertain(), ok(100)],
      history: [hist([]), hist([])],
    });
    await gv.redeemOne({ client, ...base, persist });
    expect(persist.mock.calls.map(([s]) => s.pos_tran_id)).toEqual(['DG-1028-1-1', 'DG-1028-1-2']);
  });

  it('PosTranId stays within 50 characters', () => {
    expect(gv.posTranId('x'.repeat(80), 12, 2).length).toBeLessThanOrEqual(50);
  });
});

describe('redeeming every voucher on an order', () => {
  const lines = [
    { code: '101614724667', amount: 100, company_id: 1006 },
    { code: '111863797883', amount: 79, company_id: 1006 },
  ];
  const at = () => new Date('2026-12-01T10:00:00Z');

  it('all approved: nothing missing, only the last four digits are kept', async () => {
    const client = fakeClient({ add: [ok(100, '1'), ok(79, '2')], history: [] });
    const r = await gv.redeemAll({ client, lines, total: 279, orderRef: 'DG-9', now: at });
    expect(r.missing).toBe(0);
    expect(r.records.map((x) => [x.last4, x.approved, x.status, x.mltp_tx_id])).toEqual([
      ['4667', 100, 'redeemed', '1'],
      ['7883', 79, 'redeemed', '2'],
    ]);
    expect(JSON.stringify(r.records)).not.toContain('101614724667');
    expect(r.records[0].redeemed_at).toBe('2026-12-01T10:00:00.000Z');
  });

  // ResultId 0 is not "all of it": ApprovedSum is. A short first voucher stops
  // the later ones, so no more is spent before the gap is found.
  it('a partial approval reports what is missing and spends nothing after it', async () => {
    const client = fakeClient({ add: [ok(60, '1')], history: [] });
    const r = await gv.redeemAll({ client, lines, total: 279, orderRef: 'DG-9', now: at });
    expect(r.missing).toBe(119);
    expect(r.records.map((x) => x.status)).toEqual(['redeemed', 'not_attempted']);
    expect(client.addTransaction).toHaveBeenCalledTimes(1);
  });

  // Review #788 (1): each line's record reaches the store BEFORE the next line is
  // sent, so a restart between two lines can never forget one that went through.
  it('hands each record over before the next line is sent', async () => {
    const order = [];
    const client = fakeClient({ add: [ok(100, '1'), ok(79, '2')], history: [] });
    client.addTransaction.mockImplementation(async (args) => {
      order.push('send ' + args.posTranId);
      return args.posTranId.endsWith('-1-1') ? ok(100, '1') : ok(79, '2');
    });
    await gv.redeemAll({
      client,
      lines,
      total: 279,
      orderRef: 'DG-9',
      onRecord: (i, rec) => order.push('record ' + i + ' ' + rec.status),
    });
    expect(order).toEqual([
      'send DG-9-1-1',
      'record 0 redeemed',
      'send DG-9-2-1',
      'record 1 redeemed',
    ]);
  });

  it('a refused voucher counts as missing in full', async () => {
    const client = fakeClient({ add: [{ ok: false, error: 'אין יתרה' }], history: [] });
    const r = await gv.redeemAll({
      client,
      lines: lines.slice(0, 1),
      total: 279,
      orderRef: 'DG-9',
    });
    expect(r).toMatchObject({
      missing: 100,
      records: [{ status: 'refused', error: 'אין יתרה', approved: 0 }],
    });
  });

  it('what an order has taken, net of what went back', () => {
    expect(
      gv.redeemedTotal([
        { status: 'redeemed', approved: 100, refunds: [{ amount: 30 }] },
        { status: 'cancelled', approved: 50, refunds: [] },
        { status: 'refused', approved: 0 },
      ])
    ).toBe(70);
  });
});

// BUYME: the buyer and the owner see Multipass's own words, cleaned.
describe("Multipass's own text (textFor)", () => {
  it('strips <br> and other tags, collapses whitespace and trims', () => {
    expect(gv.textFor('כרטיס לא מאוקטב <br>')).toBe('כרטיס לא מאוקטב');
    expect(gv.textFor('<b>שגיאה</b><br/>\n  נסו   שוב <br />')).toBe('שגיאה נסו שוב');
    expect(gv.textFor('עדיין &lt;br&gt; מקודד')).toBe('עדיין מקודד');
    expect(gv.textFor('a\u0000b\tc')).toBe('a b c');
  });

  it('caps at 200 characters', () => {
    const t = gv.textFor('א'.repeat(500));
    expect(t.length).toBe(200);
    expect(t.endsWith('…')).toBe(true);
  });

  it('never echoes a voucher number (any run of eight or more digits)', () => {
    expect(gv.textFor('השובר 1016123456789012 לא פעיל')).toBe('השובר •••• לא פעיל');
    // Short numbers (an error code, an amount) stay.
    expect(gv.textFor('שגיאה 34, יתרה 120')).toBe('שגיאה 34, יתרה 120');
  });

  it('reads a reply: ErrorMessage first, then ResultMessage, else nothing', () => {
    expect(gv.textFor({ error: 'נדחה <br>', resultMessage: 'אחר' })).toBe('נדחה');
    expect(gv.textFor({ error: '', resultMessage: 'בהודעת התוצאה' })).toBe('בהודעת התוצאה');
    expect(gv.textFor({ error: null, resultMessage: '' })).toBe('');
    expect(gv.textFor(null)).toBe('');
    expect(gv.textFor(' <br> ')).toBe('');
  });
});

describe('the buyer message when vouchers come up short (shortMessage)', () => {
  const interpolate = (t, v) => t.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
  const copy = {
    short: 'השלימו באשראי',
    partial: 'אושרו {approved} מתוך {requested}',
    interpolate,
  };

  it("Multipass's text for a refused line, then what happens next", () => {
    const records = [
      { status: 'redeemed', requested: 20, approved: 20 },
      { status: 'refused', requested: 59, approved: 0, error: 'כרטיס לא מאוקטב' },
      { status: 'not_attempted', requested: 10, approved: 0 },
    ];
    expect(gv.shortMessage(records, copy)).toBe('כרטיס לא מאוקטב — השלימו באשראי');
  });

  it('a partial approval with no text says how much of how much', () => {
    const records = [{ status: 'redeemed', requested: 79, approved: 60 }];
    expect(gv.shortMessage(records, copy)).toBe('אושרו 60 מתוך 79 — השלימו באשראי');
  });

  it('a partial approval Multipass explained: the amounts, and its words beside them', () => {
    const records = [{ status: 'redeemed', requested: 79, approved: 60, note: 'אושר חלקית' }];
    expect(gv.shortMessage(records, copy)).toBe('אושרו 60 מתוך 79 (אושר חלקית) — השלימו באשראי');
  });

  it('falls back to the settings message alone when Multipass said nothing', () => {
    expect(gv.shortMessage([{ status: 'refused', requested: 79, approved: 0 }], copy)).toBe(
      'השלימו באשראי'
    );
    expect(gv.shortMessage([{ status: 'unknown', requested: 79, approved: 0 }], copy)).toBe(
      'השלימו באשראי'
    );
  });
});

describe('redeeming keeps Multipass text, cleaned', () => {
  it('a refusal records the cleaned ErrorMessage, and a partial approval its ResultMessage', async () => {
    const client = {
      addTransaction: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          approved: 30,
          mltpTransactionId: '9',
          resultMessage: 'אושר <br> חלקית',
        })
        .mockResolvedValueOnce({ ok: false, resultId: 34, error: 'כרטיס לא מאוקטב <br>' }),
      getLastTransactions: vi.fn(),
    };
    const out = await gv.redeemAll({
      client,
      lines: [
        { code: '1016000000000001', amount: 40 },
        { code: '1016000000000002', amount: 39 },
      ],
      total: 79,
      orderRef: 'D-1-r1',
    });
    // The first came up short, so the second is not attempted.
    expect(out.records[0]).toMatchObject({ approved: 30, note: 'אושר חלקית' });
    expect(out.records[1].status).toBe('not_attempted');

    const refused = await gv.redeemAll({
      client: { addTransaction: async () => ({ ok: false, error: 'כרטיס לא מאוקטב <br>' }) },
      lines: [{ code: '1016000000000003', amount: 10 }],
      total: 10,
      orderRef: 'D-2-r1',
    });
    expect(refused.records[0]).toMatchObject({ status: 'refused', error: 'כרטיס לא מאוקטב' });
  });
});

describe('which companies are accepted (companyAllowed), and redeemAll refusing the others', () => {
  it('matches the list and fails closed on anything missing or odd', () => {
    expect(gv.companyAllowed(1006, [1006])).toBe(true);
    expect(gv.companyAllowed('1006', [1006])).toBe(true);
    expect(gv.companyAllowed(1321, [1006])).toBe(false);
    for (const id of [null, undefined, '', 'x', 1006.5])
      expect(gv.companyAllowed(id, [1006])).toBe(false);
    for (const list of [[], null, undefined, '1006'])
      expect(gv.companyAllowed(1006, list)).toBe(false);
  });

  it('a foreign line is recorded refused with the text, never sent, and later lines are not attempted', async () => {
    const client = { addTransaction: vi.fn(), getLastTransactions: vi.fn() };
    const out = await gv.redeemAll({
      client,
      lines: [
        { code: '1111222233334444', amount: 30, company_id: 1321 },
        { code: '5555666677778888', amount: 20, company_id: 1006 },
      ],
      total: 50,
      orderRef: 'DG-1',
      foreign: (l) => (gv.companyAllowed(l.company_id, [1006]) ? '' : 'לא של BUYME'),
    });
    expect(client.addTransaction).not.toHaveBeenCalled();
    expect(out.records.map((r) => [r.last4, r.status, r.error])).toEqual([
      ['4444', 'refused', 'לא של BUYME'],
      ['8888', 'not_attempted', undefined],
    ]);
    expect(out.missing).toBe(50);
  });
});
