// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

// BUYME gift vouchers (Multipass) through the real server: the checkout routes,
// pay/init, and redemption after a Tranzila charge settles. Multipass is an
// in-memory fake answering SOAP; Tranzila's report is a stub. Tests share one
// server and run in order.
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(__dirname, '..', '..', 'server');
const realFetch = globalThis.fetch;

const MP_URL = 'https://mp.test.example/GenericTransactionsService.asmx';
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// A fake siteverify: like the test secret, it passes any "ok-" token every time
// (so a refused replay can only be our own server's doing); "bad-" tokens fail;
// `down` is a network failure.
const ts = { calls: [], down: false };
const ENV = {
  PUBLIC_BASE_URL: 'https://test.dugri.example',
  PAYMENT_PROVIDER: 'tranzila',
  PAYMENT_ENV: 'production',
  TRANZILA_TERMINAL: 'fxptest',
  TRANZILA_APP_KEY: 'app-key',
  TRANZILA_SECRET: 'app-secret',
  TRANZILA_SWEEP_MIN_SPACING_MS: '1',
  MULTIPASS_URL: MP_URL,
  MULTIPASS_ORG_ID: '44',
  MULTIPASS_USER: 'pos-user',
  MULTIPASS_PASSWORD: 'pw-secret',
  MULTIPASS_POS_ID: '11281',
  MULTIPASS_TIMEOUT_MS: '200',
  GIFT_VOUCHER_RECHECK_MS: '0',
  // Cloudflare's documented always-pass test keys; siteverify itself is the fake below.
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  ADMIN_KEY: 'owner-key',
  STAFF_KEY: 'staff-key',
};
const PDF = 79;

let app;
let db;
let notify;
let settings;
let server;
let base;
let mpLib;

// --- a fake Multipass: balances in agorot, every AddTransaction recorded -------
const mp = {
  cards: {},
  sent: [],
  budgets: 0,
  tx: 1000,
  // Each card's history, newest first, as GetLastTransactions serves it (shekels).
  history: {},
  hangNext: false,
  budgetDelays: [],
};
function addHistory(code, row) {
  mp.history[code] = [row, ...(mp.history[code] || [])];
}
function mpReset() {
  mp.cards = {};
  mp.sent = [];
  mp.history = {};
  mp.hangNext = false;
  mp.budgets = 0;
  mp.budgetDelays = [];
  ts.calls = [];
  ts.down = false;
}
const field = (xml, n) => mpLib.readTag(xml, n);
// BUYME (1006) unless the card says otherwise; `company: null` sends no CompanyId.
const companyTag = (card) =>
  card.company === null ? '' : `<CompanyId>${card.company ?? 1006}</CompanyId>`;
function soap(method, inner) {
  return (
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>' +
    `<${method}Response xmlns="x"><${method}Result>${inner}</${method}Result></${method}Response>` +
    '</soap:Body></soap:Envelope>'
  );
}
function mpAnswer(body, action) {
  const method = action.replace(/"/g, '').split('/').pop();
  const code = field(body, 'CardCode');
  const card = mp.cards[code];
  if (method === 'GetBudget') {
    // As the test service answers an inactive card (2026-12-20), escaped markup and all.
    if (card && card.inactive)
      return soap(
        method,
        '<ResultId>34</ResultId><ResultMessage /><ErrorMessage>כרטיס לא מאוקטב &lt;br&gt;</ErrorMessage>'
      );
    if (card && card.silent) return soap(method, '<ResultId>9</ResultId><ErrorMessage />');
    if (!card)
      return soap(method, '<ResultId>3</ResultId><ErrorMessage>כרטיס לא קיים</ErrorMessage>');
    return soap(
      method,
      `<ResultId>0</ResultId><UpdatedBugdet>${card.balance}</UpdatedBugdet>${companyTag(card)}<ErrorMessage />`
    );
  }
  if (method === 'AddTransaction') {
    mp.sent.push({
      code,
      posTranId: field(body, 'PosTranId'),
      value: Number(field(body, 'TranValue')),
      sum: Number(field(body, 'TranSum')),
    });
    if (!card)
      return soap(method, '<ResultId>3</ResultId><ErrorMessage>כרטיס לא קיים</ErrorMessage>');
    if (card.refuseAdd)
      return soap(method, `<ResultId>12</ResultId><ErrorMessage>${card.refuseAdd}</ErrorMessage>`);
    const want = Number(field(body, 'TranValue'));
    // `cap`: Multipass approving less than asked although the balance covers it.
    const approved = Math.min(want, card.balance, card.cap == null ? Infinity : card.cap);
    card.balance -= approved;
    const id = ++mp.tx;
    const reply = `<ResultId>0</ResultId><ApprovedSum>${approved}</ApprovedSum><MltpTransactionId>${id}</MltpTransactionId>${companyTag(card)}<UpdatedBugdet>${card.balance}</UpdatedBugdet><ErrorMessage /><OperationCode>rcAddTransaction</OperationCode><PosTranId>${field(body, 'PosTranId')}</PosTranId>`;
    addHistory(code, { id, pos: field(body, 'PosTranId'), approved: approved / 100 });
    return soap(method, reply);
  }
  // As the test service behaves live (2026-12-20): blind to our own transactions.
  if (method === 'GetLastOperation') {
    return soap(
      method,
      '<ResultId>176</ResultId><OperationCode>rcGetLastOperation</OperationCode><ErrorMessage>לא נמצאו פעולות</ErrorMessage>'
    );
  }
  if (method === 'GetLastTransactions') {
    const n = Number(field(body, 'RecordsNumToShow')) || 10;
    const rows = (mp.history[code] || []).slice(0, n);
    return soap(
      method,
      '<ResultId>0</ResultId><lstHistoryTranInfo>' +
        rows
          .map(
            (r) =>
              `<HistoryTranInfo><TranId>${r.id}</TranId><ApprovedSum>${r.approved}</ApprovedSum>` +
              `<DeletedDate xsi:nil="true" /><IsActive>true</IsActive><PosTranId>${r.pos}</PosTranId></HistoryTranInfo>`
          )
          .join('') +
        '</lstHistoryTranInfo>'
    );
  }
  throw new Error('fake multipass: ' + method);
}

let report = {};
let nextIndex = 77000;
function charge(token, nis) {
  const index = nextIndex++;
  report[index] = {
    index,
    amount: Math.round(nis * 100),
    currency: '1',
    processor_response_code: '000',
    txn_type: 'DEBIT',
    tranmode: 'A',
    authorization_number: 'A' + index,
    user_defined_1: token,
  };
  return index;
}

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dugri-gift-'));
  Object.assign(process.env, ENV);
  for (const k of ['PELECARD_TERMINAL', 'PELECARD_USER', 'PELECARD_PASSWORD', 'TRANZILA_HANDSHAKE'])
    delete process.env[k];
  for (const f of [
    'db.js',
    'tranzila.js',
    'tranzila-sweep.js',
    'settings.js',
    'notify.js',
    'multipass.js',
    'index.js',
  ]) {
    const p = require.resolve(path.join(serverDir, f));
    if (require.cache[p]) delete require.cache[p];
  }
  settings = require(path.join(serverDir, 'settings.js'));
  settings.set('pricing', 'pdf_enabled', true);
  settings.set('pricing', 'pdf_price', PDF);
  settings.set('gift_voucher', 'enabled', true);
  db = require(path.join(serverDir, 'db.js'));
  mpLib = require(path.join(serverDir, 'multipass.js'));
  app = require(path.join(serverDir, 'index.js'));
  notify = require(path.join(serverDir, 'notify.js'));

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, opts) => {
      if (String(url) === 'https://report.tranzila.com/v1/transaction') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ transactions: Object.values(report) }),
        };
      }
      if (String(url) === SITEVERIFY) {
        const form = new URLSearchParams(String(opts.body));
        const tok = form.get('response');
        ts.calls.push(tok);
        if (ts.down) throw new Error('ECONNREFUSED');
        const ok = form.get('secret') === ENV.TURNSTILE_SECRET_KEY && /^ok-/.test(tok);
        return {
          ok: true,
          status: 200,
          json: async () =>
            ok
              ? { success: true, hostname: 'test.dugri.example' }
              : { success: false, 'error-codes': ['invalid-input-response'] },
        };
      }
      if (String(url) === MP_URL) {
        const body = String(opts.body);
        if (mp.hangNext && body.includes('<AddTransaction')) {
          mp.hangNext = false;
          // The request reaches Multipass and is processed, but the answer never
          // comes back: the case the history lookup exists for.
          mpAnswer(body, opts.headers.SOAPAction);
          return new Promise((_, reject) =>
            opts.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            )
          );
        }
        if (body.includes('<GetBudget')) {
          mp.budgets++;
          const ms = mp.budgetDelays.shift();
          if (ms) await new Promise((r) => setTimeout(r, ms));
        }
        return { ok: true, status: 200, text: async () => mpAnswer(body, opts.headers.SOAPAction) };
      }
      throw new Error('unexpected fetch ' + url);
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

