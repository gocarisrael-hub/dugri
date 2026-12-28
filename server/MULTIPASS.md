# Multipass (BUYME gift vouchers)

Buyers pay with BUYME gift vouchers, which run on Multipass. A voucher can pay the
whole order, or part of it with the rest charged by card through Tranzila. The
client is `server/multipass.js`; the checkout is described under "At checkout".
Admin cancel and credit, and the monthly report: "The owner's side" below.

Source: "Multipass Standard POS WS Interface", 08/05/2023,
https://wssec1.mltp.co.il/Docs/MultipassWebApi.pdf (read in full 2026-11-30).

## Environment

Set per environment. If any one is missing the voucher field is not shown at all
and the client refuses every call. There is no default URL and no silent fallback
to the test service, the same rule as `PAYMENT_PROVIDER` in `server/TRANZILA.md`.

| Variable               | Value                                                                  |
| ---------------------- | ---------------------------------------------------------------------- |
| `MULTIPASS_URL`        | the `.asmx` address: test on staging, production on production (below) |
| `MULTIPASS_ORG_ID`     | `OrganizationID`                                                       |
| `MULTIPASS_USER`       | `OrganizationUserName`                                                 |
| `MULTIPASS_PASSWORD`   | `OrganizationPassword`                                                 |
| `MULTIPASS_POS_ID`     | `PosId`                                                                |
| `MULTIPASS_TIMEOUT_MS` | _optional_, 10000                                                      |

The captcha on every voucher check (Cloudflare Turnstile, below) needs two more,
under the same rule: without both, the box is not shown and the routes refuse.

| Variable               | Value                                                                  |
| ---------------------- | ---------------------------------------------------------------------- |
| `TURNSTILE_SITE_KEY`   | the widget's site key (public; the page gets it from `gift/list`)      |
| `TURNSTILE_SECRET_KEY` | the widget's secret key (server only)                                  |
| `TURNSTILE_HOSTNAMES`  | _optional_, comma-separated: the hostnames a token must have come from |

Both keys are set on staging and production (27.12.2026), from one managed-mode
widget in the Cloudflare dashboard for `dugri-israel.co.il` and
`dugri-staging.up.railway.app`. A new environment needs its hostname added to that
widget. Cloudflare's documented test keys (site `1x00000000000000000000AA`, secret
`1x0000000000000000000000000000000AA` always passes; `2x…` always fails) are for
tests only: the test site key hands out the same dummy token every time, which our
single-use rule refuses from the second check on.

| Service    | Address                                                         |
| ---------- | --------------------------------------------------------------- |
| Test       | `https://wstestsec1.mltp.co.il/GenericTransactionsService.asmx` |
| Production | `https://wssec1.mltp.co.il/GenericTransactionsService.asmx`     |

The test credentials (OrganizationID 44, POS 11281, user and password) are in the
PDF's "Test" chapter. They are not written here or in any committed file.
Production credentials and the production POS ID come from Multipass only after
they approve our implementation.

Test vouchers (from the PDF): `101614724667`, `111863797883`, `111863802996` have
a balance; `141979618646` returns CompanyId 1321 (a test company, not BUYME);
`111863716278` is refused as an inactive card.

## The protocol

