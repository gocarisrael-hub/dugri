// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The Multipass SOAP client (server/multipass.js). The replies below are the
// PDF's own examples ("Multipass Standard POS WS Interface", appendix B), trimmed
// to the fields we read. No network: fetch is stubbed.
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mp = require(path.join(__dirname, '..', '..', 'server', 'multipass.js'));

const ENV = {
  MULTIPASS_URL: 'https://mp.test.example/GenericTransactionsService.asmx',
  MULTIPASS_ORG_ID: '44',
  MULTIPASS_USER: 'pos-user',
  MULTIPASS_PASSWORD: 'pw-secret-<&>',
  MULTIPASS_POS_ID: '11281',
};
const CARD = '101614724667';

const envelope = (inner) =>
  '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"' +
  ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soap:Body>' +
  inner +
  '</soap:Body></soap:Envelope>';

const addReply = (over = {}) => {
  const f = {
    ResultId: 0,
    ApprovedSum: 150,
    MltpTransactionId: 3639770,
    CompanyId: 1006,
    UpdatedBugdet: 1156208,
    ErrorMessage: '',
    ...over,
  };
  return envelope(
    '<AddTransactionResponse xmlns="https://wsSec1.mltp.co.il/GenericTransactionsService.asmx"><AddTransactionResult>' +
      `<ResultId>${f.ResultId}</ResultId>` +
      '<ResultMessage>10161472 :כרטיס&lt;br&gt;3639770 :אסמכתא&lt;br&gt;יתרת תקציב: 11562.08 שח&lt;br&gt;</ResultMessage>' +
      `<ApprovedSum>${f.ApprovedSum}</ApprovedSum>` +
      `<MltpTransactionId>${f.MltpTransactionId}</MltpTransactionId>` +
      `<CompanyId>${f.CompanyId}</CompanyId><CardId>0</CardId>` +
      (f.ErrorMessage ? `<ErrorMessage>${f.ErrorMessage}</ErrorMessage>` : '<ErrorMessage />') +
      `<UserDetails /><TranDateTime>2023-05-10T10:06:48.5331693+03:00</TranDateTime><UpdatedBugdet>${f.UpdatedBugdet}</UpdatedBugdet>` +
      '<TransactionSum>150</TransactionSum><OperationCode>rcAddTransaction</OperationCode>' +
      (f.PosTranId ? `<PosTranId>${f.PosTranId}</PosTranId>` : '<PosTranId />') +
      '</AddTransactionResult></AddTransactionResponse>'
  );
};

let calls;
let replies;

function reply(body, status = 200) {
  replies.push({ body, status });
}

beforeEach(() => {
  Object.assign(process.env, ENV);
  calls = [];
  replies = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, opts) => {
      calls.push({ url, opts });
      const r = replies.shift();
      if (!r) throw new Error('no stubbed reply');
      if (r.hang) {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }
      return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body };
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of [...Object.keys(ENV), 'MULTIPASS_TIMEOUT_MS']) delete process.env[k];
});

const sentField = (i, name) => mp.readTag(calls[i].opts.body, name);

describe('configuration', () => {
  it('is configured only when every MULTIPASS_* variable is set; there is no default URL', () => {
    expect(mp.isConfigured()).toBe(true);
    for (const k of Object.keys(ENV)) {
      const saved = process.env[k];
      delete process.env[k];
      expect(mp.isConfigured()).toBe(false);
      process.env[k] = saved;
    }
  });

  it('refuses to call anything when not configured, without touching the network', async () => {
    delete process.env.MULTIPASS_URL;
    await expect(mp.getBudget(CARD)).rejects.toThrow(/not configured/);
    expect(calls).toHaveLength(0);
  });
});

// The unit is the one mistake that turns a 200 ₪ voucher into 2 ₪. The PDF's
// example: TranSum 150 → ApprovedSum 150 and a balance of 1156208 shown as
// "11562.08 שח", i.e. agorot on the wire.
describe('amounts are agorot on the wire, shekels everywhere else', () => {
  it('pins the unit', () => {
    expect(mp.AGOROT_PER_NIS).toBe(100);
    expect(mp.toAgorot(40)).toBe(4000);
    expect(mp.toAgorot(200)).toBe(20000);
    expect(mp.toAgorot(19.9)).toBe(1990);
    expect(mp.fromAgorot(1156208)).toBe(11562.08);
  });

  it('refuses a fraction of an agora rather than round a charge', () => {
    expect(() => mp.toAgorot(1.005)).toThrow();
    expect(() => mp.toAgorot('abc')).toThrow();
  });

  it('a 200 ₪ redemption goes out as 20000 and the reply comes back in shekels', async () => {
    reply(addReply({ ApprovedSum: 20000, UpdatedBugdet: 0 }));
    const r = await mp.addTransaction({
      cardCode: CARD,
      posTranId: 'DG-1-1',
      amount: 200,
      total: 279,
    });
    expect(sentField(0, 'TranValue')).toBe('20000');
    expect(sentField(0, 'TranSum')).toBe('27900');
    expect(r.approved).toBe(200);
    expect(r.balance).toBe(0);
  });
});

