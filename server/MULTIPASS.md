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

| Call                | What we send                                                                                                                                | What we read                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `GetBudget`         | `CardId 0`, `CardCode`, `PinNumber 0`                                                                                                       | `UpdatedBugdet` (sic), `CompanyId`, `ClientName`                                  |
| `AddTransaction`    | `CardId 0`, `CardCode`, `PinNumber 0`, `PosTranId`, `TranType S`, `IsMaster N`, `MasterAmount 0`, `TranValue`, `TranSum`, `TransactionId 0` | `ApprovedSum`, `MltpTransactionId`, `UpdatedBugdet`, `CompanyId`, `ResultMessage` |
| `DeleteTransaction` | `TransactionId` = the redemption's `MltpTransactionId`                                                                                      | `ResultId`                                                                        |
| `GetLastOperation`  | `CardId 0`, `CardCode`, `PinNumber 0`                                                                                                       | `OperationCode`, `PosTranId`, `ApprovedSum`, `MltpTransactionId`                  |

`ResultId` 0 is success; anything else is a refusal with its text in
`ErrorMessage`. There is no table of error codes. The buyer sees a general message;
the text goes to the log (never with the voucher code).

**`ResultId` 0 does not mean money moved.** `ApprovedSum` is what was taken. It can
be less than asked for (a partial approval) or zero.

What the client returns: a reply is `{ ok, resultId, error, ... }`. A call that
throws (timeout, network, HTTP error, SOAP fault, unreadable reply) has an
**unknown** outcome (`err.uncertain`): an `AddTransaction` may have gone through,
so the caller asks `GetLastOperation` before trying again, and never sends the same
`PosTranId` twice.

## Amounts are agorot

Everything outside `server/multipass.js` is in shekels. On the wire, `TranSum`,
`TranValue`, `ApprovedSum` and `UpdatedBugdet` are **agorot**: the field tables say
so (40 ₪ = `4000`), and the `AddTransaction` example sends `150` and gets a balance
of `1156208` next to the receipt text "11562.08 שח". The `1.5` values elsewhere in
the PDF come from `GetLastTransactions`, a different call that reports in
shekels, which we don't use. Pinned in `tests/unit/multipass.test.js`.

## Recovery after a timeout

`GetLastOperation` and `GetLastTransactions` are two different calls, not two
names for one:

- `GetLastOperation` returns the last operation this POS made on this card in the
  past 10 minutes, as the original call's reply, with `OperationCode`
  (`rcAddTransaction` = 1, `rcDeleteTransaction` = 3; `rcGetLastOperation` = 29
  means nothing was found) and our `PosTranId`. This is the one we use.
- `GetLastTransactions` is a history list by `CardId` (`RecordsNumToShow`) with
  shekel amounts. Not used.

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
6. **A timeout** on `AddTransaction`: `GetLastOperation` is read back and trusted
   only when it carries our own `PosTranId`. "Nothing found" sends one more attempt
   under a new id; anything else is left `unknown` and reported. A `PosTranId` is
   `<order>-<run>-<line>-<attempt>`, so no id is ever sent twice.
7. **A restart mid-run** is not resumed. Each line's outcome is written the moment
   Multipass answers (and its hold dropped), so only the attempt in flight can be
   unknown. The run is marked `interrupted` at boot and the owner is told which
   attempt that was. While interrupted, pay/init refuses (`gift_interrupted`) and a
   card charge that lands is kept once but redeems nothing, until the owner checks
   Multipass and rules on the attempt that was in flight. At boot that attempt is
   looked up once (`GetLastOperation`, trusted only for our own `PosTranId`) to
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

**The guessing block:** 10 failed checks or adds inside a minute, by collection or
by client address, block voucher entry for 15 minutes. No reCAPTCHA (the owner's
decision). Removing a voucher is never blocked.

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

In the order dialog on the orders page (`site/js/gift-voucher-admin.js`, owner key
only; the staff key gets neither the section nor the routes):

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
landed (`…/gift/:n/op/resolve`). For a credit she can ask Multipass first
(`…/op/lookup` with the full number; only our own `PosTranId` counts). Without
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

## Open items

Checks against the test service (spec 3.5). All **PENDING**: on 2026-11-30 the
test host answered 403 from Cloudflare ("Attention Required") to a request from a
developer machine, before reaching Multipass. The production host answers 200 to
the same request. Whitelisting is being requested through BUYME.

- **Access restriction.** The test host has one, at the Cloudflare level. Which IPs
  it allows, and whether production does the same, is the open question.
- **Railway static outbound IPs.** Railway's egress addresses change unless the
  project enables static outbound IPs. If Multipass whitelists by IP, staging and
  production both need them first.
- **Amount unit, live.** Redeem 1 ₪ from a test voucher and confirm the balance
  drops by 1 ₪, not 1 agora. Then give it back with `DeleteTransaction`.
- **`GetLastOperation`, live.** Confirm the method exists on the `.asmx` service,
  and the shape of its "nothing found" reply.
- **Refund fields.** The field table says a refund sends `TranSum` negative and
  `TranValue` `0`; the worked example sends both negative and is approved. The
  client follows the example until the test service says otherwise.
- **Inactive voucher.** `111863716278`: confirm it is a `ResultId` refusal and
  record its text.
