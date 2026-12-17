import { json } from '../../../../lib/http.js';
import { query } from '../../../../lib/db.js';
import { reconcileInvoiceLicense } from '../../../../lib/invoice-reconciliation.js';

export const maxDuration = 60;

export async function GET(request) {
  const expected = process.env.CRON_SECRET;
  if (!expected || request.headers.get('authorization') !== `Bearer ${expected}`) {
    return json({ ok: false, message: 'Unauthorized' }, 401);
  }

  // Check new payments and renewals against Stripe before granting or blocking access.
  const { rows } = await query(
    `select l.id, l.license_key, l.customer_id, l.stripe_customer_id, l.stripe_subscription_id,
            l.type, l.status
     from licenses l join subscriptions s using (stripe_subscription_id)
     where l.type = 'subscription' and l.revoked_at is null
       and s.collection_method = 'send_invoice'
       and l.status in ('trialing','active','expiring_soon','unpaid','past_due')
       and (l.status in ('unpaid','past_due','trialing')
            or s.latest_invoice_status is distinct from 'paid'
            or l.current_period_end is null or l.current_period_end <= now())
     order by s.updated_at, l.id`,
  );

  const counts = { checked: rows.length, activated: 0, marked_past_due: 0, failed: 0 };
  for (let i = 0; i < rows.length; i += 4) {
    await Promise.all(rows.slice(i, i + 4).map(async (license) => {
      try {
        const current = await reconcileInvoiceLicense(license);
        if (current?.status === 'active' && license.status !== 'active') counts.activated++;
        if (current?.status === 'past_due' && license.status !== 'past_due') counts.marked_past_due++;
      } catch (error) {
        counts.failed++;
        console.error('[reconcile-invoices]', license.stripe_subscription_id, error.message);
      }
    }));
  }
  return json({ ok: !counts.failed, ...counts }, counts.failed ? 500 : 200);
}
