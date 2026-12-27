// Cloudflare Turnstile, the captcha on every voucher check (Agent A, Commerce).
// BUYME requires one before their review, and the owner chose Turnstile
// (2026-12-27): the site already sits behind Cloudflare. It is used by the buyer's
// voucher routes only (server/routes/gift-vouchers.js); nothing else asks for it.
//
// Two variables, both required, like MULTIPASS_*: TURNSTILE_SITE_KEY (public, sent
// to the page) and TURNSTILE_SECRET_KEY (server only). With either missing the
// voucher box is not shown and its routes refuse. There is no "skip the captcha".
//
// A token is good for ONE check. Cloudflare refuses a token it has seen
// (timeout-or-duplicate), and we also remember every token we accepted for ten
// minutes and refuse it a second time, so a replay is refused even where
// Cloudflare would not catch it (the documented test secret passes everything).
// The same rule means the documented test site key, which always hands out the
// same dummy token, passes the first check only: staging needs a real widget.
//
// Optional TURNSTILE_HOSTNAMES (comma-separated): when set, the hostname
// Cloudflare reports the token was solved on must be one of them.

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5000;
const TOKEN_MAX = 2048; // Cloudflare: tokens are at most 2048 characters
const SEEN_MS = 10 * 60 * 1000; // a token lives 300 s; keep it well past that

function isConfigured(env = process.env) {
  return !!(
    String(env.TURNSTILE_SITE_KEY || '').trim() && String(env.TURNSTILE_SECRET_KEY || '').trim()
  );
}

function siteKey(env = process.env) {
  return isConfigured(env) ? String(env.TURNSTILE_SITE_KEY).trim() : null;
}

function makeVerifier({
  env = process.env,
  fetchImpl = (...a) => globalThis.fetch(...a),
  timeoutMs = TIMEOUT_MS,
  now = () => Date.now(),
  log = (m) => console.warn(m),
} = {}) {
  const seen = new Map(); // token → when it was accepted

  function prune() {
    const t = now();
    for (const [k, at] of seen) if (t - at > SEEN_MS) seen.delete(k);
  }

  // → { ok: true } or { ok: false, reason }. Never throws: a network failure or
  // an unreadable answer is "not verified", and is logged.
  async function verify(token, { remoteip } = {}) {
    if (!isConfigured(env)) return { ok: false, reason: 'not_configured' };
    const t = typeof token === 'string' ? token.trim() : '';
    if (!t || t.length > TOKEN_MAX) return { ok: false, reason: 'missing' };
    prune();
    if (seen.has(t)) return { ok: false, reason: 'reused' };
    // Claimed before the await, so two requests carrying the same token at once
    // cannot both pass.
    seen.set(t, now());
    const form = new URLSearchParams();
    form.set('secret', String(env.TURNSTILE_SECRET_KEY).trim());
    form.set('response', t);
    if (remoteip) form.set('remoteip', String(remoteip));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let data;
    try {
      const res = await fetchImpl(VERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: ctrl.signal,
      });
      data = await res.json();
    } catch (e) {
      log(
        '[turnstile] siteverify ' +
          (e && e.name === 'AbortError' ? 'timed out' : 'failed: ' + ((e && e.message) || e))
      );
      return { ok: false, reason: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
    if (!data || data.success !== true) {
      const codes = (data && Array.isArray(data['error-codes']) && data['error-codes']) || [];
      log('[turnstile] refused: ' + (codes.join(',') || 'no success'));
      return { ok: false, reason: 'refused', codes };
    }
    const hosts = String(env.TURNSTILE_HOSTNAMES || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    if (hosts.length && !hosts.includes(String(data.hostname || '').toLowerCase())) {
      log('[turnstile] refused: hostname ' + String(data.hostname || '').slice(0, 80));
      return { ok: false, reason: 'hostname' };
    }
    return { ok: true };
  }

  return { verify };
}

module.exports = { VERIFY_URL, isConfigured, siteKey, makeVerifier };
