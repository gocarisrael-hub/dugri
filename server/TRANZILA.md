# Tranzila card payment: setup and how it works

Tranzila is the second card provider, next to PeleCard (`server/PELECARD.md`).
Which one opens new payments is chosen **per Railway environment** with
`PAYMENT_PROVIDER`, so staging can run on Tranzila while production stays on
PeleCard until the switch.

Everything that takes money goes through it: the order (pay/init), coupons
(partial ones charge the discounted amount; 100% coupons never reach a card),
delivery orders, and the delivery upgrade on a paid order (shipping/init).

## Variables

| Variable                         | Value                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| `PAYMENT_PROVIDER`               | `tranzila` (unset or anything else = PeleCard)                                             |
| `TRANZILA_TERMINAL`              | the charge terminal name, e.g. `fxpdugri` (not the `...tok`)                               |
| `TRANZILA_APP_KEY`               | API app (public) key, from My Tranzila                                                     |
| `TRANZILA_SECRET`                | API secret key, from My Tranzila                                                           |
| `TRANZILA_TOKEN_FIELD`           | _optional_, default `dugri_token` (see below)                                              |
| `TRANZILA_HANDSHAKE`             | _optional_, `1` only once Tranzila turns handshake on                                      |
| `TRANZILA_APPLE_PAY`             | _optional_, `1` once Apple Pay is active for this domain                                   |
| `TRANZILA_GOOGLE_PAY`            | _optional_, `1` once Google Pay is active for this domain                                  |
| `PUBLIC_BASE_URL`                | the environment's own origin (staging domain on staging)                                   |
| `PAYMENT_ENV`                    | _optional_: `production` / `staging`; defaults to Railway's own `RAILWAY_ENVIRONMENT_NAME` |
| `TRANZILA_SWEEP_MIN_SPACING_MS`  | _optional_, 10000: at most one notify-triggered sweep this often                           |
| `TRANZILA_SWEEP_OVERLAP_MS`      | _optional_, 3600000: how far before the last sweep the next reads                          |
| `TRANZILA_SWEEP_FAIL_ALERT_MS`   | _optional_, 900000: alert once sweeps have failed this long                                |
| `TRANZILA_ALERT_RATE_LIMIT`      | _optional_, 5 alert batches an hour                                                        |
| `TRANZILA_STALE_REPEAT_MS`       | _optional_, 86400000: the unpaid-window alert repeats at most this often                   |
| `TRANZILA_ALERT_CHUNK`           | _optional_, 15 lines per alert message                                                     |
| `TRANZILA_HTTP_TIMEOUT_MS`       | _optional_, 10000: every call to Tranzila is aborted after this                            |
| `PAY_INIT_RATE_LIMIT_IP`         | _optional_, 60 Tranzila pay/inits per client per 10 minutes                                |
| `PAY_INIT_RATE_LIMIT_COLLECTION` | _optional_, 20 Tranzila pay/inits per collection per 10 minutes                            |
| `PAYMENT_PROXY_HOPS`             | _optional_, production 2, staging 1 (measured; see RAILWAY_SETUP.md)                       |
| `TRANZILA_LOG_CLIENT_IP`         | _optional_, `1` only for the go-live check below, then remove                              |
| `TRANZILA_SWEEP_TICK_MS`         | _optional_, 15000: how often the periodic sweep checks whether it is due                   |

`PAYMENT_PROVIDER=tranzila` with a missing Tranzila variable turns card payment
**off** (`card_enabled: false`). It never silently falls back to PeleCard. Any
numeric setting that is not a positive number falls back to its default.

## One-time setup in My Tranzila

1. **API keys.** Create an app key + secret for the terminal. These sign every
   call to Tranzila (HMAC-SHA256). The passwords in the welcome email (refunds,
   TranzilaPW, app) are not these.
2. **User-defined field `dugri_token`.** Add a text field whose API parameter
   name is `dugri_token` (or set `TRANZILA_TOKEN_FIELD` to the name you used).
   If Tranzila support has to add it, ask for exactly that. **Without it no
   charge can be matched to its order**: the charge goes through, the order is
   not marked paid, and production reports it to the owner as a charge that
   belongs to no order.
3. **Notify / return addresses** come with each payment, nothing to configure.

## How a payment is settled

**Only the terminal's own transaction rows settle anything.** Tranzila's notify
is unsigned and nothing documents it being retried, so it decides nothing.

1. The buyer presses pay → `POST /api/collections/:id/pay/init`. The server
   prices the order (coupon re-validated server-side), stores a pay session
   `{ token, charged_total, provider: 'tranzila' }` and returns the iframe URL
   `https://directng.tranzila.com/<terminal>/iframenew.php?sum=…&dugri_token=<token>`.
   The token is `d`, the environment (`p` production, `s` staging, `l` other),
   and 16 random hex characters.