beforeEach(async () => {
  await app.tranzilaSweeper.whenIdle();
  await app.giftIdle();
  report = {};
  mpReset();
});

async function post(urlPath, body, headers = {}) {
  const res = await realFetch(base + urlPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
// check and add carry a fresh captcha token unless the test says otherwise.
let tokens = 0;
const gift = (c, op, body = {}, headers) =>
  post(
    `/api/collections/${c.id}/gift/${op}`,
    {
      owner_token: c.owner_token,
      ...(op === 'check' || op === 'add' ? { turnstile_token: 'ok-' + ++tokens } : {}),
      ...body,
    },
    headers
  );
const payInit = (c, body = {}) =>
  post(`/api/collections/${c.id}/pay/init`, {
    owner_token: c.owner_token,
    version: 'pdf',
    ...body,
  });
async function sweep() {
  await app.tranzilaSweeper.sweep();
  await app.giftIdle();
}

let seq = 0;
function card(balanceNis) {
  const code = '1016' + String(10000000 + ++seq);
  mp.cards[code] = { balance: Math.round(balanceNis * 100) };
  return code;
}

describe('switched off', () => {
  it('the page sees it off, and every route is closed', async () => {
    settings.set('gift_voucher', 'enabled', false);
    try {
      const c = db.createCollection('כבוי');
      expect((await gift(c, 'list')).body).toEqual({ enabled: false });
      expect((await gift(c, 'check', { code: card(100) })).status).toBe(404);
    } finally {
      settings.set('gift_voucher', 'enabled', true);
    }
  });

  it('a missing MULTIPASS_* variable hides it even when switched on', async () => {
    delete process.env.MULTIPASS_PASSWORD;
    try {
      const c = db.createCollection('בלי סיסמה');
      expect((await gift(c, 'list')).body).toEqual({ enabled: false });
    } finally {
      process.env.MULTIPASS_PASSWORD = ENV.MULTIPASS_PASSWORD;
    }
  });
});

describe('the captcha (Cloudflare Turnstile) on every check', () => {
  it('the page gets the site key with the box', async () => {
    const c = db.createCollection('מפתח');
    const r = await gift(c, 'list');
    expect(r.body).toMatchObject({ enabled: true, turnstile_site_key: ENV.TURNSTILE_SITE_KEY });
    expect(r.body.copy.error_captcha).toBeTruthy();
  });

  it('a missing TURNSTILE_* key hides the box and closes the routes: no check without it', async () => {
    for (const k of ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY']) {
      delete process.env[k];
      try {
        const c = db.createCollection('בלי ' + k);
        expect((await gift(c, 'list')).body).toEqual({ enabled: false });
        expect((await gift(c, 'check', { code: card(10) })).status).toBe(404);
      } finally {
        process.env[k] = ENV[k];
      }
    }
    expect(mp.budgets).toBe(0);
  });

  it('a missing token: 403 with the owner message, and Multipass is never asked', async () => {
    const c = db.createCollection('בלי טוקן');
    const code = card(50);
    for (const op of ['check', 'add']) {
      const r = await gift(c, op, { code, amount: 10, turnstile_token: undefined });
      expect(r).toEqual({
        status: 403,
        body: { error: 'captcha', message: settings.get('gift_voucher', 'error_captcha') },
      });
    }
    expect(ts.calls).toHaveLength(0);
    expect(mp.budgets).toBe(0);
    expect(db.giftHolds(c.id)).toEqual([]);
  });

  it('a token Cloudflare fails: 403, Multipass never asked', async () => {
    const c = db.createCollection('טוקן רע');
    const r = await gift(c, 'check', { code: card(50), turnstile_token: 'bad-1' });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('captcha');
    expect(ts.calls).toEqual(['bad-1']);
    expect(mp.budgets).toBe(0);
  });

  it('siteverify unreachable: refused, not waved through', async () => {
    const c = db.createCollection('קלאודפלר נפל');
    ts.down = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await gift(c, 'check', { code: card(50) });
      expect(r.status).toBe(403);
      expect(warn.mock.calls.flat().join()).toContain('[turnstile] siteverify failed');
    } finally {
      warn.mockRestore();
    }
    expect(mp.budgets).toBe(0);
  });

  it('a token is good for one check: the same token again is refused before Cloudflare', async () => {
    const c = db.createCollection('טוקן פעמיים');
    const code = card(50);
    expect((await gift(c, 'check', { code, turnstile_token: 'ok-reused' })).status).toBe(200);
    const again = await gift(c, 'add', { code, amount: 10, turnstile_token: 'ok-reused' });
    expect(again.status).toBe(403);
    expect(ts.calls).toEqual(['ok-reused']);
    expect(mp.budgets).toBe(1);
    // A fresh one goes through.
    expect((await gift(c, 'add', { code, amount: 10 })).status).toBe(200);
  });

  it('captcha refusals are not counted as guesses', async () => {
    const c = db.createCollection('לא ניחוש');
    // Its own client address, so the shared 127.0.0.1 rate bucket is left alone.
    const ip = { 'X-Forwarded-For': '10.7.7.7' };
    for (let i = 0; i < 12; i++)
      await gift(c, 'check', { code: '5', turnstile_token: 'bad-' + i }, ip);
    expect((await gift(c, 'check', { code: card(10) }, ip)).status).toBe(200);
  });

  it('removing needs no token (it never reaches Multipass)', async () => {
    const c = db.createCollection('הסרה בלי טוקן');
    const r = await post(`/api/collections/${c.id}/gift/remove`, {
      owner_token: c.owner_token,
      id: 'x',
    });
    expect(r.status).toBe(200);
  });
});

describe("Multipass's own words reach the buyer", () => {
  // Refusals count as guesses: their own address keeps the shared bucket clear for
  // the guessing-block tests at the end.
  const OWN_IP = { 'X-Forwarded-For': '10.6.6.6' };
  it("a refused check shows Multipass's text, cleaned of its <br>", async () => {
    const c = db.createCollection('לא מאוקטב');
    const code = card(50);
    mp.cards[code].inactive = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await gift(c, 'check', { code }, OWN_IP);
      expect(r).toEqual({ status: 400, body: { error: 'refused', message: 'כרטיס לא מאוקטב' } });
      // The log keeps the ResultId and the text, never the code.
      const logged = warn.mock.calls.flat().join();
      expect(logged).toContain('ResultId 34');
      expect(logged).not.toContain(code);
    } finally {
      warn.mockRestore();
    }
  });

  it('falls back to the settings message when Multipass sends no text', async () => {
    const c = db.createCollection('בלי טקסט');
    const code = card(50);
    mp.cards[code].silent = true;
    const r = await gift(c, 'check', { code }, OWN_IP);
    expect(r.body).toEqual({
      error: 'refused',
      message: settings.get('gift_voucher', 'error_refused'),
    });
  });

  it('a voucher Multipass refuses at pay time: its text, then ours', async () => {
    const c = db.createCollection('נדחה בתשלום');
    const code = card(100);
    await gift(c, 'add', { code, amount: 100 });
    mp.cards[code].inactive = true;
    const r = await payInit(c);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('gift_changed');
    expect(r.body.message).toBe(
      'כרטיס לא מאוקטב — ' + settings.get('gift_voucher', 'balance_changed')
    );
  });

  it('a redemption Multipass refuses: the buyer sees its text, the owner too', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(true);
    const alert = vi.spyOn(notify, 'sendSystemAlert').mockResolvedValue(true);
    try {
      const c = db.createCollection('סירוב במימוש');
      const code = card(100);
      await gift(c, 'add', { code, amount: 100 });
      mp.cards[code].refuseAdd = 'השובר חסום &lt;br&gt;';
      const r = await payInit(c);
      expect(r.body.error).toBe('gift_short');
      expect(r.body.message).toBe('השובר חסום — ' + settings.get('gift_voucher', 'short'));
      expect(JSON.stringify(alert.mock.calls)).toContain('מולטיפאס: השובר חסום');
    } finally {
      cfg.mockRestore();
      alert.mockRestore();
    }
  });

  it('a partial approval tells the buyer how much of how much', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(false);
    try {
      const c = db.createCollection('חלקי לקונה');
      const code = card(100);
      await gift(c, 'add', { code, amount: 100 });
      mp.cards[code].cap = 6000;
      const r = await payInit(c);
      expect(r.body.error).toBe('gift_short');
      expect(r.body.message).toBe(
        'מהשובר אושרו 60 ₪ מתוך ' + PDF + ' ₪ — ' + settings.get('gift_voucher', 'short')
      );
    } finally {
      cfg.mockRestore();
    }
  });
});