describe('the request', () => {
  it('is a SOAP 1.1 AddTransaction with the fields the PDF requires', async () => {
    reply(addReply());
    await mp.addTransaction({ cardCode: CARD, posTranId: 'DG-1028-1', amount: 1.5, total: 1.5 });
    const { url, opts } = calls[0];
    expect(url).toBe(ENV.MULTIPASS_URL);
    expect(opts.method).toBe('POST');
    expect(opts.headers['Content-Type']).toMatch(/^text\/xml/);
    expect(opts.headers.SOAPAction).toBe(`"${mp.NS}/AddTransaction"`);
    expect(opts.body).toContain(`<AddTransaction xmlns="${mp.NS}"><tranInfo>`);
    const expected = {
      OrganizationID: '44',
      OrganizationUserName: 'pos-user',
      OrganizationPassword: 'pw-secret-<&>',
      CardId: '0',
      CardCode: CARD,
      PinNumber: '0',
      PosId: '11281',
      PosTranId: 'DG-1028-1',
      TranType: 'S',
      IsMaster: 'N',
      MasterAmount: '0',
      TranValue: '150',
      TranSum: '150',
      TransactionId: '0',
    };
    for (const [k, v] of Object.entries(expected)) expect(sentField(0, k), k).toBe(v);
    expect(sentField(0, 'PosDateTime')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  });

  it('escapes what it sends', async () => {
    reply(addReply());
    await mp.addTransaction({ cardCode: CARD, posTranId: 'a<b>&c', amount: 1 });
    expect(calls[0].opts.body).toContain('<PosTranId>a&lt;b&gt;&amp;c</PosTranId>');
    expect(calls[0].opts.body).toContain(
      '<OrganizationPassword>pw-secret-&lt;&amp;&gt;</OrganizationPassword>'
    );
  });

  it('stamps PosDateTime in Israel time', () => {
    expect(mp.posDateTime(new Date('2026-07-01T09:00:00Z'))).toBe('2026-07-01T12:00:00');
    expect(mp.posDateTime(new Date('2026-12-01T09:00:00Z'))).toBe('2026-12-01T11:00:00');
  });

  it('checks its own arguments before sending', async () => {
    await expect(
      mp.addTransaction({ cardCode: CARD, posTranId: 'x', amount: 0 })
    ).rejects.toThrow();
    await expect(
      mp.addTransaction({ cardCode: CARD, posTranId: 'x', amount: 50, total: 40 })
    ).rejects.toThrow();
    await expect(
      mp.addTransaction({ cardCode: CARD, posTranId: 'x'.repeat(51), amount: 1 })
    ).rejects.toThrow(/PosTranId/);
    await expect(mp.deleteTransaction('12a')).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe('replies', () => {
  it('a full approval', async () => {
    reply(addReply());
    const r = await mp.addTransaction({ cardCode: CARD, posTranId: 'p', amount: 1.5 });
    expect(r).toMatchObject({
      ok: true,
      resultId: 0,
      approved: 1.5,
      mltpTransactionId: '3639770',
      companyId: 1006,
      balance: 11562.08,
    });
    expect(r.resultMessage).toContain('<br>');
  });

  // ResultId 0 is not "money moved": ApprovedSum is.
  it('a partial approval reports what was actually taken', async () => {
    reply(addReply({ ApprovedSum: 6000 }));
    const r = await mp.addTransaction({ cardCode: CARD, posTranId: 'p', amount: 100 });
    expect(r.ok).toBe(true);
    expect(r.approved).toBe(60);
  });

  it('a refusal is a definite { ok: false } with the error text, not a throw', async () => {
    reply(
      addReply({ ResultId: 7, ApprovedSum: 0, MltpTransactionId: 0, ErrorMessage: 'כרטיס לא פעיל' })
    );
    const r = await mp.addTransaction({ cardCode: '111863716278', posTranId: 'p', amount: 10 });
    expect(r).toMatchObject({ ok: false, resultId: 7, error: 'כרטיס לא פעיל' });
    // ResultMessage travels too: some replies explain themselves there.
    expect(r.resultMessage).toContain('יתרת תקציב');
  });

  it('GetBudget reads the balance and the company, and charges nothing', async () => {
    reply(
      envelope(
        '<GetBudgetResponse xmlns="x"><GetBudgetResult><ResultId>0</ResultId><ResultMessage /><MltpTransactionId>0</MltpTransactionId>' +
          '<CompanyId>1321</CompanyId><ClientName>בדיקות</ClientName><ErrorMessage /><UserDetails />' +
          '<UpdatedBugdet>1156208</UpdatedBugdet><OperationCode>rcGetBudget</OperationCode></GetBudgetResult></GetBudgetResponse>'
      )
    );
    const r = await mp.getBudget(CARD);
    expect(r).toMatchObject({ ok: true, balance: 11562.08, companyId: 1321, clientName: 'בדיקות' });
    expect(calls[0].opts.headers.SOAPAction).toBe(`"${mp.NS}/GetBudget"`);
    expect(sentField(0, 'TranValue')).toBe(null);
  });

  it('a refund sends negative sums (the PDF example) and reads a negative approval', async () => {
    reply(addReply({ ApprovedSum: -150, MltpTransactionId: 3639873 }));
    const r = await mp.refund({ cardCode: CARD, posTranId: 'DG-1-r1', amount: 1.5 });
    expect(sentField(0, 'TranSum')).toBe('-150');
    expect(sentField(0, 'TranValue')).toBe('-150');
    expect(sentField(0, 'TranType')).toBe('S');
    expect(r).toMatchObject({ ok: true, approved: -1.5, mltpTransactionId: '3639873' });
  });

  it('DeleteTransaction sends the Multipass transaction id', async () => {
    reply(
      envelope(
        '<DeleteTransactionResponse xmlns="x"><DeleteTransactionResult><ResultId>0</ResultId>' +
          '<MltpTransactionId>3639770</MltpTransactionId><ErrorMessage /></DeleteTransactionResult></DeleteTransactionResponse>'
      )
    );
    const r = await mp.deleteTransaction('3639770');
    expect(sentField(0, 'TransactionId')).toBe('3639770');
    expect(sentField(0, 'CardCode')).toBe(null);
    expect(r).toEqual({ ok: true, resultId: 0, error: null, resultMessage: '' });
  });

  it('a field outside the Result element is never read as part of the reply', async () => {
    reply(
      '<soap:Envelope><soap:Header><ResultId>0</ResultId></soap:Header><soap:Body>' +
        '<DeleteTransactionResponse><DeleteTransactionResult><ResultId>12</ResultId><ErrorMessage>לא ניתן</ErrorMessage>' +
        '</DeleteTransactionResult></DeleteTransactionResponse></soap:Body></soap:Envelope>'
    );
    expect(await mp.deleteTransaction('1')).toEqual({
      ok: false,
      resultId: 12,
      error: 'לא ניתן',
      resultMessage: '',
    });
  });
});

describe('getLastOperation (timeout recovery)', () => {
  const lastOp = (code, extra = '') =>
    envelope(
      `<GetLastOperationResponse xmlns="x"><GetLastOperationResult><ResultId>0</ResultId><OperationCode>${code}</OperationCode>${extra}` +
        '</GetLastOperationResult></GetLastOperationResponse>'
    );

  it('finds an AddTransaction that went through, with our PosTranId', async () => {
    reply(
      lastOp(
        'rcAddTransaction',
        '<ApprovedSum>5000</ApprovedSum><MltpTransactionId>991</MltpTransactionId><CompanyId>1006</CompanyId><PosTranId>DG-7-1</PosTranId>'
      )
    );
    const r = await mp.getLastOperation(CARD);
    expect(r).toMatchObject({
      found: true,
      operation: 'rcAddTransaction',
      ok: true,
      approved: 50,
      mltpTransactionId: '991',
      posTranId: 'DG-7-1',
    });
    expect(calls[0].opts.headers.SOAPAction).toBe(`"${mp.NS}/GetLastOperation"`);
  });

  it('reads the numeric code too', async () => {
    reply(lastOp('1', '<ApprovedSum>100</ApprovedSum><PosTranId>p</PosTranId>'));
    expect((await mp.getLastOperation(CARD)).operation).toBe(mp.OP_ADD_TRANSACTION);
  });

  it('a refused original reads as found and refused', async () => {
    reply(
      envelope(
        '<GetLastOperationResponse><GetLastOperationResult><ResultId>5</ResultId><OperationCode>rcAddTransaction</OperationCode>' +
          '<ErrorMessage>ספק לא מורשה</ErrorMessage><PosTranId>p</PosTranId></GetLastOperationResult></GetLastOperationResponse>'
      )
    );
    expect(await mp.getLastOperation(CARD)).toMatchObject({
      found: true,
      ok: false,
      error: 'ספק לא מורשה',
    });
  });

  // The lookup ITSELF refused: no OperationCode at all. That is no answer about the
  // redemption, so it is an unknown outcome, never "found, refused" (which a caller
  // would take as safe to retry).
  it('a refused lookup throws as uncertain', async () => {
    reply(
      envelope(
        '<GetLastOperationResponse><GetLastOperationResult><ResultId>9</ResultId><ErrorMessage>שגיאה</ErrorMessage>' +
          '</GetLastOperationResult></GetLastOperationResponse>'
      )
    );
    await expect(mp.getLastOperation(CARD)).rejects.toMatchObject({ uncertain: true });
  });

  it('nothing in the last 10 minutes is { found: false }', async () => {
    reply(lastOp('rcGetLastOperation'));
    expect(await mp.getLastOperation(CARD)).toEqual({ found: false });
    reply(lastOp('29'));
    expect(await mp.getLastOperation(CARD)).toEqual({ found: false });
  });
});

// The voucher's history: how recovery finds our own transaction. Shapes as the test
// service answered from staging on 2026-12-20 (and the PDF's appendix example).
describe('getLastTransactions (recovery)', () => {
  const history = (rows, resultId = 0) =>
    envelope(
      '<GetLastTransactionsResponse xmlns="https://wsSec1.mltp.co.il/GenericTransactionsService.asmx"><GetLastTransactionsResult>' +
        `<ResultId>${resultId}</ResultId><ResultMessage />` +
        (rows == null ? '' : '<lstHistoryTranInfo>' + rows.join('') + '</lstHistoryTranInfo>') +
        '</GetLastTransactionsResult></GetLastTransactionsResponse>'
    );
  const tx = ({ id, pos, approved, active = true, deleted = null, type = 'עסקה' }) =>
    '<HistoryTranInfo>' +
    `<TranId>${id}</TranId><EmpId>10161472</EmpId><LoadActualSum>0</LoadActualSum>` +
    `<ApprovedSum>${approved}</ApprovedSum><Discount>0</Discount><GrossSum>${approved}</GrossSum>` +
    `<TranPrice>${approved}</TranPrice><Budget>122.96</Budget><ActivityDate>2026-12-20T10:06:47.737</ActivityDate>` +
    (deleted ? `<DeletedDate>${deleted}</DeletedDate>` : '<DeletedDate xsi:nil="true" />') +
    `<IsActive>${active}</IsActive><SupplierName>ספק בדיקות ממשקים</SupplierName>` +
    `<OperationType>${type}</OperationType><PosTranId>${pos}</PosTranId>` +
    '</HistoryTranInfo>';

  it('asks by card code for N rows, and reads each row in SHEKELS', async () => {
    reply(
      history([
        tx({ id: 3639873, pos: 'DG-1-abc-1-2', approved: -1.5 }),
        tx({
          id: 3639770,
          pos: 'DG-1-abc-1-1',
          approved: 1,
          active: false,
          deleted: '2026-12-20T10:30:00',
          type: 'עסקה + ביטול עסקה',
        }),
      ])
    );
    const r = await mp.getLastTransactions(CARD, { records: 3 });
    expect(calls[0].opts.headers.SOAPAction).toBe(`"${mp.NS}/GetLastTransactions"`);
    for (const [k, v] of Object.entries({
      CardId: '0',
      CardCode: CARD,
      PinNumber: '0',
      RecordsNumToShow: '3',
    })) {
      expect(sentField(0, k), k).toBe(v);
    }
    expect(r.records).toBe(3);
    expect(r.transactions).toEqual([
      expect.objectContaining({
        tranId: '3639873',
        posTranId: 'DG-1-abc-1-2',
        approved: -1.5,
        isActive: true,
        deletedDate: null,
      }),
      expect.objectContaining({
        tranId: '3639770',
        posTranId: 'DG-1-abc-1-1',
        approved: 1,
        isActive: false,
        deletedDate: '2026-12-20T10:30:00',
        operationType: 'עסקה + ביטול עסקה',
        budget: 122.96,
      }),
    ]);
  });

  it('defaults to ten rows', async () => {
    reply(history([]));
    expect((await mp.getLastTransactions(CARD)).records).toBe(10);
    expect(sentField(0, 'RecordsNumToShow')).toBe('10');
  });

  it('an empty history is an empty list', async () => {
    reply(history(null));
    expect((await mp.getLastTransactions(CARD)).transactions).toEqual([]);
  });

  it('a refused lookup throws as uncertain: it says nothing about our call', async () => {
    reply(history(null, 7));
    await expect(mp.getLastTransactions(CARD)).rejects.toMatchObject({ uncertain: true });
  });
});

// What the test service really answered right after our own successful
// AddTransaction (2026-12-20): GetLastOperation is blind to it. Pinned so nobody
// puts it back on the recovery path believing the PDF.
describe('getLastOperation, as it behaves live', () => {
  it('answers 176 / rcGetLastOperation "nothing found" — which is why recovery does not use it', async () => {
    reply(
      envelope(
        '<GetLastOperationResponse><GetLastOperationResult><ResultId>176</ResultId><OperationCode>rcGetLastOperation</OperationCode>' +
          '<ErrorMessage>לא נמצאו פעולות מקופה זו וכרטיס זה מהזמן האחרון</ErrorMessage></GetLastOperationResult></GetLastOperationResponse>'
      )
    );
    expect(await mp.getLastOperation(CARD)).toEqual({ found: false });
  });
});

describe('an unknown outcome throws, and never leaks a secret', () => {
  const secrets = [ENV.MULTIPASS_PASSWORD, ENV.MULTIPASS_USER, CARD];
  async function thrown(p) {
    try {
      await p;
    } catch (e) {
      return e;
    }
    throw new Error('did not throw');
  }
  const clean = (e) => {
    expect(e).toBeInstanceOf(mp.MultipassError);
    expect(e.uncertain).toBe(true);
    for (const s of secrets) expect(e.message).not.toContain(s);
  };

  it('a timeout', async () => {
    process.env.MULTIPASS_TIMEOUT_MS = '20';
    replies.push({ hang: true });
    const e = await thrown(mp.addTransaction({ cardCode: CARD, posTranId: 'p', amount: 1 }));
    expect(e.message).toMatch(/timed out/);
    clean(e);
  });

  it('a network error', async () => {
    globalThis.fetch.mockRejectedValueOnce(
      Object.assign(new Error('ECONNRESET ' + CARD), { name: 'TypeError' })
    );
    const e = await thrown(mp.getBudget(CARD));
    clean(e);
  });

  it('an HTTP error page (a WAF block, a proxy page)', async () => {
    reply('<html><title>Attention Required! | Cloudflare</title></html>', 403);
    const e = await thrown(mp.getBudget(CARD));
    expect(e.message).toMatch(/http 403/);
    clean(e);
  });

  it('a SOAP fault', async () => {
    reply(
      envelope(
        '<soap:Fault><faultcode>soap:Server</faultcode><faultstring>Server was unable to process request.</faultstring></soap:Fault>'
      ),
      500
    );
    const e = await thrown(mp.addTransaction({ cardCode: CARD, posTranId: 'p', amount: 1 }));
    expect(e.message).toMatch(/fault: Server was unable/);
    clean(e);
  });

  it('a 200 that is not a reply', async () => {
    reply('<html>maintenance</html>');
    clean(await thrown(mp.getBudget(CARD)));
    reply(
      envelope(
        '<GetBudgetResponse><GetBudgetResult><ErrorMessage /></GetBudgetResult></GetBudgetResponse>'
      )
    );
    clean(await thrown(mp.getBudget(CARD)));
  });
});

describe('voucher codes', () => {
  it('normalizes what a buyer types: digits only, up to 40', () => {
    expect(mp.normalizeCode(' 1016 1472-4667 ')).toBe(CARD);
    expect(mp.normalizeCode('1'.repeat(40))).toBe('1'.repeat(40));
    expect(mp.normalizeCode('1'.repeat(41))).toBe(null);
    expect(mp.normalizeCode('12a4')).toBe(null);
    expect(mp.normalizeCode('')).toBe(null);
    expect(mp.normalizeCode(null)).toBe(null);
  });

  it('keeps the last four digits only', () => {
    expect(mp.last4(CARD)).toBe('4667');
  });
});
