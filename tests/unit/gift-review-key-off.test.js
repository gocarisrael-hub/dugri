// @vitest-environment node
//
// GIFT_REVIEW_KEY unset (the default): the reviewer role does not exist, and a
// key equal to the owner's or the staff key is not a reviewer key either.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(__dirname, '..', '..', 'server');

let server;
let base;
function boot(env) {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dugri-review-off-'));
  delete process.env.GIFT_REVIEW_KEY;
  Object.assign(process.env, env);
  for (const f of ['db.js', 'settings.js', 'index.js']) {
    delete require.cache[require.resolve(path.join(serverDir, f))];
  }
  const app = require(path.join(serverDir, 'index.js'));
  return new Promise((resolve) => {
    server = app.listen(0, () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}
const whoami = async (key) => {
  const r = await fetch(base + '/api/admin/whoami?key=' + key);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

afterAll(() => {
  for (const k of ['ADMIN_KEY', 'STAFF_KEY', 'GIFT_REVIEW_KEY']) delete process.env[k];
});

describe('without GIFT_REVIEW_KEY', () => {
  beforeAll(() => boot({ ADMIN_KEY: 'owner-off', STAFF_KEY: 'staff-off' }));
  afterAll(() => new Promise((r) => server.close(r)));

  it('there is no reviewer: an empty key is a wrong key', async () => {
    expect((await whoami('')).status).toBe(403);
    expect((await whoami('undefined')).status).toBe(403);
    expect((await whoami('owner-off')).body.role).toBe('owner');
  });
});

describe('a GIFT_REVIEW_KEY copied from another key', () => {
  beforeAll(() =>
    boot({ ADMIN_KEY: 'same-as-owner', STAFF_KEY: 'staff-2', GIFT_REVIEW_KEY: 'same-as-owner' })
  );
  afterAll(() => new Promise((r) => server.close(r)));

  it('is ignored, and the owner stays the owner', async () => {
    expect((await whoami('same-as-owner')).body.role).toBe('owner');
  });
});

describe('a GIFT_REVIEW_KEY equal to the staff key', () => {
  beforeAll(() =>
    boot({ ADMIN_KEY: 'owner-3', STAFF_KEY: 'shared-staff', GIFT_REVIEW_KEY: 'shared-staff' })
  );
  afterAll(() => new Promise((r) => server.close(r)));

  it('is ignored, and the staff key stays staff', async () => {
    expect((await whoami('shared-staff')).body.role).toBe('staff');
  });
});
