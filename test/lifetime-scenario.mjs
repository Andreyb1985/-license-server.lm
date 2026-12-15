// Real HTTP route handlers with an isolated in-memory SQL boundary.
// No environment files, external database or Stripe connections are used.
import assert from 'node:assert/strict';
import pg from 'pg';
import { POST as startTrial } from '../app/api/license/start-trial/route.js';
import { POST as updateLicense } from '../app/api/admin/licenses/update/route.js';
import { POST as checkLicense } from '../app/api/license/check/route.js';

process.env.DATABASE_URL = 'postgres://localhost/isolated-test';
process.env.LICENSE_SECRET = 'isolated-test-secret';
process.env.ADMIN_SECRET = 'isolated-admin-secret';
let row;
async function query(sql, p = []) {
  const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
  if (q.startsWith('create ') || q.startsWith('insert into license_operations') ||
      q.startsWith('insert into license_checks') || ['begin', 'commit', 'rollback'].includes(q)) return { rows: [] };
  if (q.startsWith('insert into licenses')) {
    assert.equal(row, undefined);
    row = { id: 'test-license', license_key: p[1], type: p[3], status: p[4], plan: p[5],
      seats: p[10], activated_machine_id: p[11], trial_started_at: p[14], trial_ends_at: p[15] };
    return { rows: [{ ...row }] };
  }
  if (q.startsWith('select * from licenses where activated_machine_id') ||
      (q.startsWith('select l.*') && q.includes('license_key_hash = $1'))) return { rows: row ? [{ ...row }] : [] };
  if (q.startsWith('update licenses set type =')) {
    assert.equal(p[12], row.id);
    row = { ...row, type: p[0], status: p[1], plan: p[2], seats: p[7],
      activated_machine_id: p[8], trial_ends_at: p[9], current_period_end: p[10] };
    return { rows: [{ ...row }] };
  }
  if (q.startsWith('update licenses set last_check_at')) return { rows: [] };
  throw new Error(`Unexpected SQL in isolated scenario: ${q}`);
}
pg.Pool.prototype.query = query;
pg.Pool.prototype.connect = async () => ({ query, release() {} });
function request(body, admin = false) {
  return new Request('http://localhost/test', { method: 'POST',
    headers: { 'content-type': 'application/json', ...(admin ? { authorization: 'Bearer isolated-admin-secret' } : {}) },
    body: JSON.stringify(body) });
}
async function call(handler, body, admin = false) {
  const result = await handler(request(body, admin));
  const payload = await result.json();
  assert.equal(result.status, 200, JSON.stringify(payload));
  return payload;
}
const trial = await call(startTrial, { machine_id: 'test-machine' });
assert.equal(trial.status, 'trialing');
assert.equal(trial.days_remaining, 60);
const converted = await call(updateLicense, { ...row, type: 'lifetime' }, true);
assert.equal(row.status, 'active'); // persisted by admin route
const checked = await call(checkLicense, { license_key: trial.license_key, machine_id: 'test-machine' });
assert.equal(checked.license_key, trial.license_key);
assert.equal(checked.status, 'active');
assert.equal(checked.days_remaining, null);
assert.equal(checked.access_ends_at, null);
// Historical expiry must not change the server's effective status either.
row.trial_ends_at = '2020-01-01T00:00:00Z';
const afterExpiry = await call(checkLicense, { license_key: trial.license_key, machine_id: 'test-machine' });
assert.equal(afterExpiry.status, 'active');
const mismatch = await call(checkLicense, { license_key: trial.license_key, machine_id: 'other-machine' });
assert.equal(mismatch.status, 'invalid');
console.log(JSON.stringify({ trial, converted, checked, afterExpiry }));
