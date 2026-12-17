import { withTransaction } from './db.js';
import { getStripe } from './stripe.js';
import { findLicenseByKey } from './license.js';
import { inspectStripeSubscription, protectedLicenseStatus } from './subscription-access.js';

function fromUnix(value) {
  return value ? new Date(value * 1000).toISOString() : null;
}

// Serialize concurrent webhook and desktop updates on the unique subscription row.
// Ignore stale reads of an older period or a pending version of a paid invoice.
export async function saveSubscriptionState(client, customerId, state) {
  const { subscription } = state;
  const result = await client.query(
    `insert into subscriptions (
       customer_id, stripe_subscription_id, status, price_id, trial_end, current_period_start,
       current_period_end, cancel_at_period_end, canceled_at, collection_method, days_until_due,
       latest_invoice_id, latest_invoice_status, latest_invoice_due_at
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     on conflict (stripe_subscription_id)
     do update set status = excluded.status, price_id = excluded.price_id, trial_end = excluded.trial_end,
       current_period_start = coalesce(excluded.current_period_start, subscriptions.current_period_start),
       current_period_end = coalesce(excluded.current_period_end, subscriptions.current_period_end),
       cancel_at_period_end = excluded.cancel_at_period_end, canceled_at = excluded.canceled_at,
       collection_method = excluded.collection_method, days_until_due = excluded.days_until_due,
       latest_invoice_id = excluded.latest_invoice_id, latest_invoice_status = excluded.latest_invoice_status,
       latest_invoice_due_at = excluded.latest_invoice_due_at
     where excluded.status = 'canceled' or (
       subscriptions.status <> 'canceled'
       and (subscriptions.current_period_start is null
            or excluded.current_period_start >= subscriptions.current_period_start)
       and (subscriptions.latest_invoice_status is distinct from 'paid'
            or (excluded.latest_invoice_id is not null
                and excluded.latest_invoice_id is distinct from subscriptions.latest_invoice_id)
            or excluded.latest_invoice_status = 'paid')
     )
     returning id`,
    [
      customerId, subscription.id, subscription.status,
      subscription.items?.data?.[0]?.price?.id || null, fromUnix(subscription.trial_end),
      state.currentPeriodStart, state.currentPeriodEnd, !!subscription.cancel_at_period_end,
      fromUnix(subscription.canceled_at), subscription.collection_method || null, subscription.days_until_due || null,
      state.latestInvoiceId, state.latestInvoiceStatus, state.latestInvoiceDueAt,
    ],
  );
  return result.rows.length > 0;
}

// Recovery only reads Stripe. It cannot issue keys, extend a trial or change billing.
export async function reconcileInvoiceLicense(license) {
  if (license.type !== 'subscription' || !license.stripe_subscription_id ||
      protectedLicenseStatus(license.status) || license.revoked_at) return license;

  const state = await inspectStripeSubscription(getStripe(), license.stripe_subscription_id);
  const { subscription } = state;
  if (subscription.collection_method !== 'send_invoice') return license;
  if (subscription.id !== license.stripe_subscription_id ||
      !license.stripe_customer_id || subscription.customer !== license.stripe_customer_id) {
    throw new Error('Stripe subscription does not match the license.');
  }

  await withTransaction(async (client) => {
    if (!await saveSubscriptionState(client, license.customer_id, state)) return;
    const updated = await client.query(
      `update licenses set status = $1, current_period_end = coalesce($2, current_period_end)
       where id = $3 and type = 'subscription'
         and stripe_subscription_id = $4 and stripe_customer_id = $5
         and revoked_at is null and status not in ('revoked','refunded','disputed')
       returning id`,
      [state.licenseStatus, state.currentPeriodEnd, license.id, subscription.id, subscription.customer],
    );
    if (!updated.rows.length) throw new Error('License changed during reconciliation.');
  });
  return findLicenseByKey(license.license_key);
}

export async function tryReconcileInvoiceLicense(license) {
  try {
    return await reconcileInvoiceLicense(license);
  } catch (error) {
    console.error('[invoice-reconciliation] Could not sync subscription', license.stripe_subscription_id, error.message);
    return license;
  }
}
