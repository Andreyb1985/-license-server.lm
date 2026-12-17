import { json } from '../../../../lib/http.js';
import { query, withTransaction } from '../../../../lib/db.js';
import { getStripe } from '../../../../lib/stripe.js';
import { findActiveTrialLicense, findBillableSubscriptionLicense, insertLicense } from '../../../../lib/license.js';
import { invoiceSubscriptionId, stripeSubscriptionId } from '../../../../lib/invoice.js';
import { inspectStripeSubscription, protectedLicenseStatus } from '../../../../lib/subscription-access.js';
import { saveSubscriptionState } from '../../../../lib/invoice-reconciliation.js';
import {
  completePaidInvoiceCardConversion,
  completeCardConversion,
  isCardConversionSession,
} from '../../../../lib/card-payment.js';
import { completePrepaidTrialPayment, PREPAID_TRIAL_FLAG } from '../../../../lib/prepaid-trial.js';

async function upsertCustomer(client, { email, companyName, stripeCustomerId, licenseeAddress, licenseeCompanyNumber }) {
  const result = await client.query(
    `insert into customers (email, company_name, stripe_customer_id, licensee_address, licensee_company_number)
     values ($1,$2,$3,$4,$5)
     on conflict (stripe_customer_id)
     do update set email = coalesce(excluded.email, customers.email),
       company_name = coalesce(excluded.company_name, customers.company_name),
       licensee_address = coalesce(excluded.licensee_address, customers.licensee_address),
       licensee_company_number = coalesce(excluded.licensee_company_number, customers.licensee_company_number)
     returning *`,
    [email || null, companyName || null, stripeCustomerId || null, licenseeAddress || null, licenseeCompanyNumber || null],
  );
  return result.rows[0];
}

async function ensureSubscriptionLicense(
  client,
  customer,
  subscription,
  state,
  email,
  companyName,
  machineId,
  licenseeAddress,
  licenseeCompanyNumber,
) {
  const existing = await client.query(`select * from licenses where stripe_subscription_id = $1 limit 1 for update`, [subscription.id]);
  const license = existing.rows[0];
  if (!license && subscription.status === 'canceled') return;
  // An invoice can arrive before customer.subscription.created. Only issue a
  // new key for our own subscriptions, even if the Stripe account is shared.
  if (!license && subscription.metadata?.app !== 'lohnmail' &&
      !subscription.items?.data?.some(row => row.price?.id && row.price.id === process.env.STRIPE_PRICE_ID)) return;
  if (license && license.type !== 'subscription') return;
  if (protectedLicenseStatus(license?.status) || license?.revoked_at) return;
  if (license?.stripe_customer_id && license.stripe_customer_id !== subscription.customer) {
    throw new Error('Stripe customer mismatch.');
  }
  const status = state.licenseStatus;
  const previousTrialId = subscription.metadata?.previous_trial_license_id || '';
  const previousTrial = previousTrialId
    ? (await client.query(`select * from licenses where id = $1 and type = 'trial' limit 1`, [previousTrialId])).rows[0]
    : await findActiveTrialLicense({ machineId, email }, client);
  const previousTrialEnd = previousTrial?.trial_ends_at || subscription.metadata?.previous_trial_ends_at || null;

  if (license) {
    await client.query(
      `update licenses
       set status = $1,
           current_period_end = coalesce($2, current_period_end),
           trial_ends_at = coalesce(trial_ends_at, $3),
           stripe_customer_id = $4,
           activated_machine_id = coalesce(activated_machine_id, $5),
           licensee_address = coalesce($6, licensee_address),
           licensee_company_number = coalesce($7, licensee_company_number)
       where id = $8`,
      [
        status,
        state.currentPeriodEnd,
        previousTrialEnd,
        subscription.customer,
        machineId || null,
        licenseeAddress || null,
        licenseeCompanyNumber || null,
        license.id,
      ],
    );
    return;
  }
  const duplicate = await findBillableSubscriptionLicense({ machineId, email, excludeSubscriptionId: subscription.id }, client);
  if (duplicate) {
    await client.query(
      `update licenses
       set note = trim(both from coalesce(note, '') || E'\n' || $1)
       where id = $2`,
      [`Duplicate Stripe subscription ignored: ${subscription.id}`, duplicate.id],
    );
    return;
  }
  const subscriptionLicense = await insertLicense({
    customer_id: customer?.id || null,
    type: 'subscription',
    status,
    plan: 'Professional',
    email,
    company_name: companyName,
    licensee_address: licenseeAddress,
    licensee_company_number: licenseeCompanyNumber,
    seats: 1,
    activated_machine_id: machineId || null,
    stripe_customer_id: subscription.customer,
    stripe_subscription_id: subscription.id,
    trial_started_at: previousTrial?.trial_started_at || null,
    trial_ends_at: previousTrialEnd,
    current_period_end: state.currentPeriodEnd,
    created_by: 'stripe-webhook',
  }, client);

  if (previousTrial?.id) {
    await client.query(
      `update licenses
       set status = 'expired',
           note = trim(both from coalesce(note, '') || E'\n' || $1)
       where id = $2`,
      [`Converted to subscription ${subscription.id}; remaining trial moved to ${subscriptionLicense.license_key}.`, previousTrial.id],
    );
  }
}