2. The buyer pays inside the modal on `collect.html`. Card data never touches us.
3. Tranzila POSTs to the notify URL (`/api/payment/tranzila/notify?t=<token>`).
   For a real Tranzila session whose purchase is unpaid and that was opened
   within the 20-minute session TTL — closed windows included, because on this
   provider the buyer's close beacon fires while the order is still unpaid — the
   server only **asks for a sweep**
   (at most one per `TRANZILA_SWEEP_MIN_SPACING_MS`) and answers 200. No lookup,
   no store write, nothing per session.
4. **The sweep** (`server/tranzila-sweep.js`) reads the terminal's rows from the
   Reports API (`report.tranzila.com/v1/transaction`) with our secret key, from
   the persisted `last_swept_at` minus `TRANZILA_SWEEP_OVERLAP_MS` to today,
   following every page (a reply carrying an error code, a transactions list that
   is not a list, or a body that is not JSON at all — an HTML maintenance or proxy
   page — is a failed sweep, never "no rows"; it throws past 200,000 rows rather
   than return part of the report). Each row is matched to a session by the token
   it carries, and
   marks the purchase paid only when **all** hold:
   - `processor_response_code` is `000`,
   - it is the charge we asked for, checked as an **allowlist**: `txn_type` is
     `DEBIT` (missing or anything else is refused), `tranmode` is `A` and
     `payment_plan` is `1` or `3` whenever the report carries them. The buyer can
     edit the iframe URL, so an authorization hold (J5, `tranmode=V`), a card
     check (J2, `N`) or installments (`cred_type` 6/8) must never count as paid,
   - currency is shekels,
   - `amount` (agorot) equals the session's `charged_total` exactly,
   - the row carries the session's token,
   - that index has not already paid for another purchase,
   - it is still the same purchase as when that pay window opened — version,
     copies and unit price for an order, the fee for a shipping upgrade — stored
     on the session at pay/init. A charge from a cheaper window the buyer closed
     before changing the order does not pay for the changed order; the owner is
     told instead.

   An order's key deliberately excludes the **delivery fee and the total**. The
   amount is already checked exactly against that window's own `charged_total`, so
   the key only has to answer "is this still the same purchase?". The fee and the
   total move with live settings on any re-submit, and refusing a verified charge
   because the owner changed the fee meanwhile would mean the money taken and the
   order left unpaid.

   **A shipping upgrade is strict where an order is tolerant, and that is on
   purpose.** For an order the delivery fee is incidental to what is being bought,
   so a fee change must not refuse the charge. For an upgrade the fee IS the
   purchase, so its key and its identity are the same thing: `startShippingUpgrade`
   re-reads the live fee on a re-stage precisely so it can never bill yesterday's
   number, and a charge from the old quote is therefore refused and reported
   rather than settling the upgrade at a fee the current staging does not reflect
   — which would be harder to explain to the owner than a refusal she is alerted
   to. The gap only opens when the fee changes AND the buyer re-stages while a
   charge is in flight. Do not "fix" this inconsistency without replacing that
   reasoning.

   **Tranzila REFUSES on a changed purchase; PeleCard SETTLES and reports. That
   difference is principled, not an oversight.** Tranzila can refuse safely
   _because the sweep is behind it_: the row stays on the terminal, the next sweep
   reads it again, and the owner is alerted — a refusal is recoverable. PeleCard's
   callback has nothing behind it. There is no sweep to re-read the charge, so
   refusing there does not postpone the decision, it ends it: the buyer is charged
   and the order stays unpaid, with no record to recover from. That is the exact
   failure class this provider work spent twelve review rounds eliminating, and it
   would be reintroduced in the one place nothing can clean it up.

   So on the PeleCard callback the charge settles — it was correct for the window
   it was made in — and `settleVerifiedPayment` reports the mismatch to the owner
   instead (`purchaseChangedOnSettle`). The rule is: **refuse only where something
   will retry.** Today this is latent rather than live, because the sweep refuses
   on the key before `settleVerifiedPayment` is ever called, so no Tranzila charge
   reaches that reporting path. Do not make PeleCard refuse for symmetry without
   first giving it a sweep, and do not delete the reporting path as dead code
   because only one provider can reach it.

   A session closed by the buyer (resolved) still settles: sessions are found by
   token whatever their state and skipped only once their purchase is paid.

5. Tranzila returns the window to `pay-done.html` by POST; the server bounces it
   to a GET, and the checkout's own polling shows the order paid once the sweep
   has settled it.

