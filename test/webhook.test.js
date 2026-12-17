import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { POST } from '../app/api/stripe/webhook/route.js';
import { getStripe } from '../lib/stripe.js';

process.env.STRIPE_SECRET_KEY = 'test-only';
process.env.STRIPE_WEBHOOK_SECRET = 'test-signature';
process.env.DATABASE_URL = 'postgres://localhost/isolated-test';
process.env.LICENSE_SECRET = 'test-only';

const period = { current_period_start: 1_800_000_000, current_period_end: 1_802_678_400 };
const paid = {
  id: 'in_test', object: 'invoice', status: 'paid', customer: 'cus_test', amount_paid: 4000,
  parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_test' } },
};

function fixture(t, { legacy = false, status = 'unpaid', latest = paid, type = 'subscription' } = {}) {
  const stripe = getStripe();
  const invoice = legacy ? { ...latest, parent: undefined, subscription: 'sub_test' } : latest;
  const subscription = {
    id: 'sub_test', customer: 'cus_test', status: 'active', collection_method: 'send_invoice',
    latest_invoice: invoice, metadata: { app: 'lohnmail', machine_id: 'test-device' },
    items: { data: [{ price: { id: 'price_test' }, ...(legacy ? {} : period) }] },
    ...(legacy ? period : {}),
  };
  t.mock.method(stripe.getApiField('httpClient'), 'makeRequest', () => assert.fail('Unexpected network request'));
  t.mock.method(stripe.customers, 'retrieve', async () => ({ id: 'cus_test' }));
  t.mock.method(stripe.invoices, 'list', async () => ({ data: [] }));
  const retrieve = t.mock.method(stripe.subscriptions, 'retrieve', async (id) => {
    assert.equal(id, subscription.id);
    return subscription;
  });

  // A single previously issued license. Reject unexpected SQL, including new license issuance.
  const license = {
    id: 'existing', type, status, stripe_subscription_id: subscription.id, stripe_customer_id: subscription.customer,
  };
  const saved = { invoiceStatus: 'draft' };
  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (['begin', 'commit', 'rollback'].includes(q)) return { rows: [] };
    if (q.startsWith('insert into customers')) return { rows: [{ id: 'customer' }] };
    if (q.startsWith('insert into subscriptions')) {
      assert.equal(params[1], subscription.id);
      [saved.start, saved.end] = params.slice(5, 7);
      [saved.invoiceId, saved.invoiceStatus] = params.slice(11, 13);
      return { rows: [saved] };
    }
    if (q.includes("where type = 'trial'")) return { rows: [] };
    if (q.includes('from licenses where stripe_subscription_id = $1')) {
      assert.equal(params[0], subscription.id);
      return { rows: [{ ...license }] };
    }
    if (q.startsWith('update licenses set status = $1')) {
      assert.equal(params[7], license.id);
      [license.status, license.current_period_end] = params;
      return { rows: [license], rowCount: 1 };
    }
    assert.fail('Unexpected SQL: ' + q);
  }
  const db = t.mock.method(pg.Pool.prototype, 'query', query);
  const connect = t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query, release() {} }));

  async function deliver(type, object = invoice, { secret = process.env.STRIPE_WEBHOOK_SECRET, expected = 200 } = {}) {
    const payload = JSON.stringify({ type, data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const response = await POST(new Request('https://localhost/api/stripe/webhook', {
      method: 'POST', headers: { 'stripe-signature': signature }, body: payload,
    }));
    assert.equal(response.status, expected, await response.text());
  }
  return { deliver, license, saved, retrieve, db, connect };
}

for (const legacy of [false, true]) {
  for (const type of ['invoice.paid', 'invoice.payment_succeeded']) {
    test(`${type} reconciles the existing unpaid license (${legacy ? 'legacy' : 'nested'} fields)`, async (t) => {
      const { deliver, license, saved } = fixture(t, { legacy });
      await deliver(type);
      assert.equal(license.status, 'active');
      assert.equal(saved.invoiceId, paid.id);
      assert.equal(saved.invoiceStatus, 'paid');
      assert.equal(saved.start, new Date(period.current_period_start * 1000).toISOString());
      assert.equal(saved.end, new Date(period.current_period_end * 1000).toISOString());
      assert.equal(license.current_period_end, saved.end);
    });
  }
}

test('duplicate payments and late open or failed events keep the current paid period', async (t) => {
  const { deliver, license, saved } = fixture(t);
  await deliver('invoice.paid');
  const open = { ...paid, status: 'open', amount_paid: 0, due_date: 1 };
  for (const [type, event] of [
    ['invoice.paid', paid], ['invoice.payment_succeeded', paid],
    ['invoice.updated', open], ['invoice.payment_failed', open],
  ]) {
    await deliver(type, event);
    assert.equal(license.status, 'active', type);
    assert.equal(saved.invoiceStatus, 'paid', type);
    assert.equal(license.current_period_end, new Date(period.current_period_end * 1000).toISOString());
  }
});

test('a failed attempt on a still-open first invoice does not grant access', async (t) => {
  const latest = { ...paid, status: 'open', amount_paid: 0, due_date: Math.floor(Date.now() / 1000) + 3600 };
  const { deliver, license, saved } = fixture(t, { latest });
  await deliver('invoice.payment_failed');
  assert.equal(saved.invoiceStatus, 'open');
  assert.ok(['unpaid', 'past_due'].includes(license.status));
});

for (const status of ['revoked', 'refunded', 'disputed']) {
  test(`payment cannot restore a ${status} key`, async t => {
    const { deliver, license } = fixture(t, { status });
    await deliver('invoice.paid');
    assert.equal(license.status, status);
  });
}

test('a license manually converted to lifetime keeps its access and has no billing period', async t => {
  const { deliver, license } = fixture(t, { type: 'lifetime', status: 'active' });
  await deliver('invoice.updated');
  assert.equal(license.status, 'active');
  assert.equal(license.current_period_end, undefined);
});

test('invalid signatures and standalone invoices never touch the subscription or database', async (t) => {
  const { deliver, retrieve, db, connect } = fixture(t);
  await deliver('invoice.paid', paid, { secret: 'wrong-secret', expected: 400 });
  await deliver('invoice.paid', { ...paid, parent: null });
  for (const method of [retrieve, db, connect]) assert.equal(method.mock.callCount(), 0);
});