async function handleSubscription(subscription, fallbackMetadata = {}) {
  const stripe = getStripe();
  const stripeCustomerId = String(subscription.customer || '');
  const customerObject = await stripe.customers.retrieve(stripeCustomerId);
  const email = customerObject.email || subscription.metadata?.email || fallbackMetadata.email || null;
  const companyName = subscription.metadata?.licensee_name || subscription.metadata?.company_name || fallbackMetadata.company_name || customerObject.metadata?.company_name || null;
  const licenseeAddress = subscription.metadata?.licensee_address || fallbackMetadata.licensee_address || customerObject.metadata?.licensee_address || null;
  const licenseeCompanyNumber = subscription.metadata?.licensee_company_number || fallbackMetadata.licensee_company_number || customerObject.metadata?.licensee_company_number || null;
  const machineId = subscription.metadata?.machine_id || fallbackMetadata.machine_id || null;
  const state = await inspectStripeSubscription(stripe, subscription);
  if (subscription.status === 'canceled' && !(Date.parse(state.currentPeriodEnd) > Date.now())) {
    state.licenseStatus = 'expired';
  }
  await withTransaction(async (client) => {
    const customer = await upsertCustomer(client, { email, companyName, stripeCustomerId, licenseeAddress, licenseeCompanyNumber });
    if (!await saveSubscriptionState(client, customer.id, state)) return;
    await ensureSubscriptionLicense(
      client,
      customer,
      subscription,
      state,
      email,
      companyName,
      machineId,
      licenseeAddress,
      licenseeCompanyNumber,
    );
  });
}

async function handleCheckoutSession(session) {
  if (isCardConversionSession(session)) {
    const result = await completeCardConversion(getStripe(), session);
    if (!result.converted) console.error(`[LohnMail] ${result.message}`);
    await handleSubscription(await currentSubscription(result.subscription.id), session.metadata || {});
    return;
  }

  if (!session.subscription) return;
  const subscription = await currentSubscription(stripeSubscriptionId(session.subscription));
  await handleSubscription(subscription, {
    email: session.customer_email,
    company_name: session.metadata?.licensee_name || session.metadata?.company_name || '',
    licensee_address: session.metadata?.licensee_address || '',
    licensee_company_number: session.metadata?.licensee_company_number || '',
    machine_id: session.metadata?.machine_id || '',
  });
}

function currentSubscription(id) {
  return getStripe().subscriptions.retrieve(id, {
    expand: ['latest_invoice', 'default_payment_method'],
  });
}

async function handleInvoice(invoice, eventType) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return; // Standalone invoices have no associated license.

  const stripe = getStripe();
  let subscription = await currentSubscription(subscriptionId);
  if (subscription.id !== subscriptionId || (invoice.customer && invoice.customer !== subscription.customer)) {
    throw new Error('Invoice customer does not match the subscription.');
  }
  // Stripe can deliver events twice or out of order. Derive access from the
  // current subscription and latest invoice even for a historical event.
  const latest = subscription.latest_invoice;
  const isLatest = stripeSubscriptionId(latest) === invoice.id;
  const paidEvent = eventType === 'invoice.paid' || eventType === 'invoice.payment_succeeded';
  const prepaid = invoice.metadata?.[PREPAID_TRIAL_FLAG] === 'true' && subscription.status === 'trialing';
  if (paidEvent && invoice.status === 'paid' && invoice.amount_paid > 0 &&
      (isLatest || prepaid) && ['active', 'trialing'].includes(subscription.status)) {
    const paidInvoice = isLatest && latest?.status === 'paid' ? latest : invoice;
    const payment = await completePrepaidTrialPayment(stripe, subscription, paidInvoice);
    subscription = payment.subscription;
    const card = await completePaidInvoiceCardConversion(stripe, subscription, paidInvoice);
    if (card.handled && !card.converted) console.error(`[LohnMail] ${card.message}`);
    subscription = card.subscription;
  }
  await handleSubscription(subscription);
}

export async function POST(request) {
  const signature = request.headers.get('stripe-signature');
  const payload = await request.text();
  let event;
  try {
    event = getStripe().webhooks.constructEvent(payload, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    return json({ ok: false, message: `Webhook signature failed: ${error.message}` }, 400);
  }

  try {
    const object = event.data.object;
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutSession(object);
        break;
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await handleSubscription(await currentSubscription(object.id));
        break;
      case 'customer.subscription.deleted':
        await handleSubscription(object);
        break;
      case 'invoice.payment_succeeded':
      case 'invoice.paid':
      case 'invoice.payment_failed':
      case 'invoice.finalized':
      case 'invoice.sent':
      case 'invoice.updated':
      case 'invoice.marked_uncollectible':
      case 'invoice.voided':
        await handleInvoice(object, event.type);
        break;
      case 'refund.created':
      case 'charge.refunded':
        if (object.customer) {
          await query(`update licenses set status = 'refunded' where stripe_customer_id = $1`, [object.customer]);
        }
        break;
      case 'charge.dispute.created':
        if (object.customer) {
          await query(`update licenses set status = 'disputed' where stripe_customer_id = $1`, [object.customer]);
        }
        break;
      case 'charge.dispute.closed':
        if (object.status === 'won' && object.customer) {
          await query(
            `update licenses l set status = 'active'
             from subscriptions s
             where l.stripe_subscription_id = s.stripe_subscription_id
               and s.status = 'active'
               and l.stripe_customer_id = $1
               and l.status <> 'revoked'`,
            [object.customer],
          );
        }
        break;
      default:
        break;
    }
    return json({ received: true });
  } catch (error) {
    return json({ ok: false, message: error.message }, 500);
  }
}