describe('check, add, remove', () => {
  // The re-check tests below use their own client address, so the shared 127.0.0.1
  // rate-limit bucket the guessing-block tests count on is left alone.
  const OWN_IP = { 'X-Forwarded-For': '10.7.7.7' };

  it('check reads the balance in shekels and takes nothing', async () => {
    const c = db.createCollection('בדיקת יתרה');
    const code = card(150.5);
    const r = await gift(c, 'check', { code });
    expect(r).toEqual({ status: 200, body: { balance: 150.5 } });
    expect(mp.sent).toHaveLength(0);
  });

  it('only the owner may use them', async () => {
    const c = db.createCollection('זר');
    expect(
      (await post(`/api/collections/${c.id}/gift/check`, { owner_token: 'nope', code: card(10) }))
        .status
    ).toBe(403);
  });

  it('add holds the voucher; the page gets the last four digits, never the code', async () => {
    const c = db.createCollection('הוספה');
    const code = card(200);
    const r = await gift(c, 'add', { code, amount: 50 });
    expect(r.status).toBe(200);
    expect(r.body.gift).toEqual([
      { id: expect.any(String), last4: code.slice(-4), amount: 50, balance: 200 },
    ]);
    expect(JSON.stringify(r.body)).not.toContain(code);
    expect(JSON.stringify((await gift(c, 'list')).body)).not.toContain(code);
    // Nor on the collection, where the admin list and every order view read from.
    expect(JSON.stringify(db.getCollection(c.id))).not.toContain(code);
    expect(mp.sent).toHaveLength(0);
  });

  it('refuses an amount above the balance, and the same voucher twice', async () => {
    const c = db.createCollection('סכום');
    const code = card(40);
    expect((await gift(c, 'add', { code, amount: 41 })).body.error).toBe('amount');
    expect((await gift(c, 'add', { code, amount: 40 })).status).toBe(200);
    expect((await gift(c, 'add', { code, amount: 10 })).body.error).toBe('duplicate');
  });

  it('check on a voucher already on the order: the balance, how much is on, and what to do', async () => {
    const c = db.createCollection('בדיקה חוזרת');
    const code = card(122.96);
    expect((await gift(c, 'add', { code, amount: 20.5 }, OWN_IP)).status).toBe(200);
    const r = await gift(c, 'check', { code }, OWN_IP);
    expect(r).toEqual({
      status: 200,
      body: {
        balance: 122.96,
        held: 20.5,
        message: 'השובר כבר בהזמנה עם 20.5 ₪. כדי לשנות את הסכום, הסירו אותו והוסיפו מחדש',
      },
    });
    expect(JSON.stringify(r.body)).not.toContain(code);
    // Another voucher on the same order is not "already on".
    expect((await gift(c, 'check', { code: card(10) }, OWN_IP)).body).toEqual({ balance: 10 });
    // Nor is the same voucher on another order.
    expect((await gift(db.createCollection('אחרת'), 'check', { code }, OWN_IP)).body).toEqual({
      balance: 122.96,
    });
    // Once removed, it can be checked and redeemed afresh.
    const id = (await gift(c, 'list', {}, OWN_IP)).body.gift[0].id;
    await gift(c, 'remove', { id }, OWN_IP);
    expect((await gift(c, 'check', { code }, OWN_IP)).body).toEqual({ balance: 122.96 });
    expect(mp.sent).toHaveLength(0);
  });

  it('add on a voucher already on the order: the same message with the amount on, nothing changed', async () => {
    const c = db.createCollection('הוספה חוזרת');
    const code = card(122.96);
    await gift(c, 'add', { code, amount: 20 }, OWN_IP);
    const r = await gift(c, 'add', { code, amount: 122.96 }, OWN_IP);
    expect(r).toEqual({
      status: 400,
      body: {
        error: 'duplicate',
        held: 20,
        message: 'השובר כבר בהזמנה עם 20 ₪. כדי לשנות את הסכום, הסירו אותו והוסיפו מחדש',
      },
    });
    expect((await gift(c, 'list', {}, OWN_IP)).body.gift.map((h) => h.amount)).toEqual([20]);
  });

  it("the owner's own text and amount token; saved empty, the older text", async () => {
    const c = db.createCollection('נוסח');
    const code = card(50);
    await gift(c, 'add', { code, amount: 15 }, OWN_IP);
    settings.set('gift_voucher', 'already_held', 'כבר בפנים: {amount} ₪');
    try {
      expect((await gift(c, 'check', { code }, OWN_IP)).body.message).toBe('כבר בפנים: 15 ₪');
      expect((await gift(c, 'add', { code, amount: 5 }, OWN_IP)).body.message).toBe(
        'כבר בפנים: 15 ₪'
      );
      settings.set('gift_voucher', 'already_held', '');
      expect((await gift(c, 'add', { code, amount: 5 }, OWN_IP)).body.message).toBe(
        'השובר הזה כבר נוסף להזמנה'
      );
    } finally {
      settings.reset('gift_voucher', 'already_held');
    }
  });

  it('remove lets it go', async () => {
    const c = db.createCollection('הסרה');
    const { body } = await gift(c, 'add', { code: card(30), amount: 30 });
    const r = await gift(c, 'remove', { id: body.gift[0].id });
    expect(r.body.gift).toEqual([]);
  });
});

