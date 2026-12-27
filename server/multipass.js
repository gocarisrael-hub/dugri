// Multipass (BUYME gift vouchers): a SOAP 1.1 client for the four calls the
// checkout needs. Built against "Multipass Standard POS WS Interface" (08/05/2023,
// https://wssec1.mltp.co.il/Docs/MultipassWebApi.pdf). See server/MULTIPASS.md.
//
// Hand-built XML and a minimal reader, no SOAP library: four calls, one flat
// request type (`tranInfo`), and replies whose fields we read by name.
//
// AMOUNTS. Everything outside this file is in shekels, like the rest of the
// store. On the wire Multipass wants AGOROT (TranSum/TranValue, ApprovedSum,
// UpdatedBugdet): the PDF's own AddTransaction example sends 150 and reports a
// balance of 1156208 beside "11562.08 שח". The conversion happens here and only
// here, so a voucher of 200 ₪ can never go out as 200 (= 2 ₪). GetLastTransactions,
// which reports in shekels, is deliberately not used.
//
// OUTCOMES. A reply with ResultId 0 is { ok: true }. A reply with any other
// ResultId is { ok: false, error } — a definite refusal, nothing happened. A call
// that THROWS (timeout, network, HTTP error, SOAP fault, unreadable reply) has an
// UNKNOWN outcome: an AddTransaction may still have gone through, so the caller
// must ask getLastOperation before trying again.
//
// SECRETS. The credentials and the full voucher code never appear in a thrown
// message or a log line. Errors carry the method, the HTTP status, or the
// fault's own text only.
//
// Dormant until every MULTIPASS_* variable below is set (isConfigured). There is
// no default URL: a missing variable hides the voucher field, it never falls back
// to the test service.

const NS = 'https://wsSec1.mltp.co.il/GenericTransactionsService.asmx';
const AGOROT_PER_NIS = 100;
const DEFAULT_TIMEOUT_MS = 10 * 1000;
// GetLastOperation's OperationCode values (PDF, "GetLastOperation Response").
const OP_ADD_TRANSACTION = 'rcAddTransaction';
const OP_NOTHING_FOUND = 'rcGetLastOperation';
const OP_CODES = { 1: OP_ADD_TRANSACTION, 3: 'rcDeleteTransaction', 29: OP_NOTHING_FOUND };