SOAP 1.1, `Content-Type: text/xml; charset=utf-8`,
`SOAPAction: "https://wsSec1.mltp.co.il/GenericTransactionsService.asmx/<Method>"`.
The XML namespace is `https://wsSec1.mltp.co.il/GenericTransactionsService.asmx`
on both services (the PDF's examples use it against the test host too). Every call
takes one `tranInfo` element; the client adds the credentials, `PosId` and
`PosDateTime` (Israel wall-clock time, no offset).

| Call                  | What we send                                                                                                                                | What we read                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GetBudget`           | `CardId 0`, `CardCode`, `PinNumber 0`                                                                                                       | `UpdatedBugdet` (sic), `CompanyId`, `ClientName`                                                  |
| `AddTransaction`      | `CardId 0`, `CardCode`, `PinNumber 0`, `PosTranId`, `TranType S`, `IsMaster N`, `MasterAmount 0`, `TranValue`, `TranSum`, `TransactionId 0` | `ApprovedSum`, `MltpTransactionId`, `UpdatedBugdet`, `CompanyId`, `ResultMessage`                 |
| `DeleteTransaction`   | `TransactionId` = the redemption's `MltpTransactionId`                                                                                      | `ResultId`                                                                                        |
| `GetLastTransactions` | `CardId 0`, `CardCode`, `PinNumber 0`, `RecordsNumToShow`                                                                                   | `HistoryTranInfo` rows: `TranId`, `PosTranId`, `ApprovedSum` (shekels), `IsActive`, `DeletedDate` |

`ResultId` 0 is success; anything else is a refusal with its text in
`ErrorMessage` (some replies carry it in `ResultMessage` instead). There is no
table of error codes.

**Multipass's own text is shown** (BUYME's requirement, 27.12.2026), to the buyer on
every refusal she meets (a balance check, an add, the re-check at pay/init, a
redemption at pay/init) and to the owner in the order dialog (cancel, credit) and
in the short-redemption alert. It is cleaned first (`textFor` in
`server/gift-vouchers.js`): tags stripped (the test service answers an inactive
card with `כרטיס לא מאוקטב <br>`, ResultId 34), control characters and extra
whitespace removed, any run of 8+ digits masked so a voucher number is never echoed,
and capped at 200 characters. `ErrorMessage` first, then `ResultMessage`. When
Multipass sends nothing, the settings message is the fallback. The log keeps
`ResultId` plus the cleaned text, never the code.

**Partial approval.** BUYME's note calls the approved amount "ApprovedBudgetSum";
the WSDL has only `ApprovedSum` (and `ApprovedPoints`), so `ApprovedSum` it is. When
it is below what was asked, the buyer sees how much of how much (settings
`partial`, `{approved}` and `{requested}`), with Multipass's words beside it when it
sent any; an admin credit answers `partial`, `approved` and `requested`, and the
dialog says so.

**`ResultId` 0 does not mean money moved.** `ApprovedSum` is what was taken. It can
be less than asked for (a partial approval) or zero.

What the client returns: a reply is `{ ok, resultId, error, ... }`. A call that
throws (timeout, network, HTTP error, SOAP fault, unreadable reply) has an
**unknown** outcome (`err.uncertain`): an `AddTransaction` may have gone through,
so the caller reads the voucher's history (`GetLastTransactions`) for its own
`PosTranId` before trying again, and never sends the same `PosTranId` twice.

## Amounts are agorot

Everything outside `server/multipass.js` is in shekels. On the wire, `TranSum`,
`TranValue`, `ApprovedSum` and `UpdatedBugdet` are **agorot**: the field tables say
so (40 ₪ = `4000`), and the `AddTransaction` example sends `150` and gets a balance
of `1156208` next to the receipt text "11562.08 שח". **Confirmed live** (staging,
2026-12-20): a 1 ₪ `AddTransaction` was approved and the balance dropped by 1 ₪.
Pinned in `tests/unit/multipass.test.js`.

The one exception: `GetLastTransactions` reports its amounts in **shekels**
(`ApprovedSum` 1 for that 1 ₪ charge, -1.5 for a 1.50 ₪ credit). The client
returns them as they are, in shekels, like everything outside it.

## Recovery after a timeout

After a timeout (any uncertain outcome) the voucher's recent history is read with
`GetLastTransactions` (newest first, 10 rows), looking for OUR `PosTranId`:

- **there and active** (`IsActive` true, no `DeletedDate`) → it went through:
  redeemed, at the row's `ApprovedSum` (shekels), with `TranId` as its
  `MltpTransactionId`;
- **there but cancelled since** → unknown, nothing resent;
- **not there**, with fewer rows than asked for → read once more after a short
  pause (`GIFT_VOUCHER_RECHECK_MS`, default 3000; it may still be on its way inside
  Multipass); still not there → it never arrived, and one more attempt goes out
  under a new `PosTranId`;
- **not there in a full page** (an older row may have been pushed out), or the
  lookup itself failed or was refused → unknown, nothing resent, the owner is told.

The same lookup pre-fills the owner's ruling on an interrupted run at boot, and the
admin's "check in Multipass" for a cancel or credit whose answer was lost (a lost
cancel: the ORIGINAL redemption's row turns inactive once the delete lands).

**Not `GetLastOperation`.** The PDF offers it for exactly this, but live on the test
service (2026-12-20, from staging) it did not see our own `AddTransaction`: right
after a successful one, and again at 3, 10, 20, 60 and 120 seconds, it answered
`ResultId` 176, `OperationCode` `rcGetLastOperation`, "לא נמצאו פעולות מקופה זו
וכרטיס זה מהזמן האחרון". Read as "nothing found", recovery would have sent the
redemption again: a double charge on every timed-out payment. `GetLastTransactions`
(in the service's WSDL, not the PDF) showed our charge at once, with our
`PosTranId`. `getLastOperation` stays in the client only because the PDF describes
it; nothing uses it.

## Giving money back

- **Cancel**: `DeleteTransaction` with the redemption's `MltpTransactionId`. The
  whole amount returns to the voucher.
- **Partial credit**: `AddTransaction`, `TranType S`, with negative sums, up to
  what was redeemed minus earlier credits.

If a cancel fails (for example after the day closes), a full negative credit does
the same for the buyer.

## Voucher codes

The buyer types digits only, up to 40 (the PDF's appendix A); spaces and dashes
are stripped. There is no expiry field: BUYME vouchers have none, so `PinNumber`
is always `0`. The full code lives only in the pay session until the redemption
finishes or is dropped; after that only the last four digits are kept. The code is
never logged and never sent to the Meta pixel or analytics.

## At checkout

Switched on by the admin setting `gift_voucher.enabled` (default off), and only
shown when every `MULTIPASS_*` variable is set. The messages the buyer sees are in
the same settings section; the box's fixed labels are edited in place on
`collect.html` (`data-edit`).

| Piece                                                              | File                                   |
| ------------------------------------------------------------------ | -------------------------------------- |
| Buyer routes: `gift/list`, `gift/check`, `gift/add`, `gift/remove` | `server/routes/gift-vouchers.js`       |
| Rules: the guessing block, pricing, redemption with recovery       | `server/gift-vouchers.js`              |
| Holds and the per-order record                                     | `server/stores/gift-vouchers.js`       |
| pay/init, settlement, alerts                                       | the payment block of `server/index.js` |
| The box on the page                                                | `site/js/gift-voucher.js`              |

**Nothing is taken from a voucher until the order is paid.** "מימוש" on the page
only adds the voucher to the order as a hold.

1. **Pricing order:** price × copies, coupon, shipping, then vouchers. Each voucher
   takes at most what is still due.
2. **pay/init re-reads every balance** first. One that dropped comes back as
   `gift_changed` (409) with the new amount, before any card window opens.
3. **Vouchers cover everything:** they are redeemed in pay/init, and the order is
   paid the way a 100%-coupon order is.
4. **A card part remains:** the card window opens on the remainder only (the
   session's `charged_total`, which the Tranzila sweep matches exactly). When that
   charge settles, `settleVerifiedPayment` records the card part on
   `order.gift_settle.cards` (it counts as spent at once), redeems the vouchers,
   and only then marks the order paid.
5. **A voucher comes up short** (refused, or `ApprovedSum` below what was asked):
   the order stays unpaid and what was taken stays on it. The next pay/init charges
   only the difference. The owner is alerted with each voucher's outcome; the buyer
   is mailed her pay link (the payment reminder). The card charge is not undone.
6. **A timeout** on `AddTransaction`: the voucher's history (`GetLastTransactions`)
   is read for our own `PosTranId` (see "Recovery after a timeout"). Not there,
   twice, sends one more attempt under a new id; anything uncertain is left
   `unknown` and reported. A `PosTranId` is
   `<order>-<run>-<line>-<attempt>`, so no id is ever sent twice.
7. **A restart mid-run** is not resumed. Each line's outcome is written the moment
   Multipass answers (and its hold dropped), so only the attempt in flight can be
   unknown. The run is marked `interrupted` at boot and the owner is told which
   attempt that was. While interrupted, pay/init refuses (`gift_interrupted`) and a
   card charge that lands is kept once but redeems nothing, until the owner checks
   Multipass and rules on the attempt that was in flight. At boot that attempt is
   looked up once (`GetLastTransactions`, by our own `PosTranId`) to
   pre-fill her ruling, and its full code is dropped either way.
   `GET /api/admin/collections/:id/gift/resolve` shows it;
   `POST` with `{ verdict: 'redeemed', approved, mltp_tx_id }` or
   `{ verdict: 'not_redeemed' }` records the ruling on the order like any
   redemption, so the next pay/init can never redo it.
8. **One card charge pays once.** A card part recorded beside the order's vouchers
   is never added again: a replayed callback or a second sweep for it settles
   nothing.
9. **Two pay/inits at once:** a run re-reads the order, the holds and what is
   already paid after it starts, and stops if another request got there first.
10. **A short card order** releases its card window, so the buyer can pay the rest
    or add a voucher at once.
11. **Before a resend after a timeout**, "nothing found" is read back once more
    after a short pause (`GIFT_VOUCHER_RECHECK_MS`, default 3000), since the
    transaction may still be on its way inside Multipass.
12. **BUYME vouchers only** (the owner's decision, 28.12.2026). Multipass
    separates companies: on staging the test card of CompanyId 1321 passed
    `GetBudget` (3293.54) but `AddTransaction` refused it ("כרטיס לא מוכר") at
    settle, after the other voucher had been taken, so the order went short. The
    setting `gift_voucher.allowed_companies` (default `[1006]`, BUYME; never
    empty, positive whole ids, no repeats) is checked three times: - `gift/check` and `gift/add`: a `GetBudget` whose `CompanyId` is not on the
    list, or has none (fail closed, logged), is refused (400, `error:
'company'`) with the settings text `error_company`, counted as a failed
    attempt like a refused card, and never becomes a hold; - pay/init's re-read: a hold whose `CompanyId` (now, or as stored when it was
    added) is not on the list is dropped, and the buyer gets `gift_changed`
    with `error_company` before any card window opens; - settle: a line whose stored `CompanyId` is not on the list is never sent to
    `AddTransaction`; it is recorded `refused` with `error_company` and the run
    comes up short the normal way.

`order.gift_settle.missing` is what that run left missing, a record only. pay/init
recomputes what is due from the voucher records (`giftCredit`: redeemed, net of
credits, cancelled ones excluded) and the card parts, so a later cancel by the
owner is reflected at once.

**The captcha (Cloudflare Turnstile):** BUYME required one before their review,
and the owner chose Turnstile (27.12.2026), reversing the spec's "no reCAPTCHA".
Every call that asks Multipass for a balance on the buyer's behalf, `gift/check`
and `gift/add`, carries a fresh token (`turnstile_token`). The server verifies it
at Cloudflare's siteverify (`server/turnstile.js`, 5 s timeout) BEFORE the
guessing block reserves an attempt and before Multipass is called. Missing,
refused, reused or unverifiable (siteverify unreachable, logged) → 403 with the
settings message `error_captcha`; Multipass is never asked, and it is not counted
as a guess. A token is good once: besides Cloudflare's own check, the server
remembers accepted tokens for ten minutes. The page resets the widget after every
call, and loads Cloudflare's script only when the voucher box is shown and opened.
`pay/init` re-reads the balance of vouchers already held, but those passed a
captcha on add and the buyer sends no code there, so it asks for no token. The app
sends no Content-Security-Policy, so nothing else had to allow the script.

**The guessing block**, kept beside the captcha: 10 failed checks or adds inside a
minute, by collection or by client address, block voucher entry for 15 minutes.
Removing a voucher is never blocked.

**Where the code lives:** only in `gift_holds` in the data file, apart from every
collection, until its redemption finishes or the hold is removed or a day old. Day-old
holds are swept across the store at boot and hourly, not only when their
collection is opened. The guessing block reserves each attempt before the call to
Multipass, so parallel guesses cannot all slip past it.
The order keeps the last four digits. The code is never logged, never returned
to the page, and never sent to the Meta pixel or analytics.

**Tax documents:** until a document with a voucher payment line can be issued
automatically (open item below), every order paid partly or wholly by voucher
sends the owner an alert with the order, the voucher and card amounts, and each
`MltpTransactionId`, so she can issue the invoice by hand.

## The owner's side

In the order dialog on the orders page (`site/js/gift-voucher-admin.js`, owner key;
BUYME's reviewer gets the same section on her own page, see "BUYME review access"
below; the staff key gets neither the section nor the routes):

- each voucher on the order: last four digits, amount, status, date,
  `MltpTransactionId`, `PosTranId`, `CompanyId`, and any credits;
- **ביטול שובר**: the whole amount back with `DeleteTransaction`
  (`POST /api/admin/collections/:id/gift/:n/cancel`). Refused by Multipass, or
  after a partial credit (a delete would return that part twice), it asks for the
  full number and credits what is left instead;
- **זיכוי שובר**: part of it back (`…/gift/:n/credit`, `{ code, amount }`), never
  more than was taken less earlier credits;
- an **interrupted** redemption shows the attempt in flight and what Multipass
  said about it at boot, and takes her ruling (`…/gift/resolve`).

**One operation at a time, none after an unknown.** Each cancel or credit opens
an op on the record (`rec.ops`) before calling Multipass, in the same step that
checks no other is open; a second one meanwhile is refused (`busy`). An answer
that never comes (or a restart mid-call) leaves the op `unknown`, and the voucher
takes no cancel or credit until she has looked in Multipass and said whether it
landed (`…/gift/:n/op/resolve`). She can ask Multipass first
(`…/op/lookup` with the full number: the voucher's history, our own `PosTranId`
for a credit, the original redemption's row for a cancel). Without
this, a retry after a delete that did land is refused by Multipass, which reads
as `needs_code`, which credits the whole amount a second time. A credit's
remaining amount is judged when its answer is written, and a credit past what
was taken is kept and flagged (`over_refunded`), never hidden.

The one road to a double refund left is a wrong ruling: an unanswered cancel
ruled "did not land" that DID land. The next cancel is then refused by Multipass
(already cancelled) and asks for the full number to credit, so on a voucher with
such a ruling that answer carries `recheck: true` and the page shows a warning to
check the transaction in the Multipass portal before crediting.

The **monthly report** files each redemption under the Israel month it happened
in, and its cancels and credits on that same row, whenever they were made: the
row is what BUYME reconciles against (the redemption, net + 68). So a credit made
in a later month changes an earlier month's row, and the page says so.

The report is on the revenue page (`site/admin-revenue.html`,
`GET /api/admin/gift-vouchers/report?month=YYYY-MM`, `&format=csv` for the file):
one row per redemption in the Israel month it happened, totals by `CompanyId`
(Multipass's settlement is separated by company), and what went back. BUYME's
20% fee is on the voucher amount only.

## BUYME review access

BUYME's reviewer tests on staging herself: the buyer flow, and cancelling and
crediting vouchers. She gets a third admin key, `GIFT_REVIEW_KEY` (role
`reviewer`, `server/review-access.js`), beside the owner's and the staff key.
Unset, the role does not exist.

What her key reaches, enforced in `requireAdmin` for every admin route:

- `GET /api/admin/whoami` and `GET /api/admin/collections`, which for her lists
  only the orders marked for review, each as its reference, date, payment and
  voucher records. No name, email, phone, address, comment, words or photos.
- On a marked order: `…/gift/resolve` (GET, POST) and `…/gift/:n/cancel`,
  `/credit`, `/op/lookup`, `/op/resolve`.
- Everything else under `/api/admin` answers 403. A route about an order that is
  not marked answers 404 `not found`, exactly like an order that does not exist.
  It is an allowlist, so a new admin route is closed to her by default;
  `tests/unit/gift-review-key.test.js` walks every registered route with her key.

Her page is `admin-review.html?key=<GIFT_REVIEW_KEY>`. Any other admin page,
`admin.html` included, sends her there. The owner can open the same page with her
own key to see what the reviewer sees.

Every voucher op records the role that ran it (`op.by`, `op.resolved_by`,
`gift_settle.resolved_by`), and the log names it, e.g.
`[gift-voucher] DG-1042: cancel on voucher 1 (•••• 4667) by reviewer`.

To set it up (staging only):

1. Set the key: `railway variables --set GIFT_REVIEW_KEY=<long random string>`
   on the staging service. It must differ from `ADMIN_KEY` and `STAFF_KEY`
   (a copy of either is ignored).
2. Mark an order, owner key only (the staff key is refused):
   `curl -X PATCH "$BASE/api/admin/collections/<id>?key=$ADMIN_KEY" -H 'Content-Type: application/json' -d '{"gift_review":true}'`.
   `{"gift_review":false}` unmarks it.
3. Send her `$BASE/admin-review.html?key=<GIFT_REVIEW_KEY>`.

To revoke: unset `GIFT_REVIEW_KEY` (the role stops existing on the next
deploy), or unmark the orders.

## Giving money back without the full code (decided, and a possible change)

A cancel is `DeleteTransaction` and needs only `MltpTransactionId`. A partial
credit, and the fallback when a cancel is refused, are a negative `AddTransaction`,
which needs the FULL voucher number, and the order keeps only the last four. In the admin
(the integrator's decision, 2026-11-30) the owner types the full number in for those;
it is checked against the last four, sent once and never stored.

The alternative, NOT built and needing the owner's decision: keep the full code on
the order encrypted at rest (AES-GCM, a key in a new `MULTIPASS_CODE_KEY`) so
credits are one click. It trades the "drop the code after redemption" rule, and
the code would then sit in the volume backups for the life of the order.

## Tax documents for the voucher part (research, nothing sent)

Multipass require a tax invoice after a voucher payment: ONE document over the
whole amount with a payment line per method (voucher and card), or, when the card
page already issues one for the card part, a second document for the voucher part.
Today Tranzila issues a document for every card charge, so a voucher order gets
one for the card part only, and a voucher-only order gets none. Until the below is
switched on, every voucher order alerts the owner with the figures to issue it by
hand.

What Tranzila's documents API offers (read 2026-11-30, docs only;
[create-document](https://docs.tranzila.com/docs/invoices/invoices-api/create-document),
[invoices-api](https://docs.tranzila.com/docs/invoices/invoices-api)):

- `POST https://billing5.tranzila.com/api/documents_db/create_document`, with the
  same four `X-tranzila-api-*` headers as the rest of the API (`server/tranzila.js`
  `authHeaders`). Every answer is HTTP 200; `status_code` 0 is success.
- `document_type`: `IR` חשבונית מס/קבלה (the default), `IN` חשבונית מס, `RE`
  קבלה, `DI` חשבונית עסקה. `action`: 1 debit, 3 credit (with
  `related_document_number` + `relation_type` to point at the original).
- `payments` is a LIST: one document can carry several lines. Per line:
  `payment_method` and `amount` (required), `other_description`, and card fields
  (`cc_last_4_digits`, `cc_brand`, …). Codes: 1 credit card, 3 cheque, 4 bank
  transfer, 5 cash, 6 PayPal, **10 other**. There is **no voucher / gift-card
  code**: the voucher line is `10` with `other_description` (e.g. "שובר BUYME
  \*\*\*\*4667, מולטיפאס 3639770").
- `items` (name, `unit_price`) must total the `payments`, or it is refused (10008).
- `txnindex` ties a document to a card transaction (the Reports API index).
- **No test mode and no draft are documented.** A create call has to be assumed to
  issue a real, numbered tax document, which cannot be deleted (only cancelled by a
  credit document). Error 10007 ("document base number … not found in terminal
  settings") suggests the documents module must be set up per terminal first.

**Not documented, needs Tranzila (owner, by phone):** whether a document can be
issued for an amount the terminal never charged (the voucher part); whether code
10 with a description is what their accountant-facing reports expect for a
voucher; the `relation_type` values; and a sandbox to try it.

**The request, prepared, NOT sent.** A mixed order (79 ₪: 30 voucher, 49 card),
one חשבונית מס/קבלה over the whole amount, if Tranzila confirm the card part's
automatic document can be switched off for such orders:

```json
{
  "terminal_name": "<terminal>",
  "document_type": "IR",
  "document_date": "2026-12-01",
  "document_language": "heb",
  "document_currency_code": "ILS",
  "client_name": "<buyer>",
  "client_email": "<buyer email>",
  "txnindex": 123456,
  "items": [{ "name": "משחק דוגרי — DG-1028", "unit_price": 79, "units_number": 1 }],
  "payments": [
    { "payment_method": 1, "amount": 49, "cc_last_4_digits": "1234" },
    {
      "payment_method": 10,
      "amount": 30,
      "other_description": "שובר BUYME ****4667 (מולטיפאס 3639770)"
    }
  ]
}
```

Or, keeping Tranzila's automatic document for the card part, a second `IR` for the
voucher part alone (one line, `payment_method` 10). Which of the two the owner
wants, and the first real document, are hers to approve: nothing here is wired in.

## Checked live (2026-12-20)

From inside staging (`railway ssh`, the client in `/app/server/multipass.js`), test
voucher `101614724667`; every test charge was given back, and the balance is back
to 122.96:

- **Access.** The test host sits behind a Cloudflare allow-list. Staging now has
  Railway static outbound IPs, which BUYME whitelisted; the host answers 200.
  Production needs the same (its own static IPs, whitelisted) before it can go on.
- **Amount unit.** Agorot on the wire: a 1 ₪ `AddTransaction` was approved and the
  balance dropped by 1 ₪.
- **Cancel.** `DeleteTransaction` restores the balance.
- **Refund fields.** Negative `TranValue` AND `TranSum` (the worked example, not the
  field table's `TranValue` 0) is approved: `ApprovedSum` -1, balance +1 ₪.
- **Inactive voucher.** `111863716278` is refused: `ResultId` 34, "כרטיס לא מאוקטב".
- **Test vouchers.** `111863797883` and `111863802996` now have balance 0; use
  `101614724667`.
- **Recovery.** `GetLastOperation` is blind to our own transactions (176, above);
  recovery reads `GetLastTransactions` instead.

## Open items

- **Production access.** Production's own static outbound IPs, whitelisted by
  BUYME, and its own credentials and POS ID from Multipass once they approve.
- **Tax documents** for the voucher part: with the owner (see above).