The sweep runs once at boot (so a deploy gap is read back), every minute while
an unpaid Tranzila session was opened in the last half hour, every 10 minutes
otherwise, and when a notify asks. One sweep at a time. `last_swept_at` is
written when a sweep settled or queued something, or at most every 10 minutes,
so a flood of notifies writes nothing. Invented indexes and tokens are not rows:
they can neither settle nor alert anything.

### Staging and production share the terminal

Each environment's sweep reads the other's rows. A row whose token was minted in
the other environment is ignored: not settled, not reported. A row with no
session token at all (an old or manual charge in My Tranzila, or the token field
missing) is reported by **production only**.

## What the owner is told

From real rows only, by email with WhatsApp as the fallback:

- an approved row that carries one of our sessions' tokens but does not settle:
  a hold, a wrong amount, a foreign currency, or **a second charge on a purchase
  that is already paid**;
- a verified charge whose order changed after its pay window opened;
- on production, an approved row carrying this environment's token whose
  collection no longer exists (deleted, or its session evicted);
- on production, an approved row carrying no session token;

Neither of those two is limited to `DEBIT`. Only `DEBIT` settles, and the string a
normal iframe charge reports is unconfirmed until the staging test, so a row typed
anything else — or typed nothing — with no session to match it against is exactly
the one nobody can account for. Only a type this build knows to be money going
back stays silent, the same rule the matched case follows.

Refunds are never reported, though they may carry the order's token. On the real
terminal a refund has an EMPTY `txn_type` and `tranmode` `C<index of the charge>`
(production rows, 2026-11-03); the docs' names (`CREDIT`, `CANCEL`, `REFUTE`,
`REVERSAL`) count as refunds too. A bare `C` with no index is not that shape and
is reported like any other row. A money-back type this build does
not know by name is ignored on the same grounds, but **only once every purchase
the row could belong to is already paid** — an unknown `txn_type` on an UNPAID
purchase is reported like any other row that did not settle. Only `DEBIT`
settles (the string production charges report), so were Tranzila ever to report
a charge under another string, ignoring it would swallow every payment in silence.

- sweeps that have failed for `TRANZILA_SWEEP_FAIL_ALERT_MS` (Reports API down,
  timeouts, the page limit), repeated at most every 3 hours while it goes on, and
  a short note once a sweep works again.
- production only: pay windows whose purchase is still unpaid 30 minutes after
  they opened, when no charge has settled since. A silently empty report, the
  wrong terminal or a dropped `dugri_token` field leave no row to alert on, only
  windows that never settle; so does a buyer who walked away, and the message
  says it can be either. It is a streak, not one alert per window: a charge that
  settles proves the reports work and ends it. One alert when it starts, then at
  most once per `TRANZILA_STALE_REPEAT_MS`, and only if more windows aged out.

Alerts wait in a persisted queue and a transaction is marked reported only once
an alert has really gone out, so a restart or a full hourly cap loses nothing
and nothing is reported twice. Everything queued goes in one batch, split into
messages of `TRANZILA_ALERT_CHUNK` lines; nothing is trimmed. Each message counts
as delivered on its own (a failed one is sent again alone, one that arrived is
never repeated), and a batch takes an hourly slot only once something reached
the owner. Messages carry
order numbers, transaction indexes and amounts: no tokens, card data or keys.
With no alert channel configured at all, the alert is written to the log.

## The revenue page

`site/admin-revenue.html` (owner key only, linked from the dashboard) reads the
same Reports API per month through `server/revenue.js`: approved charges minus
refunds by transaction date, matched to site orders by the index the settle path
stored on them. Charges that match no order (B2B, typed into the terminal) get a
copies field the owner fills once. Months before the switch come from PeleCard
orders in our own store; PeleCard charges made outside the site are not included.

Row shapes read from production on 2026-11-03: a charge is `txn_type` `DEBIT`,
`tranmode` `A`; a refund has an EMPTY `txn_type` and `tranmode` `C<index of the
charge>` (e.g. `C123456`) with a positive `amount`; `amount` is agorot and
`transaction_date` is the Israel date.

| Variable                | Value                                                            |
| ----------------------- | ---------------------------------------------------------------- |
| `REVENUE_TRANZILA_FROM` | _optional_, `2026-09`: the first month the terminal is read for  |
| `REVENUE_REPORT_TTL_MS` | _optional_, 120000: how long the current month's rows are reused |

## Apple Pay and Google Pay

They appear as buttons on Tranzila's own page, inside the same pay modal, and
settle through the same sweep as a card. What makes them appear:

1. **The site** (done in code): the pay iframe carries `allow="payment"` and
   `allowpaymentrequest`, and every environment serves Tranzila's Apple domain
   file at `/.well-known/apple-developer-merchantid-domain-association`
   (`server/apple-pay/`, from
   `api.tranzila.com/assets/apple_pay/merchant_authentication_file.zip`).