describe('vouchers that cover the whole order', () => {
  it('are redeemed at pay/init and the order is paid, with no card window', async () => {
    const c = db.createCollection('הכל בשובר');
    const code = card(500);
    await gift(c, 'add', { code, amount: 500 });
    const r = await payInit(c);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ paid: true, gift: true });
    expect(r.body.url).toBeUndefined();
    // Exactly the order's price, in agorot, once.
    expect(mp.sent).toEqual([
      {
        code,
        posTranId: expect.stringMatching(/^DG-\d+-[0-9a-f]{6}-1-1$/),
        value: PDF * 100,
        sum: PDF * 100,
      },
    ]);
    const order = db.getCollection(c.id).order;
    expect(order.paid).toBe(true);
    expect(order.charged_total).toBe(0);
    expect(order.gift_vouchers).toEqual([
      expect.objectContaining({
        last4: code.slice(-4),
        requested: PDF,
        approved: PDF,
        status: 'redeemed',
        company_id: 1006,
      }),
    ]);
    expect(mp.cards[code].balance).toBe((500 - PDF) * 100);
    // The code is gone from the store once redeemed.
    expect(db.giftHoldsForRedeem(c.id)).toEqual([]);
    expect(
      fs.readFileSync(path.join(process.env.DATA_DIR, 'dugri-data.json'), 'utf8')
    ).not.toContain(code);
  });

  it('a voucher spent elsewhere since "add" is caught before anything is taken', async () => {
    const c = db.createCollection('יתרה ירדה');
    const code = card(100);
    await gift(c, 'add', { code, amount: 100 });
    mp.cards[code].balance = 3000;
    const r = await payInit(c);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      error: 'gift_changed',
      gift: [expect.objectContaining({ amount: 30 })],
    });
    expect(mp.sent).toHaveLength(0);
    expect(db.getCollection(c.id).order.paid).toBe(false);
  });

  // ResultId 0 with a smaller ApprovedSum: the order is NOT paid, what was taken
  // stays on it, and the buyer owes only the rest.
  it('a partial approval leaves the order unpaid, keeps what was taken, and tells the owner', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(true);
    const alert = vi.spyOn(notify, 'sendSystemAlert').mockResolvedValue(true);
    try {
      const c = db.createCollection('חסר');
      const code = card(100);
      await gift(c, 'add', { code, amount: 100 });
      mp.cards[code].cap = 6000;
      const r = await payInit(c);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ error: 'gift_short', missing: PDF - 60 });
      const order = db.getCollection(c.id).order;
      expect(order.paid).toBe(false);
      expect(order.gift_vouchers[0]).toMatchObject({
        requested: PDF,
        approved: 60,
        status: 'redeemed',
      });
      expect(alert.mock.calls.map(([s]) => s)).toContain('מימוש שובר מתנה לא הושלם');

      // Back at the checkout: the 60 ₪ already taken counts, the card pays the rest.
      const again = await payInit(c);
      expect(again.status).toBe(200);
      expect(again.body.charged).toBe(PDF - 60);
      expect(mp.sent).toHaveLength(1);
    } finally {
      cfg.mockRestore();
      alert.mockRestore();
    }
  });
});

