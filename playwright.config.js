import { defineConfig, devices } from '@playwright/test';
import { FIXTURE_ROOT } from './tests/e2e/tpl-fixture.js';
import { E2E_PORT, E2E_BASE_URL } from './tests/e2e/server-target.js';

// E2E specs live in tests/e2e/*.spec.js and run against the Node server (Express
// serving site/ + the word-collection /api). The port is derived per checkout —
// see tests/e2e/server-target.js for why it is not a fixed 4321 — and
// global-setup.js refuses to run against a server that isn't this checkout's.
const PORT = E2E_PORT;
const baseURL = E2E_BASE_URL;

// The specs the Mobile Safari project runs (see the project below for why the
// list is short). Each one measures GEOMETRY on a page buyers see on an iPhone:
//   pawn-card-alignment — the pawn card's photos land on their printed cut-lines;
//   rd-title-step, rd-commerce, home-round-1019, home-recs-marks, site-footer —
//     the redesign's pages. The owner's iPhone bugs of 2026-10-20 (the title step's photos, the
//     arrows, the focus ring) were WebKit layout divergences that every Chromium
//     check passed.
//   rd-options-nav, collect-toast-layer — the wizard's top bar folding into the
//     menu in the mode, and collect's word toast staying under its sheets (#730).
//   home-view-size — the tapped design's view sized by the window on a computer;
//     the owner reads it in Safari on a 1x display.
// tests/unit/e2e-harness.test.js fails if a name here stops matching a file, so a
// rename cannot quietly take a spec off WebKit.
export const WEBKIT_SPECS = [
  'pawn-card-alignment',
  'rd-title-step',
  'rd-commerce',
  'home-round-1019',
  'home-recs-marks',
  'site-footer',
  'rd-options-nav',
  'collect-toast-layer',
  'home-view-size',
  'gift-voucher-toggle',
  'gift-voucher-dialog',
  'gift-voucher-total',
];

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  // Retry a failed test twice ON CI ONLY. The whole suite hits ONE Node server on
  // one port, so at full worker parallelism a busy runner occasionally starves a
  // request and a test hits the 30s timeout — a DIFFERENT test each run, the
  // signature of load contention rather than a real defect (these all pass in
  // isolation). Retries run after the initial batch drains, when contention has
  // eased, so a load-flake goes green while a genuine failure still fails all
  // three attempts (nothing is masked). Locally retries stay 0 for fast feedback.
  // `trace: 'on-first-retry'` (below) captures a trace when a retry happens.
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  // Builds .e2e-tpl-root (a throwaway copy of the template config + a couple of
  // template dirs) so the admin-templates rename/replace tests never touch the
  // checked-in generator/themes.json or resources/ (see tests/e2e/global-setup.js).
  globalSetup: './tests/e2e/global-setup.js',

  use: {
    baseURL,
    trace: 'on-first-retry',
  },

  // Run spec files on two device profiles: a desktop and a phone. These are the
  // only profiles with device-gated specs (mobile-only checks run on iPhone 14;
  // several layout/measurement specs are Desktop-Chrome-only), so together they
  // exercise every merge-gating test. Pixel 7 was dropped — it was a redundant
  // chromium-mobile profile with no unique specs, so it only added CI minutes.
  projects: [
    { name: 'Desktop Chrome', use: { ...devices['Desktop Chrome'] } },
    { name: 'iPhone 14', use: { ...devices['iPhone 14'], browserName: 'chromium' } },
    // A REAL SAFARI ENGINE, on a short list of specs.
    //
    // Both profiles above are Chromium — "iPhone 14" is Chromium at a phone's
    // size, not Safari — so for the whole life of this suite nothing here has
    // ever run on WebKit, and the engine most of our buyers actually use was the
    // one nothing was measured in. That is not academic: the pawn card's photos
    // were drawn as an ellipse 22px off their printed cut-lines on every iPhone,
    // green on every check, until the owner sent a photograph of it.
    //
    // testMatch keeps the cost proportionate. WebKit is another browser download
    // and another full pass of the suite, and the divergences it catches are
    // LAYOUT ones — how a box is sized, where a picture lands inside it. Those
    // live in a handful of specs, so those are what it runs; everything else is
    // engine-agnostic application logic that Chromium already covers. Add a file
    // here when it measures geometry, not merely because it is new.
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 14'], browserName: 'webkit' },
      testMatch: new RegExp(`(?:^|/)(?:${WEBKIT_SPECS.join('|')})\\.spec\\.js$`),
    },
  ],

  // Start the Node server (static site + /api). Data goes to a throwaway dir, and
  // the admin template routes are pointed at the throwaway .e2e-tpl-root so the
  // rename/replace tests never mutate the checked-in template config.
  webServer: {
    command: `node server/index.js`,
    env: {
      PORT: String(PORT),
      DATA_DIR: '.e2e-data',
      ADMIN_KEY: 'dugri-admin',
      // The SECOND admin key: a worker who runs the orders and the typography
      // editor but never the money. Inert for every other spec — the scope only
      // applies to requests carrying this key.
      STAFF_KEY: 'dugri-staff',
      // The THIRD key: BUYME's reviewer, who sees only the vouchers of orders the
      // owner marked for review (server/review-access.js). Inert elsewhere.
      GIFT_REVIEW_KEY: 'dugri-review',
      // A known unsubscribe signing key, so a test can mint the same signed link
      // the server would put in a buyer's mail without a route existing to hand
      // one out. Production generates and persists its own (server/unsubscribe.js).
      UNSUBSCRIBE_SECRET: 'e2e-unsubscribe-secret',
      // The SMS gateway's own secret, so the outbox routes are live in E2E. The
      // feature switch itself is a setting, flipped by the spec that needs it.
      SMS_GATEWAY_KEY: 'e2e-sms-gateway-key',
      // The measurement beacon is rate-limited PER CLIENT (60/min in production,
      // which is generous for one browser). In E2E every worker, every project
      // and every page is the same client — 127.0.0.1 — so a full parallel run
      // blows through it in seconds, the beacon comes back 429, and the visit is
      // never recorded. That surfaces as an ad-report row that is simply missing:
      // a red that looks like flake, is a DIFFERENT test each run, and passes in
      // isolation. Raised here rather than weakened in the server, because the
      // limit is protecting a public endpoint and only the test client is
      // unrealistic.
      TRACK_RATE_LIMIT: '100000',
      // Same reason for the friend coupon's issue endpoint (5 per client per hour
      // in production): every E2E test is the one client 127.0.0.1.
      FRIEND_COUPON_RATE_LIMIT: '100000',
      // …and the box QR's claim endpoint (5 per client per hour in production).
      BOX_QR_RATE_LIMIT: '100000',
      // And for creating a collection (20 per client per hour in production):
      // nearly every spec makes its own party, all from 127.0.0.1.
      COLLECTION_CREATE_RATE_LIMIT: '100000',
      TEMPLATE_ROOT: FIXTURE_ROOT,
    },
    port: PORT,
    reuseExistingServer: !process.env.CI,
  },
});
