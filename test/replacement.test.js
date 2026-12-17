import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { POST } from '../app/api/license/check/route.js';
import { getStripe } from '../lib/stripe.js';

process.env.STRIPE_SECRET_KEY = 'test-only';
process.env.DATABASE_URL = 'postgres://localhost/isolated-test';
process.env.LICENSE_SECRET = 'test-only';

function fixture(t, status, invoiceStatus = 'paid') {
  const trial = {
    id: 'trial', type: 'trial', status: 'expired', license_key: 'trial-test',
    activated_machine_id: 'test-machine', trial_ends_at: '2020-01-01T00:00:00Z',
  };
  const end = Math.floor(Date.now() / 1000) + 30 * 86400;
  const endIso = new Date(end * 1000).toISOString();
  const license = {
    id: 'existing', type: 'subscription', status, license_key: 'subscription-test',
    activated_machine_id: trial.activated_machine_id, customer_id: 'customer',
    stripe_customer_id: 'cus_test', stripe_subscription_id: 'sub_test',
    current_period_end: status === 'active' ? endIso : null,
  };
  const stripe = getStripe();
  t.mock.method(stripe.getApiField('httpClient'), 'makeRequest', () => assert.fail('Unexpected network request'));
  t.mock.method(stripe.invoices, 'list', async () => ({ data: [] }));
  const retrieve = t.mock.method(stripe.subscriptions, 'retrieve', async (id) => {
    assert.equal(id, license.stripe_subscription_id);
    return {
      id, customer: license.stripe_customer_id, status: 'active', collection_method: 'send_invoice',
      items: { data: [{ price: { id: 'price_test' }, current_period_end: end }] },
      latest_invoice: {
        id: 'in_test', status: invoiceStatus, customer: license.stripe_customer_id,
        amount_paid: invoiceStatus === 'paid' ? 4000 : 0,
        parent: { type: 'subscription_details', subscription_details: { subscription: id } },
      },
    };
  });

  const saved = {};
  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('where l.license_key_hash = $1')) {
      const row = [trial, license].find(row => row.license_key === params[1]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (q.includes('where l.activated_machine_id = $1')) {
      assert.equal(params[0], trial.activated_machine_id);
      if (license.status === 'unpaid' && !q.includes("'unpaid'")) return { rows: [] };
      return { rows: [{ ...license }] };
    }
    if (q.startsWith('insert into subscriptions')) {
      assert.equal(params[1], license.stripe_subscription_id);
      [saved.invoiceId, saved.status] = params.slice(11, 13);
      return { rows: [saved], rowCount: 1 };
    }
    if (q.startsWith('update licenses set status = $1')) {
      assert.equal(params[2], license.id);
      assert.equal(params[3], license.stripe_subscription_id);
      assert.equal(params[4], license.stripe_customer_id);
      [license.status, license.current_period_end] = params;
      return { rows: [{ id: license.id }], rowCount: 1 };
    }
    if (q.startsWith('create ') || q.startsWith('insert into license_') ||
        q.startsWith("update licenses set status = 'expired'") || q.startsWith('update licenses set last_check_at') ||
        ['begin', 'commit', 'rollback'].includes(q)) return { rows: [] };
    assert.fail('Unexpected SQL: ' + q);
  }
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query, release() {} }));

  async function check(machineId = trial.activated_machine_id) {
    const response = await POST(new Request('https://localhost/api/license/check', {
      method: 'POST', body: JSON.stringify({ license_key: trial.license_key, machine_id: machineId }),
    }));
    const data = await response.json();
    assert.equal(response.status, 200, data.message);
    return data;
  }
  return { check, license, endIso, retrieve, saved };
}

for (const status of ['active', 'unpaid']) {
  test(`expired trial resolves the same machine's paid subscription (stored as ${status})`, async t => {
    const { check, license, endIso, retrieve, saved } = fixture(t, status);
    const data = await check();
    assert.equal(data.license_key, license.license_key);
    assert.equal(data.active, true);
    assert.equal(data.status, 'active');
    assert.equal(data.access_ends_at, endIso);
    if (status === 'unpaid') {
      assert.equal(retrieve.mock.callCount(), 1);
      assert.equal(license.status, 'active');
      assert.deepEqual(saved, { invoiceId: 'in_test', status: 'paid' });
    }
  });
}

test('a different machine cannot retrieve the replacement key', async t => {
  const { check, license, retrieve } = fixture(t, 'active');
  const data = await check('other-machine');
  assert.equal(data.status, 'invalid');
  assert.equal(data.active, false);
  assert.notEqual(data.license_key, license.license_key);
  assert.equal(retrieve.mock.callCount(), 0);
});

test('an open first invoice cannot unlock an expired trial', async t => {
  const { check, license, retrieve } = fixture(t, 'unpaid', 'open');
  const data = await check();
  assert.equal(retrieve.mock.callCount(), 1);
  assert.equal(data.active, false);
  assert.notEqual(data.license_key, license.license_key);
  assert.equal(license.status, 'unpaid');
});