describe('vouchers beside a card payment', () => {
  it('the card window opens on the remainder only; vouchers are redeemed after the charge settles', async () => {
    const c = db.createCollection('שובר ואשראי');
    const code = card(30);
    await gift(c, 'add', { code, amount: 30 });
    const r = await payInit(c);
    expect(r.status).toBe(200);
    expect(r.body.charged).toBe(PDF - 30);
    expect(mp.sent).toHaveLength(0);
    const session = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
    expect(session).toMatchObject({ charged_total: PDF - 30, gift_total: 30 });
    expect(JSON.stringify(session)).not.toContain(code);

    charge(session.token, PDF - 30);
    await sweep();
    expect(mp.sent).toEqual([expect.objectContaining({ code, value: 3000, sum: PDF * 100 })]);
    const order = db.getCollection(c.id).order;
    expect(order.paid).toBe(true);
    expect(order.charged_total).toBe(PDF - 30);
    expect(order.gift_vouchers[0]).toMatchObject({ approved: 30, status: 'redeemed' });
    expect(order.gift_settle.state).toBe('done');
  });

  it('a voucher that fails after the card settled: order unpaid, owner told, card charge spent once, difference due', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(true);
    const alert = vi.spyOn(notify, 'sendSystemAlert').mockResolvedValue(true);
    const remind = vi.spyOn(notify, 'sendPaymentReminder').mockResolvedValue(true);
    try {
      const c = db.createCollection('נכשל אחרי אשראי');
      const code = card(50);
      await gift(c, 'add', { code, amount: 50 });
      await payInit(c);
      const session = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
      mp.cards[code].balance = 0; // spent elsewhere after the window opened
      const index = charge(session.token, PDF - 50);
      await sweep();

      let order = db.getCollection(c.id).order;
      expect(order.paid).toBe(false);
      expect(order.gift_settle).toMatchObject({ state: 'short', missing: 50 });
      expect(order.gift_settle.cards).toEqual([
        expect.objectContaining({ transaction_id: String(index), charged: PDF - 50 }),
      ]);
      const text = alert.mock.calls.map(([s, l]) => s + '\n' + l.join('\n')).join('\n');
      expect(text).toContain('מימוש שובר מתנה לא הושלם');
      expect(text).toContain('****' + code.slice(-4));
      expect(text).not.toContain(code);
      expect(remind).toHaveBeenCalled();

      // The same row on the next sweep is spent, not settled or reported again.
      alert.mockClear();
      await sweep();
      expect(db.getCollection(c.id).order.paid).toBe(false);
      expect(alert).not.toHaveBeenCalled();

      // The buyer comes back: only the difference is due.
      const again = await payInit(c);
      expect(again.status).toBe(200);
      expect(again.body.charged).toBe(50);
      const s2 = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
      charge(s2.token, 50);
      await sweep();
      order = db.getCollection(c.id).order;
      expect(order.paid).toBe(true);
      expect(order.charged_total).toBe(PDF);
    } finally {
      cfg.mockRestore();
      alert.mockRestore();
      remind.mockRestore();
    }
  });

  it('a coupon comes off first, then the voucher', async () => {
    db.createCoupon({ code: 'HALF', discount_pct: 50 });
    const c = db.createCollection('קופון ושובר');
    await gift(c, 'add', { code: card(20), amount: 20 });
    const r = await payInit(c, { coupon: 'HALF' });
    expect(r.body.charged).toBe(Math.round(PDF * 0.5) - 20);
  });
});

describe('a redemption whose answer never came back', () => {
  it('is found in the voucher history under our own PosTranId and never sent twice', async () => {
    const c = db.createCollection('תם הזמן');
    const code = card(500);
    await gift(c, 'add', { code, amount: 500 });
    mp.hangNext = true;
    const r = await payInit(c);
    expect(r.body).toMatchObject({ paid: true });
    expect(mp.sent).toHaveLength(1);
    expect(mp.cards[code].balance).toBe((500 - PDF) * 100);
    expect(db.getCollection(c.id).order.gift_vouchers[0]).toMatchObject({
      status: 'redeemed',
      approved: PDF,
    });
  });
});

describe('a restart in the middle of a redemption', () => {
  it('is never resumed blindly: the run is marked interrupted', () => {
    const c = db.createCollection('נקטע');
    db.setOrder(c.id, c.owner_token, { version: 'pdf' });
    expect(db.beginGiftSettle(c.id, { run: 'abc123' })).toBe(true);
    expect(db.beginGiftSettle(c.id, { run: 'def456' })).toBe(false);
    expect(db.interruptGiftSettles()).toContain(c.id);
    expect(db.getCollection(c.id).order.gift_settle.state).toBe('interrupted');
  });
});

// --- review #788 ------------------------------------------------------------

describe('review #788: a run a restart cut off', () => {
  // (1) The cut-off run may have redeemed a line with no answer recorded. A new
  // pay/init must not redeem the same holds again under a fresh run id.
  it('blocks pay/init until the owner resolves it, and redeems nothing', async () => {
    const c = db.createCollection('נקטע ושילמו שוב');
    const code = card(500);
    await gift(c, 'add', { code, amount: 500 });
    db.setOrder(c.id, c.owner_token, { version: 'pdf' });
    db.beginGiftSettle(c.id, { run: 'aaa111' });
    db.interruptGiftSettles();
    const r = await payInit(c);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('gift_interrupted');
    expect(mp.sent).toHaveLength(0);
    expect(db.getCollection(c.id).order.paid).toBe(false);

    // The staff key works the orders, not the money: it cannot resolve it.
    const staff = await realFetch(
      base + `/api/admin/collections/${c.id}/gift/resolve?key=${process.env.STAFF_KEY}`,
      { method: 'POST' }
    );
    expect(staff.status).toBe(403);
    expect(db.getCollection(c.id).order.gift_settle.state).toBe('interrupted');

    // The owner checks Multipass and resolves it; the order can be paid again.
    const res = await realFetch(
      base + `/api/admin/collections/${c.id}/gift/resolve?key=${process.env.ADMIN_KEY}`,
      {
        method: 'POST',
      }
    );
    expect(res.status).toBe(200);
    expect((await payInit(c)).body).toMatchObject({ paid: true });
  });

  it('a card charge that lands meanwhile is kept once and redeems nothing', async () => {
    const c = db.createCollection('אשראי בזמן נקטע');
    const code = card(30);
    await gift(c, 'add', { code, amount: 30 });
    await payInit(c);
    const session = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
    db.beginGiftSettle(c.id, { run: 'bbb222' });
    db.interruptGiftSettles();
    charge(session.token, PDF - 30);
    await sweep();
    await sweep();
    const order = db.getCollection(c.id).order;
    expect(order.paid).toBe(false);
    expect(order.gift_settle.cards).toHaveLength(1);
    expect(mp.sent).toHaveLength(0);
  });
});