2. **Tranzila** (owner, by phone 073-2224444): activate Apple Pay and Google Pay
   on the terminal and register each domain buyers pay on
   (`dugri-israel.co.il`, and the staging domain to test there). Apple Pay does
   not work until Tranzila confirms the registration.
3. **The environment**: set `TRANZILA_APPLE_PAY=1` / `TRANZILA_GOOGLE_PAY=1`
   once step 2 is confirmed for that environment's domain.

Apple Pay shows only on Apple devices with a supported browser; everyone else
sees the card form as before.

## Accounting documents (חשבונית / קבלה)

Issued by Tranzila's documents module, not by this code, so the document type
follows the business details in the Tranzila account. Ask Tranzila to issue a
document automatically for every iframe transaction and email it to the buyer.
The payment page is pre-filled with the order's email and phone (`email`,
`phone`) so the document reaches the buyer. Our own "payment received" email is
a confirmation, not an accounting document.

## Limits on opening payments

Every Tranzila pay/init and shipping/init mints a pay session, so both are
limited per client (`PAY_INIT_RATE_LIMIT_IP`) and per collection
(`PAY_INIT_RATE_LIMIT_COLLECTION`, counted after the owner check). PeleCard is
not limited. The client is the address our own proxy saw: the `X-Forwarded-For`
entry `PAYMENT_PROXY_HOPS` from the right, counted on the raw list, or
Cloudflare's `CF-Connecting-IP` when that entry is a Cloudflare edge address;
never the leftmost entry, which the client writes. An IPv6 client counts as its
whole /64.

## Sources

Read on 14 Sep 2026. The docs site renders client-side; a plain HTTP fetch can
show "No content yet", open it in a browser.

- `txn_type` values (DEBIT, CREDIT, FORCE, VERIFY, REFUTE, J2, CANCEL),
  `tranmode`, `payment_plan` (1 regular, 3 debit card, 6 special credit,
  8 installments), `processor_response_code` "000", `amount` "in smallest
  currency unit (agorot for ILS)", and the date-range query with paging:
  Tranzila Transaction Reports API,
  https://docs.tranzila.com/docs/reports/tranzila-transaction-reports-api
- iframe parameters (`tranmode` A/V/K/N/J, `cred_type` 1/6/8, `notify_url_address`,
  `apple_pay`, `google_pay`) and the notify fields:
  https://docs.tranzila.com/docs/payments-and-billing/iframe-integration-directng
- HMAC headers: https://docs.tranzila.com/docs/payments-and-billing/authentication
- Handshake (locks the **sum** only, not the mode):
  https://docs.tranzila.com/docs/payments-and-billing/handshake-v2
- Apple Pay in the iframe:
  https://docs.tranzila.com/docs/payments-and-billing/apple-pay-iframe

Confirmed from production rows (2026-11-03): `amount` is agorot, a normal iframe
charge reports `txn_type` `DEBIT` with `tranmode` `A`, and a refund has an empty
`txn_type` with `tranmode` `C<index>`. Still unconfirmed: that the report always
carries `tranmode` (a DEBIT reported without one still settles), **what a day with
no transactions answers** (an empty list, a missing key, or an error code — a
reply with no error code and no transactions is read as an empty day), and **what
a cancellation (as opposed to a refund) reports** (a money-back type this build
does not know by name is ignored rather than reported as a second charge — but
only on a purchase that is already paid, so an unknown type on an unpaid one is
still reported). Any of these being different fails closed (charged, not marked
paid, reported) rather than open.

## Before going live, on each environment

1. **Proxy hops.** Set `TRANZILA_LOG_CLIENT_IP=1`, open one payment, and read the
   `[tranzila] client key …` line in the Railway log: the key must be your own
   address, not a Railway or Cloudflare one. Then remove the variable. If it is
   wrong, set `PAYMENT_PROXY_HOPS` to the number of proxy entries after yours.
2. **Staging test.** Staging variables: `PAYMENT_PROVIDER=tranzila`, the three
   `TRANZILA_*` values, `PUBLIC_BASE_URL` = the staging domain. The terminal is
   live, so a staging payment is a **real charge**: create a 99% coupon on
   staging (79 ₪ → 1 ₪) and pay with your own card. Check the order shows paid in
   the staging admin within a minute, with `paid_method` `tranzila`. Also try a
   declined card (stays unpaid), a delivery upgrade, and Apple Pay if active.
   Refund the test charges in My Tranzila.

## Switching production

Set the same variables on production with `PAYMENT_PROVIDER=tranzila`
(owner only), after the proxy-hop check. To go back, unset `PAYMENT_PROVIDER`;
PeleCard is untouched, and Tranzila charges already made are still settled by
the sweep while the Tranzila variables stay set.