// Read at call time, so an environment that gains its variables needs no restart
// of this module and tests can set them per case.
function config() {
  const env = process.env;
  const timeout = Number(env.MULTIPASS_TIMEOUT_MS);
  return {
    url: (env.MULTIPASS_URL || '').trim(),
    orgId: (env.MULTIPASS_ORG_ID || '').trim(),
    user: env.MULTIPASS_USER || '',
    password: env.MULTIPASS_PASSWORD || '',
    posId: (env.MULTIPASS_POS_ID || '').trim(),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

function isConfigured() {
  const c = config();
  return Boolean(c.url && c.orgId && c.user && c.password && c.posId);
}

function xmlEscape(v) {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(v) {
  return String(v)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

// Shekels → agorot as an integer. Refuses anything that is not a whole number of
// agorot, so a rounding slip shows up as an error instead of a wrong charge.
function toAgorot(nis) {
  const n = Number(nis);
  if (!Number.isFinite(n)) throw new Error('multipass amount is not a number');
  const a = Math.round(n * AGOROT_PER_NIS);
  if (Math.abs(a - n * AGOROT_PER_NIS) > 1e-6) {
    throw new Error('multipass amount has more than two decimals');
  }
  return a;
}

function fromAgorot(a) {
  const n = Number(a);
  return Number.isFinite(n) ? Math.round(n) / AGOROT_PER_NIS : null;
}

// PosDateTime: Israel wall-clock time, no offset, as in every PDF example.
function posDateTime(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jerusalem',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

// The voucher code as the buyer may type it (spaces, dashes) → digits only, or
// null. The UI rule from the PDF's appendix A: digits only, up to 40.
function normalizeCode(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\s-]/g, '');
  return /^\d{1,40}$/.test(s) ? s : null;
}

function last4(code) {
  const s = String(code || '');
  return s.slice(-4);
}

// One request envelope. `fields` is an ordered list of [name, value]; the
// credentials, PosId and PosDateTime are added here.
function buildEnvelope(method, fields, { cfg = config(), now } = {}) {
  const all = [
    ['OrganizationID', cfg.orgId],
    ['OrganizationUserName', cfg.user],
    ['OrganizationPassword', cfg.password],
    ...fields,
    ['PosId', cfg.posId],
    ['PosDateTime', posDateTime(now)],
  ];
  const inner = all.map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`).join('');
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"' +
    ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"' +
    ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">' +
    `<soap:Body><${method} xmlns="${NS}"><tranInfo>${inner}</tranInfo></${method}></soap:Body>` +
    '</soap:Envelope>'
  );
}

// The text of the first <name> element (any namespace prefix), unescaped, or
// null when absent. An empty or self-closed element reads as ''.
function readTag(xml, name) {
  const re = new RegExp(
    `<(?:[\\w-]+:)?${name}(?:\\s[^>]*?)?(?:\\/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`
  );
  const m = re.exec(xml);
  if (!m) return null;
  return m[1] == null ? '' : xmlUnescape(m[1]).trim();
}

function readInt(xml, name) {
  const v = readTag(xml, name);
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

class MultipassError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MultipassError';
    // Every throw from call() means "outcome unknown" (see OUTCOMES above).
    this.uncertain = true;
  }
}

async function call(method, fields, opts = {}) {
  const cfg = config();
  if (!isConfigured()) throw new MultipassError('multipass not configured');
  const body = buildEnvelope(method, fields, { cfg, now: opts.now });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  let res;
  let text;
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: `"${NS}/${method}"`,
      },
      body,
      signal: ctrl.signal,
    });
    text = await res.text();
  } catch (e) {
    const timedOut = ctrl.signal.aborted;
    throw new MultipassError(
      'multipass ' + method + (timedOut ? ' timed out' : ' failed: ' + ((e && e.name) || 'error'))
    );
  } finally {
    clearTimeout(timer);
  }
  const fault = readTag(text || '', 'faultstring');
  if (fault != null) {
    throw new MultipassError('multipass ' + method + ' fault: ' + fault.slice(0, 160));
  }
  if (!res.ok) throw new MultipassError('multipass ' + method + ' http ' + res.status);
  // Read only inside <MethodResult>, so a same-named element elsewhere in the
  // envelope can never stand in for a field of the reply.
  const start = (text || '').search(new RegExp(`<(?:[\\w-]+:)?${method}Result[\\s>/]`));
  if (start < 0) throw new MultipassError('multipass ' + method + ' reply unreadable');
  const raw = text.slice(start);
  const resultId = readInt(raw, 'ResultId') ?? readInt(raw, 'ResultID');
  if (resultId == null) throw new MultipassError('multipass ' + method + ' reply has no ResultId');
  return { raw, resultId, error: resultId === 0 ? null : readTag(raw, 'ErrorMessage') || '' };
}

// `error` is Multipass's ErrorMessage on a refusal; `resultMessage` its
// ResultMessage, which some replies carry the explanation in instead. Both are
// Multipass's own words, raw (they may hold markup such as "<br>"): before a
// person sees one it goes through textFor() in server/gift-vouchers.js.
function common(r) {
  return {
    ok: r.resultId === 0,
    resultId: r.resultId,
    error: r.error,
    resultMessage: readTag(r.raw, 'ResultMessage') || '',
  };
}

// The voucher's balance. Never charges anything.
async function getBudget(cardCode, opts) {
  const r = await call(
    'GetBudget',
    [
      ['CardId', 0],
      ['CardCode', cardCode],
      ['PinNumber', 0],
    ],
    opts
  );
  if (r.resultId !== 0) return common(r);
  return {
    ...common(r),
    balance: fromAgorot(readInt(r.raw, 'UpdatedBugdet')),
    companyId: readInt(r.raw, 'CompanyId'),
    clientName: readTag(r.raw, 'ClientName') || null,
  };
}

function transactionReply(r) {
  if (r.resultId !== 0) return common(r);
  return {
    ...common(r),
    // ResultId 0 does NOT mean money moved: ApprovedSum is the amount taken, and
    // may be less than asked for (a partial approval) or zero.
    approved: fromAgorot(readInt(r.raw, 'ApprovedSum')) ?? 0,
    mltpTransactionId: readTag(r.raw, 'MltpTransactionId') || null,
    balance: fromAgorot(readInt(r.raw, 'UpdatedBugdet')),
    companyId: readInt(r.raw, 'CompanyId'),
  };
}

// Redeem `amount` ₪ from the voucher toward a purchase of `total` ₪ (TranType
// "S", an amount transaction, as the PDF's appendix requires). posTranId is ours,
// at most 50 characters, and must be unique per attempt.
async function addTransaction({ cardCode, posTranId, amount, total }, opts) {
  const value = toAgorot(amount);
  const sum = toAgorot(total == null ? amount : total);
  if (!(value > 0)) throw new Error('multipass redeem amount must be positive');
  if (sum < value) throw new Error('multipass total is below the redeem amount');
  return transactionReply(
    await call('AddTransaction', transactionFields({ cardCode, posTranId, sum, value }), opts)
  );
}

// Give `amount` ₪ back to the voucher: an AddTransaction with negative sums.
// PENDING (server/MULTIPASS.md): the field table says TranValue "0" for a refund,
// the PDF's worked example sends it negative like TranSum and is approved; this
// follows the example until the test service says otherwise.
async function refund({ cardCode, posTranId, amount }, opts) {
  const value = toAgorot(amount);
  if (!(value > 0)) throw new Error('multipass refund amount must be positive');
  return transactionReply(
    await call(
      'AddTransaction',
      transactionFields({ cardCode, posTranId, sum: -value, value: -value }),
      opts
    )
  );
}

function transactionFields({ cardCode, posTranId, sum, value }) {
  const id = String(posTranId || '');
  if (!id || id.length > 50) throw new Error('multipass PosTranId must be 1-50 characters');
  return [
    ['CardId', 0],
    ['CardCode', cardCode],
    ['PinNumber', 0],
    ['PosTranId', id],
    ['TranType', 'S'],
    ['IsMaster', 'N'],
    ['MasterAmount', '0'],
    ['TranValue', value],
    ['TranSum', sum],
    ['TransactionId', 0],
  ];
}

// Undo a redemption entirely, by the MltpTransactionId it returned.
async function deleteTransaction(mltpTransactionId, opts) {
  const id = String(mltpTransactionId || '');
  if (!/^\d+$/.test(id)) throw new Error('multipass transaction id must be numeric');
  const r = await call('DeleteTransaction', [['TransactionId', id]], opts);
  return common(r);
}

// NOT FOR RECOVERY. Live on the test service (2026-12-20, from staging) it did not
// see our own AddTransaction at all: right after a successful one, and again up to
// two minutes later, it answered ResultId 176, OperationCode rcGetLastOperation,
// "לא נמצאו פעולות מקופה זו וכרטיס זה מהזמן האחרון". Read as "nothing found", that
// sends the redemption AGAIN. Recovery uses getLastTransactions below. Kept only
// because the PDF describes it.
//
// The last operation this POS made on this voucher in the past 10 minutes.
// { found: false } when there is none
// (OperationCode rcGetLastOperation). A refused original comes back as that same
// refusal: { found: true, ok: false }. A refused LOOKUP (no OperationCode) throws,
// like any other unknown outcome. The caller must still match `posTranId` to its
// own attempt before trusting found: true — it is the last operation on the CARD,
// which may be someone else's.
async function getLastOperation(cardCode, opts) {
  const r = await call(
    'GetLastOperation',
    [
      ['CardId', 0],
      ['CardCode', cardCode],
      ['PinNumber', 0],
    ],
    opts
  );
  const rawCode = readTag(r.raw, 'OperationCode');
  const operation = OP_CODES[rawCode] || rawCode || null;
  if (operation === OP_NOTHING_FOUND) return { found: false };
  // A refusal with no OperationCode is the LOOKUP itself being refused (bad
  // credentials, a blocked POS), not the original operation. It says nothing
  // about whether the redemption went through, so it must not read as "found,
  // refused": a caller would then retry and could redeem twice.
  if (!operation) {
    throw new MultipassError('multipass GetLastOperation refused without an operation');
  }
  const base = transactionReply(r);
  return {
    found: true,
    operation,
    posTranId: readTag(r.raw, 'PosTranId') || null,
    ...base,
  };
}

// THE VOUCHER'S RECENT HISTORY, newest first — how a timed-out AddTransaction (or
// an owner's credit) is found out. In the service's WSDL, not in the PDF; checked
// live from staging on 2026-12-20: it showed our charge at once, with OUR PosTranId.
//
// Each row: { tranId (= MltpTransactionId), posTranId, approved, gross, budget,
// activityDate, deletedDate, isActive, operationType }. Amounts here are SHEKELS
// (ApprovedSum 1 for a 1 ₪ charge, -1.5 for a credit), unlike every other call,
// which is in agorot. A cancelled (deleted) transaction stays in the list with
// IsActive false and a DeletedDate.
//
// Returns { transactions, records } where `records` is how many were asked for:
// a full list may have pushed an older row out. A refused lookup THROWS (an
// uncertain outcome): it says nothing about whether our call landed.
const HISTORY_RECORDS = 10;
async function getLastTransactions(cardCode, opts = {}) {
  const records =
    Number.isInteger(opts.records) && opts.records > 0 ? opts.records : HISTORY_RECORDS;
  const r = await call(
    'GetLastTransactions',
    [
      ['CardId', 0],
      ['CardCode', cardCode],
      ['PinNumber', 0],
      ['RecordsNumToShow', records],
    ],
    opts
  );
  if (r.resultId !== 0) {
    throw new MultipassError('multipass GetLastTransactions refused (' + r.resultId + ')');
  }
  const transactions = [];
  const re = /<(?:[\w-]+:)?HistoryTranInfo(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?HistoryTranInfo>/g;
  let m;
  while ((m = re.exec(r.raw))) {
    const x = m[1];
    const nis = (tag) => {
      const v = readTag(x, tag);
      const n = v == null || v === '' ? NaN : Number(v);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
    };
    const deleted = readTag(x, 'DeletedDate');
    transactions.push({
      tranId: readTag(x, 'TranId') || null,
      posTranId: readTag(x, 'PosTranId') || null,
      approved: nis('ApprovedSum'),
      gross: nis('GrossSum'),
      budget: nis('Budget'),
      activityDate: readTag(x, 'ActivityDate') || null,
      deletedDate: deleted ? deleted : null,
      isActive: String(readTag(x, 'IsActive')).toLowerCase() === 'true',
      operationType: readTag(x, 'OperationType') || null,
    });
  }
  return { transactions, records };
}

module.exports = {
  NS,
  HISTORY_RECORDS,
  AGOROT_PER_NIS,
  OP_ADD_TRANSACTION,
  isConfigured,
  normalizeCode,
  last4,
  toAgorot,
  fromAgorot,
  posDateTime,
  buildEnvelope,
  readTag,
  getBudget,
  addTransaction,
  refund,
  deleteTransaction,
  getLastOperation,
  getLastTransactions,
  MultipassError,
};