// Review #788, round 2: the attempt that was in flight when the server stopped.
describe('review #788: ruling on the attempt in flight', () => {
  // Interrupt a run whose line DID reach Multipass and commit, with no answer
  // recorded: exactly what a restart between send and reply leaves behind.
  async function cutOff(c, code, { committed }) {
    await gift(c, 'add', { code, amount: PDF });
    db.setOrder(c.id, c.owner_token, { version: 'pdf' });
    const hold = db.giftHoldsForRedeem(c.id)[0];
    const pos = db.orderRef(db.getCollection(c.id)) + '-cut001-1-1';
    db.beginGiftSettle(c.id, { run: 'cut001' });
    db.setGiftSettle(c.id, {
      inflight: {
        line: 1,
        last4: hold.last4,
        hold_id: hold.id,
        amount: PDF,
        company_id: 1006,
        pos_tran_id: pos,
        attempt: 1,
        state: 'sending',
      },
    });
    if (committed) {
      mp.cards[code].balance -= PDF * 100;
      addHistory(code, { id: 4242, pos, approved: PDF });
    }
    db.interruptGiftSettles();
    // The boot step (absent before this fix, which is the point of the test).
    if (app.settleInterrupted) await app.settleInterrupted(c.id);
    return pos;
  }
  const resolve = (c, body, key = process.env.ADMIN_KEY) =>
    realFetch(base + `/api/admin/collections/${c.id}/gift/resolve?key=${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  it('the full code is dropped at once, and Multipass is asked what became of the attempt', async () => {
    const c = db.createCollection('בטיסה');
    const code = card(500);
    await cutOff(c, code, { committed: true });
    expect(
      fs.readFileSync(path.join(process.env.DATA_DIR, 'dugri-data.json'), 'utf8')
    ).not.toContain(code);
    const view = await realFetch(
      base + `/api/admin/collections/${c.id}/gift/resolve?key=${process.env.ADMIN_KEY}`
    ).then((r) => r.json());
    expect(view.inflight.suggestion).toMatchObject({
      known: true,
      redeemed: true,
      approved: PDF,
      mltp_tx_id: '4242',
    });
  });

  // The buyer must never pay twice: the committed attempt is recorded, not redone.
  it('ruled redeemed: recorded on the order, and the next pay/init takes nothing more from the voucher', async () => {
    const c = db.createCollection('נקלט');
    const code = card(500);
    await cutOff(c, code, { committed: true });
    const r = await resolve(c, { verdict: 'redeemed', approved: PDF, mltp_tx_id: '4242' });
    expect(r.status).toBe(200);
    // The money first: the attempt that committed is not redone, so the voucher
    // loses nothing more and the buyer pays once.
    const before = mp.cards[code].balance;
    const pay = await payInit(c);
    expect(mp.sent).toHaveLength(0);
    expect(mp.cards[code].balance).toBe(before);
    expect(pay.body).toMatchObject({ paid: true });
    expect(db.getCollection(c.id).order.gift_vouchers).toEqual([
      expect.objectContaining({
        approved: PDF,
        mltp_tx_id: '4242',
        status: 'redeemed',
        resolved_by_owner: expect.any(String),
      }),
    ]);
  });

  it('ruled not redeemed: the hold is gone and the card pays the whole order', async () => {
    const c = db.createCollection('לא נקלט');
    const code = card(500);
    await cutOff(c, code, { committed: false });
    const r = await resolve(c, { verdict: 'not_redeemed' });
    expect(r.status).toBe(200);
    expect(db.getCollection(c.id).order.gift_vouchers[0]).toMatchObject({
      status: 'refused',
      approved: 0,
    });
    const pay = await payInit(c);
    expect(pay.status).toBe(200);
    expect(pay.body.charged).toBe(PDF);
    expect(mp.sent).toHaveLength(0);
  });

  it('a redeemed ruling needs the amount and Multipass transaction id', async () => {
    const c = db.createCollection('בלי מזהה');
    await cutOff(c, card(500), { committed: true });
    expect((await resolve(c, {})).body.error).toBe('verdict_required');
    expect((await resolve(c, { verdict: 'redeemed', approved: PDF })).body.error).toBe(
      'mltp_tx_id'
    );
    expect(
      (await resolve(c, { verdict: 'redeemed', approved: PDF + 1, mltp_tx_id: '1' })).body.error
    ).toBe('amount');
  });
});

describe('review #788: one card charge pays once', () => {
  // (2) A replayed callback for a card part already recorded beside vouchers must
  // not add it again: each copy raised giftCredit until an underpaid order looked
  // covered.
  it('a replay of a recorded card part settles nothing and is not counted twice', async () => {
    const c = db.createCollection('שידור חוזר');
    const code = card(50);
    await gift(c, 'add', { code, amount: 50 });
    await payInit(c);
    const session = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
    mp.cards[code].balance = 0;
    const index = charge(session.token, PDF - 50);
    await sweep();
    expect(db.getCollection(c.id).order.gift_settle.state).toBe('short');
    for (let i = 0; i < 3; i++) {
      const out = app.settleVerifiedPayment(db.findPaySession(session.token), {
        method: 'tranzila',
        transactionId: String(index),
      });
      expect(out).toBe(false);
    }
    await app.giftIdle();
    const order = db.getCollection(c.id).order;
    expect(order.gift_settle.cards).toHaveLength(1);
    expect(order.paid).toBe(false);
  });

  it('the store refuses the same card twice', () => {
    const c = db.createCollection('אותו כרטיס');
    db.setOrder(c.id, c.owner_token, { version: 'pdf' });
    const card1 = { method: 'pelecard', transaction_id: '77', charged: 10 };
    expect(db.beginGiftSettle(c.id, { run: 'r1', card: card1 })).toBe(true);
    db.setGiftSettle(c.id, { state: 'short' });
    expect(db.beginGiftSettle(c.id, { run: 'r2', card: { ...card1 } })).toBe(false);
    expect(db.getCollection(c.id).order.gift_settle.cards).toHaveLength(1);
  });
});

describe('review #788: two pay/init at once', () => {
  // (3) B read the holds and balances before A finished; acting on them after A
  // paid the order would redeem the same voucher twice.
  it('the later one re-reads and redeems nothing', async () => {
    const c = db.createCollection('במקביל');
    // Enough left after one redemption that B's own balance check still passes.
    const code = card(1000);
    await gift(c, 'add', { code, amount: 500 });
    // A's re-check takes a moment, so B arrives and passes the paid check while A
    // is out; B's re-check comes back only after A has redeemed and paid.
    mp.budgetDelays = [50, 300];
    const [a, b] = await Promise.all([payInit(c), payInit(c)]);
    expect([a.body.paid, b.body.paid].filter(Boolean)).toHaveLength(1);
    expect(mp.sent).toHaveLength(1);
    expect(mp.cards[code].balance).toBe((1000 - PDF) * 100);
  });
});

describe('review #788: after a short card order', () => {
  // (4) The window's session stayed "in flight", so adding a voucher for the rest
  // was refused with "a payment is open" for the session's whole TTL.
  it('the window is released, and another voucher can pay the rest at once', async () => {
    const c = db.createCollection('קצר ושובר נוסף');
    const code = card(50);
    await gift(c, 'add', { code, amount: 50 });
    await payInit(c);
    const session = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
    mp.cards[code].balance = 0;
    charge(session.token, PDF - 50);
    await sweep();
    expect(db.findPaySession(session.token).session.resolved).toBe(true);
    await gift(c, 'add', { code: card(50), amount: 50 });
    const r = await payInit(c);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ paid: true });
  });
});

describe('review #788: abandoned holds', () => {
  // (5) A day-old hold was dropped only when its collection was read again.
  it('are swept across the store, without the collection being opened', async () => {
    const c = db.createCollection('ננטש');
    const code = card(20);
    await gift(c, 'add', { code, amount: 20 });
    const store = JSON.parse(
      fs.readFileSync(path.join(process.env.DATA_DIR, 'dugri-data.json'), 'utf8')
    );
    expect(JSON.stringify(store.gift_holds)).toContain(code);
    const realNow = Date.now;
    Date.now = () => realNow() + 25 * 60 * 60 * 1000;
    try {
      expect(db.sweepGiftHolds()).toBeGreaterThan(0);
    } finally {
      Date.now = realNow;
    }
    expect(
      fs.readFileSync(path.join(process.env.DATA_DIR, 'dugri-data.json'), 'utf8')
    ).not.toContain(code);
  });
});

describe('review #788: a legacy session', () => {
  it('with no charged_total leaves the order charged_total unset, never NaN', () => {
    const c = db.createCollection('ישן');
    db.setOrder(c.id, c.owner_token, { version: 'pdf' });
    db.recordPaymentInit(c.id, {
      paramToken: 'legacy-tok',
      charged_total: 79,
      provider: 'tranzila',
    });
    const match = db.findPaySession('legacy-tok');
    delete match.session.charged_total;
    app.settleVerifiedPayment(match, { method: 'tranzila', transactionId: 'L1' });
    const order = db.getCollection(c.id).order;
    expect(order.paid).toBe(true);
    expect(Number.isNaN(order.charged_total)).toBe(false);
  });
});

// Last on purpose: every test here comes from the same address, so once this one
// blocks it, nothing after it could add a voucher.
describe('BUYME only: vouchers of other Multipass companies are refused', () => {
  // Refusals count as guesses: their own address keeps the shared bucket clear.
  const OWN_IP = { 'X-Forwarded-For': '10.8.8.8' };
  const TEXT = () => settings.get('gift_voucher', 'error_company');
  function foreignCard(balanceNis, company = 1321) {
    const code = card(balanceNis);
    mp.cards[code].company = company;
    return code;
  }
  afterEach(() => settings.reset('gift_voucher', 'allowed_companies'));

  it('the default is BUYME (1006) alone, and a BUYME voucher is checked and added', async () => {
    expect(settings.get('gift_voucher', 'allowed_companies')).toEqual([1006]);
    const c = db.createCollection('באיימי');
    const code = card(50);
    expect((await gift(c, 'check', { code }, OWN_IP)).body).toEqual({ balance: 50 });
    expect((await gift(c, 'add', { code, amount: 20 }, OWN_IP)).status).toBe(200);
    expect(db.giftHoldsForRedeem(c.id)).toEqual([
      expect.objectContaining({ code, company_id: 1006 }),
    ]);
  });

  it('check and add: another company is refused with the owner text, the balance unsaid, no hold', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = db.createCollection('חברה אחרת');
      const code = foreignCard(3293.54);
      for (const op of ['check', 'add']) {
        const r = await gift(c, op, { code, amount: 10 }, OWN_IP);
        expect(r).toEqual({ status: 400, body: { error: 'company', message: TEXT() } });
      }
      expect(db.giftHoldsForRedeem(c.id)).toEqual([]);
      expect(mp.sent).toEqual([]);
      const logged = warn.mock.calls.flat().join('\n');
      expect(logged).toContain('CompanyId 1321 not accepted');
      expect(logged).not.toContain(code);
    } finally {
      warn.mockRestore();
    }
    expect(TEXT()).toBe('השובר הזה לא של BUYME, ולכן אי אפשר לממש אותו כאן');
  });

  it('a balance answer with no CompanyId is refused (fail closed) and logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = db.createCollection('בלי חברה');
      const code = foreignCard(40, null);
      for (const op of ['check', 'add']) {
        const r = await gift(c, op, { code, amount: 10 }, OWN_IP);
        expect(r).toEqual({ status: 400, body: { error: 'company', message: TEXT() } });
      }
      expect(db.giftHoldsForRedeem(c.id)).toEqual([]);
      expect(warn.mock.calls.flat().join('\n')).toContain(
        'balance answer without CompanyId: refused'
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('counts toward the guessing block like a refused card', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ip = { 'X-Forwarded-For': '10.8.8.9' };
    try {
      const c = db.createCollection('חברה אחרת שוב ושוב');
      const code = foreignCard(10);
      for (let i = 0; i < 10; i++) expect((await gift(c, 'check', { code }, ip)).status).toBe(400);
      const r = await gift(c, 'check', { code: card(10) }, ip);
      expect(r.status).toBe(429);
      expect(r.body.error).toBe('blocked');
    } finally {
      warn.mockRestore();
    }
  });

  it("the owner's list decides: with 1321 added, that company's voucher is accepted", async () => {
    settings.set('gift_voucher', 'allowed_companies', [1006, 1321]);
    const c = db.createCollection('רשימה של הבעלים');
    const code = foreignCard(30);
    expect((await gift(c, 'check', { code }, OWN_IP)).body).toEqual({ balance: 30 });
  });

  it('the list is validated: never empty, positive whole ids, no repeats', () => {
    for (const bad of [[], null, 1006, '1006', ['1006'], [0], [-1], [1.5], [1006, 1006]]) {
      expect(() => settings.set('gift_voucher', 'allowed_companies', bad)).toThrow(
        /invalid settings value/
      );
    }
    expect(() =>
      settings.set(
        'gift_voucher',
        'allowed_companies',
        Array.from({ length: 21 }, (_, i) => i + 1)
      )
    ).toThrow(/at most 20/);
    expect(settings.get('gift_voucher', 'allowed_companies')).toEqual([1006]);
    expect(settings.set('gift_voucher', 'allowed_companies', [1006, 1321])).toEqual([1006, 1321]);
  });

  it('pay/init: a hold of another company (added before the list existed) leaves before any card window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = db.createCollection('אחזקה ישנה');
      const code = foreignCard(100);
      db.addGiftHold(c.id, { code, amount: 30, balance: 100, companyId: 1321 });
      const r = await payInit(c);
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: 'gift_changed', message: TEXT(), gift: [] });
      expect(db.giftHoldsForRedeem(c.id)).toEqual([]);
      expect(mp.sent).toEqual([]);
      expect(db.getCollection(c.id).order.pelecard).toBeFalsy();
      // Without it, the card pays the whole order.
      expect((await payInit(c)).body.charged).toBe(PDF);
    } finally {
      warn.mockRestore();
    }
  });

  it('settle: a hold whose stored company is no longer accepted is never sent; the run comes up short', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(true);
    const alert = vi.spyOn(notify, 'sendSystemAlert').mockResolvedValue(true);
    const remind = vi.spyOn(notify, 'sendPaymentReminder').mockResolvedValue(true);
    try {
      const c = db.createCollection('בדיקה בסליקה');
      const code = card(30);
      await gift(c, 'add', { code, amount: 30 }, OWN_IP);
      expect((await payInit(c)).body.charged).toBe(PDF - 30);
      const session = db.getCollection(c.id).order.pelecard.sessions.slice(-1)[0];
      // The list changes while the card window is open (a deploy, an owner edit).
      settings.set('gift_voucher', 'allowed_companies', [1321]);
      charge(session.token, PDF - 30);
      await sweep();
      expect(mp.sent).toEqual([]);
      const order = db.getCollection(c.id).order;
      expect(order.paid).toBe(false);
      expect(order.gift_vouchers).toEqual([
        expect.objectContaining({
          last4: code.slice(-4),
          status: 'refused',
          approved: 0,
          error: TEXT(),
          company_id: 1006,
        }),
      ]);
      expect(order.gift_settle).toMatchObject({ state: 'short', missing: 30 });
      expect(alert.mock.calls.map(([s]) => s)).toContain('מימוש שובר מתנה לא הושלם');
    } finally {
      cfg.mockRestore();
      alert.mockRestore();
      remind.mockRestore();
    }
  });

  it('settle at pay/init (vouchers cover it all): the buyer is told the company text', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(true);
    const alert = vi.spyOn(notify, 'sendSystemAlert').mockResolvedValue(true);
    try {
      const c = db.createCollection('הכל בשובר זר');
      const code = card(500);
      await gift(c, 'add', { code, amount: 500 }, OWN_IP);
      // prepareGift reads the list before the run; settle reads it again per line.
      const realGet = settings.get;
      let reads = 0;
      const get = vi
        .spyOn(settings, 'get')
        .mockImplementation((s, k) =>
          s === 'gift_voucher' && k === 'allowed_companies' && ++reads > 1 ? [1321] : realGet(s, k)
        );
      let r;
      try {
        r = await payInit(c);
      } finally {
        get.mockRestore();
      }
      expect(r.status).toBe(409);
      expect(r.body.error).toBe('gift_short');
      expect(r.body.message).toContain(TEXT());
      expect(mp.sent).toEqual([]);
    } finally {
      cfg.mockRestore();
      alert.mockRestore();
    }
  });
});

describe('after a short run the owner cancelled (staging order c8eca175, 27.12.2026)', () => {
  it('pay/init asks for the whole order from the records, not the stale gift_settle.missing', async () => {
    const cfg = vi.spyOn(notify, 'isConfigured').mockReturnValue(true);
    const alert = vi.spyOn(notify, 'sendSystemAlert').mockResolvedValue(true);
    const OWN_IP = { 'X-Forwarded-For': '10.8.8.10' };
    try {
      const c = db.createCollection('ביטול אחרי חסר');
      const a = card(50);
      const b = card(100);
      await gift(c, 'add', { code: a, amount: 50 }, OWN_IP);
      await gift(c, 'add', { code: b, amount: PDF - 50 }, OWN_IP);
      mp.cards[b].refuseAdd = 'כרטיס לא מוכר';
      const r = await payInit(c);
      expect(r.body).toMatchObject({ error: 'gift_short', missing: PDF - 50 });
      // The owner cancels the leg that went through (admin cancel, as on staging).
      db.updateGiftRecord(c.id, 0, (rec) => {
        rec.status = 'cancelled';
        rec.cancelled_at = new Date().toISOString();
      });
      const order = db.getCollection(c.id).order;
      expect(order.gift_settle).toMatchObject({ state: 'short', missing: PDF - 50 });
      expect(order.gift_vouchers.map((x) => x.status)).toEqual(['cancelled', 'refused']);
      // Nothing is taken from any voucher now, so the whole order is due.
      const again = await payInit(c);
      expect(again.status).toBe(200);
      expect(again.body.charged).toBe(PDF);
    } finally {
      cfg.mockRestore();
      alert.mockRestore();
    }
  });
});

describe('the guessing block', () => {
  // (6) Fifteen guesses fired at once: all used to pass blocked() before the first
  // failed. At most ten may reach Multipass.
  it('fifteen parallel guesses: no more than ten reach Multipass', async () => {
    const c = db.createCollection('ניחושים במקביל');
    mp.budgetDelays = Array(15).fill(50);
    const all = await Promise.all(
      // Its own client address, so the shared 127.0.0.1 bucket is left alone.
      Array.from({ length: 15 }, (_, i) =>
        gift(c, 'check', { code: '8888000' + i }, { 'X-Forwarded-For': '10.9.9.9' })
      )
    );
    expect(mp.budgets).toBeLessThanOrEqual(10);
    expect(all.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(5);
  });

  it('ten failures in a minute block checking and adding, but not removing', async () => {
    const c = db.createCollection('ניחושים');
    for (let i = 0; i < 10; i++) {
      const r = await gift(c, 'check', { code: '9999000' + i });
      expect(r.body.error).toBe('refused');
    }
    const blocked = await gift(c, 'check', { code: card(10) });
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      error: 'blocked',
      message: 'יותר מדי ניסיונות, נסו שוב בעוד כמה דקות',
    });
    expect((await gift(c, 'add', { code: card(10), amount: 5 })).status).toBe(429);
    expect((await gift(c, 'remove', { id: 'x' })).status).toBe(200);
  });
});
