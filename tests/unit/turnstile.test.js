// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

// server/turnstile.js: the captcha on every voucher check. Cloudflare's siteverify
// is stubbed; the keys are Cloudflare's documented test keys.
const require = createRequire(import.meta.url);
const turnstile = require('../../server/turnstile.js');

const ENV = {
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
};

function verifier({ answer = { success: true }, env = ENV, ...rest } = {}) {
  const calls = [];
  const logs = [];
  const fetchImpl = vi.fn(async (url, opts) => {
    calls.push({ url, form: new URLSearchParams(opts.body), opts });
    if (typeof answer === 'function') return answer(opts);
    return { ok: true, status: 200, json: async () => answer };
  });
  const v = turnstile.makeVerifier({ env, fetchImpl, log: (m) => logs.push(m), ...rest });
  return { v, calls, logs };
}

describe('configuration', () => {
  it('needs both keys, and hands out the site key only then', () => {
    expect(turnstile.isConfigured(ENV)).toBe(true);
    expect(turnstile.siteKey(ENV)).toBe(ENV.TURNSTILE_SITE_KEY);
    for (const k of Object.keys(ENV)) {
      const env = { ...ENV, [k]: '' };
      expect(turnstile.isConfigured(env)).toBe(false);
      expect(turnstile.siteKey(env)).toBe(null);
    }
  });

  it('without the keys nothing is verified, and Cloudflare is not called', async () => {
    const { v, calls } = verifier({ env: {} });
    expect(await v.verify('tok')).toEqual({ ok: false, reason: 'not_configured' });
    expect(calls).toHaveLength(0);
  });
});

describe('verify', () => {
  it('sends the secret and the token to siteverify and accepts success', async () => {
    const { v, calls } = verifier();
    expect(await v.verify('tok-1', { remoteip: '1.2.3.4' })).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(calls[0].opts.method).toBe('POST');
    expect(calls[0].form.get('secret')).toBe(ENV.TURNSTILE_SECRET_KEY);
    expect(calls[0].form.get('response')).toBe('tok-1');
    expect(calls[0].form.get('remoteip')).toBe('1.2.3.4');
  });

  it('a missing or oversized token is refused without calling Cloudflare', async () => {
    const { v, calls } = verifier();
    for (const t of [undefined, null, '', '   ', 42, 'x'.repeat(2049)]) {
      expect(await v.verify(t)).toEqual({ ok: false, reason: 'missing' });
    }
    expect(calls).toHaveLength(0);
  });

  it('a token Cloudflare fails is refused, and logged with its error codes', async () => {
    const { v, logs } = verifier({
      answer: { success: false, 'error-codes': ['invalid-input-response'] },
    });
    expect(await v.verify('bad')).toMatchObject({ ok: false, reason: 'refused' });
    expect(logs.join()).toContain('invalid-input-response');
  });

  it('a network failure is "not verified", never a pass, and is logged', async () => {
    const { v, logs } = verifier({
      answer: () => {
        throw new Error('ECONNRESET');
      },
    });
    expect(await v.verify('tok')).toEqual({ ok: false, reason: 'unavailable' });
    expect(logs.join()).toContain('ECONNRESET');
  });

  it('an unreadable answer is not a pass', async () => {
    const { v } = verifier({
      answer: () => ({ ok: false, status: 500, json: async () => JSON.parse('<html>') }),
    });
    expect(await v.verify('tok')).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('gives up after the timeout', async () => {
    const { v, logs } = verifier({
      timeoutMs: 20,
      answer: (opts) =>
        new Promise((_, reject) =>
          opts.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          )
        ),
    });
    expect(await v.verify('tok')).toEqual({ ok: false, reason: 'unavailable' });
    expect(logs.join()).toContain('timed out');
  });

  it('a token is good once, even where Cloudflare would pass it again (the test secret)', async () => {
    const { v, calls } = verifier();
    expect((await v.verify('same')).ok).toBe(true);
    expect(await v.verify('same')).toEqual({ ok: false, reason: 'reused' });
    expect(calls).toHaveLength(1);
  });

  it('two requests with one token at once: only one passes', async () => {
    const { v } = verifier();
    const out = await Promise.all([v.verify('twin'), v.verify('twin')]);
    expect(out.filter((r) => r.ok)).toHaveLength(1);
  });

  it('a refused token stays spent', async () => {
    const { v, calls } = verifier({ answer: { success: false } });
    await v.verify('once');
    expect((await v.verify('once')).reason).toBe('reused');
    expect(calls).toHaveLength(1);
  });

  it('forgets a token after ten minutes', async () => {
    let t = 0;
    const { v } = verifier({ now: () => t });
    await v.verify('old');
    t = 11 * 60 * 1000;
    expect((await v.verify('old')).ok).toBe(true);
  });

  it('with TURNSTILE_HOSTNAMES set, the token must come from one of them', async () => {
    const env = { ...ENV, TURNSTILE_HOSTNAMES: 'dugri-israel.co.il, staging.example' };
    const good = verifier({ env, answer: { success: true, hostname: 'Staging.Example' } });
    expect((await good.v.verify('a')).ok).toBe(true);
    const bad = verifier({ env, answer: { success: true, hostname: 'evil.example' } });
    expect(await bad.v.verify('b')).toEqual({ ok: false, reason: 'hostname' });
  });
});
