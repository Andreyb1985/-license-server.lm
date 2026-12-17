import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { GET } from '../app/api/cron/reconcile-invoices/route.js';
import { getStripe } from '../lib/stripe.js';

process.env.STRIPE_SECRET_KEY = 'test-only';
process.env.DATABASE_URL = 'postgres://localhost/isolated-test';
process.env.LICENSE_SECRET = 'test-only';
process.env.CRON_SECRET = 'isolated-cron';

function run(secret) {
  return GET(new Request('https://localhost/api/cron/reconcile-invoices', {
    headers: { authorization: 'Bearer ' + secret },
  }));
}

test('reconciliation rejects unauthorized requests before any lookup', async t => {
  const db = t.mock.method(pg.Pool.prototype, 'query', () => assert.fail('Unexpected DB lookup'));
  assert.equal((await run('wrong')).status, 401);
  assert.equal(db.mock.callCount(), 0);
});

test('reconciliation checks Stripe before changing access and isolates individual failures', async t => {
  const stripe = getStripe();
  t.mock.method(stripe.getApiField('httpClient'), 'makeRequest', () => assert.fail('Unexpected network request'));
  const fixtures = new Map([
    ['paid', 'unpaid'], ['overdue', 'active'], ['unavailable', 'active'], ['mismatch', 'unpaid'],
  ].map(([id, status]) => [id, {
    id, status, type: 'subscription', stripe_customer_id: 'cus_' + id,
    stripe_subscription_id: 'sub_' + id, license_key: id, customer_id: 'customer_' + id,
  }]));
  t.mock.method(stripe.subscriptions, 'retrieve', async id => {
    const key = id.slice(4);
    if (key === 'unavailable') throw new Error('Stripe unavailable');
    return {
      id, status: 'active', collection_method: 'send_invoice',
      customer: key === 'mismatch' ? 'cus_other' : 'cus_' + key,
      items: { data: [{ current_period_start: 1797529853, current_period_end: 1800208253 }] },
      latest_invoice: {
        id: 'in_' + key, subscription: id, status: key === 'overdue' ? 'open' : 'paid', due_date: 1,
      },
    };
  });
  t.mock.method(stripe.invoices, 'list', async () => ({ data: [] }));
  const errors = t.mock.method(console, 'error', () => {});
  const writes = [];
  async function query(sql, params) {
    const q = sql.trim().replace(/\s+/g,' ');
    if (q.includes('join subscriptions s using')) return { rows: structuredClone([...fixtures.values()]) };
    if (q.includes('where l.license_key_hash')) return { rows: [fixtures.get(params[1])] };
    if (['begin','commit','rollback'].includes(q)) return { rows: [] };
    if (q.startsWith('insert into subscriptions')) {
      writes.push(params[1]);
      return { rows: [{ id: params[1] }] };
    }
    if (q.startsWith('update licenses set status = $1')) {
      fixtures.get(params[2]).status = params[0];
      return { rows: [{ id: params[2] }] };
    }
    assert.fail('Unexpected SQL: ' + q);
  }
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query, release() {} }));
  const res = await run(process.env.CRON_SECRET);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, checked: 4, activated: 1, marked_past_due: 1, failed: 2 });
  assert.equal(errors.mock.callCount(), 2);
  assert.deepEqual(writes.sort(), ['sub_overdue', 'sub_paid']);
  assert.equal(fixtures.get('paid').status, 'active');
  assert.equal(fixtures.get('overdue').status, 'past_due');
  assert.equal(fixtures.get('unavailable').status, 'active');
  assert.equal(fixtures.get('mismatch').status, 'unpaid');
});
