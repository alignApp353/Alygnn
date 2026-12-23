// Vercel/Node Stripe webhook additions for Alygnn employer monetization.
// Route suggestion: /api/stripe-webhook
//
// Required environment variables:
//   STRIPE_WEBHOOK_SECRET
//   STRIPE_SECRET_KEY
//   SUPABASE_URL=https://auth.alygnn.com
//   SUPABASE_SERVICE_ROLE_KEY
//
// In Stripe Dashboard, point the webhook at this route and subscribe at least to:
//   checkout.session.completed
//   customer.subscription.updated
//   customer.subscription.deleted
//   invoice.paid
//   invoice.payment_failed
//   invoice.payment_action_required
//
// If you ALREADY have a Stripe webhook, merge the fulfillment branches below into
// your existing verified webhook instead of running two handlers for the same event.

const crypto = require('crypto');

// Stripe signs the exact incoming bytes. Never re-serialize parsed JSON:
// whitespace and byte changes invalidate the Stripe-Signature header.
async function rawBody(req) {
  // Some hosting adapters expose the untouched payload here. Prefer it when
  // available, before consuming the Node request stream.
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (req.rawBody instanceof Uint8Array) return Buffer.from(req.rawBody);
  if (typeof req.rawBody === 'string') return Buffer.from(req.rawBody, 'utf8');

  // On Vercel's Node runtime, req.body is a parsing getter. Do not access it.
  // Read the request stream itself; never JSON.stringify(req.body).
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (!chunks.length) {
    throw new Error('Raw Stripe webhook request body is unavailable; verify that this route disables body parsing.');
  }
  return Buffer.concat(chunks);
}

function verifyStripeSignature(buffer, header, secret) {
  const parts = String(header || '').split(',').map(v => v.trim());
  const timestamp = parts.find(v => v.startsWith('t='))?.slice(2);
  const signatures = parts.filter(v => v.startsWith('v1=')).map(v => v.slice(3));
  if (!timestamp || !signatures.length) throw new Error('Missing Stripe signature.');

  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) throw new Error('Stripe webhook timestamp is outside the tolerance window.');

  const expected = crypto
    .createHmac('sha256', secret)
    .update(timestamp + '.' + buffer.toString('utf8'), 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'hex');
  const valid = signatures.some(sig => {
    try {
      const received = Buffer.from(sig, 'hex');
      return received.length === expectedBuf.length && crypto.timingSafeEqual(received, expectedBuf);
    } catch (_) { return false; }
  });
  if (!valid) throw new Error('Invalid Stripe webhook signature.');
}

async function stripeGet(path) {
  const response = await fetch('https://api.stripe.com/v1/' + path.replace(/^\//, ''), {
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || 'Stripe lookup failed.');
  return data;
}

async function stripePost(path, params = {}, extraHeaders = {}) {
  const body = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      body.append(key, String(value));
    }
  });

  const response = await fetch(
    'https://api.stripe.com/v1/' + path.replace(/^\//, ''),
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...extraHeaders
      },
      body
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || 'Stripe update failed.');
  }
  return data;
}

function serviceHeaders(extra = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
  return {
    apikey: key,
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    ...extra
  };
}

function supabaseBase() {
  return (process.env.SUPABASE_URL || 'https://auth.alygnn.com').replace(/\/$/, '');
}

async function rpc(name, body) {
  const response = await fetch(`${supabaseBase()}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: serviceHeaders(),
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error((data && (data.message || data.error)) || `Supabase RPC ${name} failed.`);
  return data;
}

function planInfo(plan) {
  const key = String(plan || '').toLowerCase();
  return {
    launch: { legacyPlan: 'business', slots: 3, urgent: false },
    growth: { legacyPlan: 'enterprise', slots: 5, urgent: true },
    scale: { legacyPlan: 'enterprise', slots: 8, urgent: true },
    weekly_slot: { legacyPlan: 'business', slots: 1, urgent: false }
  }[key] || null;
}

// Some Stripe API versions expose subscription renewal dates on the item.
function stripePeriodEndUnix(subscription){
  const value=Number(subscription?.current_period_end ?? subscription?.items?.data?.[0]?.current_period_end);
  return Number.isFinite(value)&&value>0?value:null;
}

// Recheck current Stripe state instead of trusting potentially delayed webhook payloads.
async function livePlanSubscription(subscriptionId) {
  return stripeGet(`subscriptions/${encodeURIComponent(subscriptionId)}?expand[]=latest_invoice&expand[]=items.data.price`);
}

// Recent Stripe API versions moved invoice.subscription into invoice.parent.
function invoiceSubscriptionId(invoice) {
  const ref = invoice?.subscription ?? invoice?.parent?.subscription_details?.subscription;
  return typeof ref === 'string' ? ref : ref?.id || null;
}

function latestInvoiceId(subscription) {
  const ref = subscription?.latest_invoice;
  return typeof ref === 'string' ? ref : ref?.id || null;
}

function livePlanStatus(subscription) {
  const status = String(subscription?.status || 'incomplete').toLowerCase();
  const invoice = subscription?.latest_invoice;
  if (invoice && typeof invoice === 'object') {
    // If a payment already failed, do not retain benefits during the brief
    // interval before Stripe updates subscription.status to past_due.
    if (['active', 'trialing'].includes(status) &&
        invoice.status === 'open' && Number(invoice.attempt_count || 0) > 0 &&
        Number(invoice.amount_remaining || 0) > 0) return 'past_due';
    // A recovered latest invoice can arrive before Stripe finishes updating
    // the subscription's status; restore the paid plan after payment.
    if (status === 'past_due' && invoice.status === 'paid') return 'active';
  }
  return status;
}

async function upsertPlan({ employerId, plan, billing, status, periodEnd, subscription = null, allowSubscriptionReplacement = false }) {
  const info = planInfo(plan);
  if (!employerId || !info) return;

  const actualStatus = String(status || subscription?.status || 'inactive').toLowerCase();
  const paidAccess = ['active', 'trialing'].includes(actualStatus);

  // An older subscription's late webhooks must never disable or overwrite
  // a new subscription already attached to the employer. A NEW completed
  // Checkout may intentionally replace the previous subscription.
  if (subscription?.id) {
    const result = await fetch(
      `${supabaseBase()}/rest/v1/employer_entitlements?employer_id=eq.${encodeURIComponent(employerId)}&select=stripe_plan_subscription_id`,
      { headers: serviceHeaders() }
    );
    if (!result.ok) throw new Error('Could not verify the current employer plan subscription.');
    const rows = await result.json().catch(() => []);
    const linkedId = Array.isArray(rows) ? String(rows[0]?.stripe_plan_subscription_id || '') : '';
    if (linkedId && linkedId !== subscription.id && !allowSubscriptionReplacement) {
      console.warn('Ignoring a webhook from a replaced employer subscription:', subscription.id);
      return;
    }
  }

  periodEnd = periodEnd || stripePeriodEndUnix(subscription);

  // test_plan stores the exact Launch/Growth/Scale/Weekly code for compatibility
  // with Alygnn's existing entitlement schema; test_mode remains false.
  const row = {
    employer_id: employerId,
    plan: paidAccess ? info.legacyPlan : 'free',
    subscription_status: actualStatus,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    slot_limit: paidAccess ? info.slots : 1,
    billing_period: billing || null,
    ...(paidAccess&&subscription?.metadata?.product==='job_plan'&&subscription?.metadata?.employer_id===employerId&&subscription?.metadata?.plan===plan&&subscription?.metadata?.billing===billing&&subscription?.items?.data?.length===1&&Number(subscription.items.data[0].quantity||1)===1&&Number(subscription.items.data[0].price?.unit_amount)===({monthly:{launch:29900,growth:44900,scale:64900},quarterly:{launch:75000,growth:114000,scale:170000}}[billing]?.[plan])&&subscription.items.data[0].price?.currency==='usd'&&subscription.items.data[0].price?.recurring?.interval==='month'&&Number(subscription.items.data[0].price?.recurring?.interval_count)===(billing==='quarterly'?3:1)?{plan_amount_cents:subscription.items.data[0].price.unit_amount}:{}),
    test_mode: false,
    test_plan: paidAccess ? plan : null,
    urgently_hiring: paidAccess && info.urgent,
    alygnn_recommended: paidAccess && String(plan || '').toLowerCase() === 'scale',
    pending_plan: null,
    pending_billing_period: null,
    pending_plan_effective_at: null,
    stripe_plan_schedule_id: null,
    stripe_plan_subscription_id:
      subscription?.id || undefined,
    stripe_plan_customer_id:
      typeof subscription?.customer === 'string'
        ? subscription.customer
        : subscription?.customer?.id || undefined,
    updated_at: new Date().toISOString()
  };

  // Do not send undefined values to Supabase.
  Object.keys(row).forEach(key => {
    if (row[key] === undefined) delete row[key];
  });

  const response = await fetch(`${supabaseBase()}/rest/v1/employer_entitlements?on_conflict=employer_id`, {
    method: 'POST',
    headers: serviceHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify(row)
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error('Could not update employer plan entitlement: ' + text);
  }

  // Keep the job-level badge state consistent with the current plan.
  await fetch(`${supabaseBase()}/rest/v1/jobs?employer_id=eq.${encodeURIComponent(employerId)}&status=eq.active&posting_access_type=eq.plan`, {
    method: 'PATCH',
    headers: serviceHeaders({ Prefer: 'return=minimal' }),
    body: JSON.stringify({ urgently_hiring: paidAccess && info.urgent })
  });
}

function plusDaysUnix(days) {
  return Math.floor(Date.now() / 1000) + days * 86400;
}

function plusMonthsUnix(months) {
  const date = new Date();
  date.setUTCMonth(date.getUTCMonth() + months);
  return Math.floor(date.getTime() / 1000);
}


async function fulfillWeeklySlotPayment({employerId,reference,amount}){
  if(!employerId||!reference)throw new Error('Missing Weekly Job Slot payment details.');
  const query=new URL(`${supabaseBase()}/rest/v1/employer_weekly_slot_purchases`);
  query.searchParams.set('payment_reference','eq.'+reference);
  query.searchParams.set('select','id,employer_id');
  query.searchParams.set('limit','1');
  async function existing(){
    const r=await fetch(query,{headers:serviceHeaders()});
    const rows=await r.json().catch(()=>[]);
    if(!r.ok)throw new Error('Could not verify Weekly Job Slot purchase.');
    return Array.isArray(rows)?rows[0]:null;
  }
  const prior=await existing();
  if(prior){
    if(String(prior.employer_id)!==String(employerId))throw new Error('Weekly payment reference belongs to another employer.');
    return;
  }
  const r=await fetch(`${supabaseBase()}/rest/v1/employer_weekly_slot_purchases`,{
    method:'POST',headers:serviceHeaders({Prefer:'return=minimal'}),
    body:JSON.stringify({
      employer_id:employerId,payment_reference:reference,
      amount_cents:Number(amount||0),test_mode:false,
      expires_at:new Date(Date.now()+7*86400000).toISOString(),activated_at:null
    })
  });
  if(!r.ok){
    const recorded=await existing();
    if(!recorded || String(recorded.employer_id)!==String(employerId)){
      throw new Error('Weekly Job Slot activation failed: '+await r.text());
    }
  }
}


// The hosted one-time payment prepays the first quarterly term. Stripe's
// trial_end mechanism defers the next recurring invoice; no second payment
// for that same term should be collected by the subscription update.
const IOS_CROSS_UPGRADES={
  'launch:growth':{cents:84100,price:process.env.STRIPE_PRICE_LAUNCH_MONTHLY_TO_GROWTH_QUARTERLY||'price_1UQCiyRvnGY3BeGXwWupW6sf'},
  'launch:scale':{cents:140100,price:process.env.STRIPE_PRICE_LAUNCH_MONTHLY_TO_SCALE_QUARTERLY||'price_1UQCjfRvnGY3BeGX4EY6sA82'},
  'growth:scale':{cents:125100,price:process.env.STRIPE_PRICE_GROWTH_MONTHLY_TO_SCALE_QUARTERLY||'price_1UQCcwRvnGY3BeGXaZZqsCkb'}
};
const IOS_CROSS_MONTHLY={launch:process.env.STRIPE_PRICE_LAUNCH_MONTHLY||'price_1UACGoRvnGY3BeGX4Dnlv9ZP',growth:process.env.STRIPE_PRICE_GROWTH_MONTHLY||'price_1UEJI7RvnGY3BeGXXDSX5rqM'};
const IOS_CROSS_QUARTERLY={growth:process.env.STRIPE_PRICE_GROWTH_QUARTERLY||'price_1UEJJIRvnGY3BeGXPIAyRF2z',scale:process.env.STRIPE_PRICE_SCALE_QUARTERLY||'price_1UEJMSRvnGY3BeGXEwCM1bmu'};
function prepaidQuarterEnd(completedAt){
  const d=new Date(Number(completedAt)*1000);
  if(!Number.isFinite(d.getTime()))throw new Error('Checkout completion timestamp missing.');
  const day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+3);
  const max=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();
  d.setUTCDate(Math.min(day,max));return Math.floor(d.getTime()/1000);
}
function verifyFlexibleQuarterPreview(preview,end){
  const lines=preview?.lines?.data;
  if(!Array.isArray(lines)||!lines.length||preview.lines.has_more||
     preview.currency!=='usd'||!Number.isSafeInteger(preview.amount_due)||preview.amount_due<0||
     lines.some(l=>!Number.isSafeInteger(l.amount)||l.amount<0||
        (l.amount>0&&(!Number.isSafeInteger(l.period?.start)||l.period.start<end)))||
     ![0,170000].includes(preview.subtotal))
    throw new Error('Flexible quarterly invoice preview needs review. Do not start another payment.');
}

async function fulfillIosCrossUpgrade(session,completedAt){
  const m=session.metadata||{}, employerId=m.employer_id;
  const from=m.current_plan,target=m.target_plan,expected=IOS_CROSS_UPGRADES[`${from}:${target}`];
  const id=m.subscription_id, targetPrice=IOS_CROSS_QUARTERLY[target];
  if(session.mode!=='payment'||session.status!=='complete'||!['paid','no_payment_required'].includes(session.payment_status)||m.quarterly_prepaid_upgrade!=='v1'||m.current_billing!=='monthly'||m.billing!=='quarterly'||!expected||!id||!m.subscription_item_id||m.target_price_id!==targetPrice||m.current_price_id!==IOS_CROSS_MONTHLY[from]||m.upgrade_price_id!==expected.price||Number(session.amount_subtotal)!==expected.cents||Number(m.fixed_difference_cents)!==expected.cents||session.currency!=='usd')throw new Error('Invalid completed quarterly upgrade; manual review required.');
  const validatedGrowthScale=from==='growth'&&target==='scale';
  // Checkout stamps this server-controlled marker only when the scoped release is enabled.
  // Do not consult the current toggle during fulfillment: already-paid orders must survive rollback.
  const releasedGrowthScale=validatedGrowthScale&&session.livemode===true&&m.quarterly_release_route==='growth_monthly_to_scale_quarterly_v1';
  if(m.quarterly_release_route&&!releasedGrowthScale)throw new Error('Invalid quarterly release route.');
  const flexibleAuthorized=validatedGrowthScale&&(session.livemode===false||releasedGrowthScale||(session.livemode===true&&session.amount_total===0&&String(process.env.ALYGNN_QUARTERLY_TEST_EMPLOYER_ID||'').trim()===employerId));
  if(validatedGrowthScale){
    const lines=await stripeGet(`checkout/sessions/${encodeURIComponent(session.id)}/line_items?limit=2`);
    const line=lines.data?.[0];
    if(lines.has_more||lines.data?.length!==1||line?.price?.id!==expected.price||Number(line.quantity)!==1||Number(line.amount_subtotal)!==expected.cents)
      throw new Error('Quarterly upgrade checkout item could not be verified.');
    if(!Number.isSafeInteger(session.amount_total)||session.amount_total<0||
      (session.payment_status==='no_payment_required'&&session.amount_total!==0))throw new Error('Quarterly upgrade payment amount could not be verified.');
  }
  const entResponse=await fetch(`${supabaseBase()}/rest/v1/employer_entitlements?employer_id=eq.${encodeURIComponent(employerId)}&select=stripe_plan_subscription_id`,{headers:serviceHeaders()});
  const entRows=await entResponse.json();
  if(!entResponse.ok||entRows?.[0]?.stripe_plan_subscription_id!==id)throw new Error('Quarterly upgrade subscription is no longer linked; manual review required.');
  let sub=await livePlanSubscription(id);
  const item=sub.items?.data?.find(i=>i.id===m.subscription_item_id);
  const price=typeof item?.price==='string'?item.price:item?.price?.id;
  const customer=typeof sub.customer==='string'?sub.customer:sub.customer?.id;
  const paidCustomer=typeof session.customer==='string'?session.customer:session.customer?.id;
  if(!customer||customer!==paidCustomer||sub.metadata?.employer_id!==employerId||!item)throw new Error('Quarterly upgrade ownership mismatch.');
  if(m.flexible_quarterly_pilot==='v1'&&(!validatedGrowthScale||sub.billing_mode?.type!=='flexible'||
     !flexibleAuthorized))
    throw new Error('Flexible quarterly upgrade is not authorized for this account.');
  if(sub.metadata?.alygnn_prepaid_upgrade_session===session.id){
    // Replay: never reset the term or overwrite a later plan change.
    if(price!==targetPrice||sub.metadata?.plan!==target||sub.metadata?.billing!=='quarterly'||sub.schedule||sub.cancel_at_period_end)return;
  }else{
    if(price!==m.current_price_id||sub.metadata?.plan!==from||sub.metadata?.billing!=='monthly'||stripePeriodEndUnix(sub)!==Number(m.current_period_end)||sub.items.data.length!==1||Number(item.quantity||1)!==1||!['active','trialing'].includes(sub.status)||sub.schedule||sub.cancel_at_period_end||sub.pending_update||(sub.billing_mode?.type==='flexible'&&!(m.flexible_quarterly_pilot==='v1'&&flexibleAuthorized))||(sub.collection_method&&sub.collection_method!=='charge_automatically')||(sub.discounts||[]).length)throw new Error('Subscription changed after checkout; manual reconciliation required. Do not charge again.');
    if(validatedGrowthScale){
      if(sub.cancel_at||sub.pause_collection||sub.pending_invoice_item_interval)throw new Error('Quarterly subscription changed after checkout; manual review required.');
      const pending=await stripeGet(`invoiceitems?customer=${encodeURIComponent(customer)}&pending=true&limit=1`);
      if(pending.has_more||(pending.data||[]).length)throw new Error('Pending invoice items found after checkout; manual review required.');
    }
    const end=prepaidQuarterEnd(completedAt);
    if(end<=Math.floor(Date.now()/1000)+3600)throw new Error('Quarterly upgrade completion too old; manual review required.');
    let priorInvoices=null;
    if(sub.billing_mode?.type==='flexible'){
      const preview=await stripePost('invoices/create_preview',{
        subscription:id,'subscription_details[items][0][id]':item.id,
        'subscription_details[items][0][price]':targetPrice,'subscription_details[items][0][quantity]':1,
        'subscription_details[proration_behavior]':'none','subscription_details[trial_end]':end
      });
      verifyFlexibleQuarterPreview(preview,end);
      const invoices=await stripeGet(`invoices?subscription=${encodeURIComponent(id)}&limit=100`);
      if(invoices.has_more||!Array.isArray(invoices.data))throw new Error('Unable to verify prior invoices.');
      priorInvoices=new Set(invoices.data.map(i=>i.id));
    }
    const updated=await stripePost(`subscriptions/${encodeURIComponent(id)}`,{
      'items[0][id]':item.id,'items[0][price]':targetPrice,'items[0][quantity]':1,
      proration_behavior:'none',trial_end:end,
      'metadata[employer_id]':employerId,'metadata[product]':'job_plan','metadata[plan]':target,'metadata[billing]':'quarterly',
      'metadata[alygnn_prepaid_upgrade_session]':session.id,'metadata[alygnn_prepaid_upgrade_end]':String(end)
    },{'Idempotency-Key':'alygnn-prepaid-quarter-'+session.id});
    if(priorInvoices){
      const invoices=await stripeGet(`invoices?subscription=${encodeURIComponent(id)}&limit=100`);
      if(invoices.has_more||!Array.isArray(invoices.data)||invoices.data.some(i=>!priorInvoices.has(i.id)&&(i.total!==0||i.amount_due!==0)))
        throw new Error('Unexpected quarterly invoice after update; reconcile in Stripe before retrying.');
    }
    if(Number(updated.trial_end)!==end)throw new Error('Stripe did not confirm the new prepaid renewal boundary.');
    if(validatedGrowthScale&&(Number(updated.billing_cycle_anchor)!==end||updated.items?.data?.[0]?.price?.id!==targetPrice))throw new Error('Stripe did not confirm the quarterly plan and billing anchor.');
    sub=await livePlanSubscription(id);
    if(sub.metadata?.alygnn_prepaid_upgrade_session!==session.id||stripePeriodEndUnix(sub)!==end)throw new Error('Quarterly renewal boundary could not be verified.');
    if(validatedGrowthScale&&(Number(sub.billing_cycle_anchor)!==end||sub.items?.data?.[0]?.price?.id!==targetPrice))throw new Error('Updated quarterly plan or billing anchor could not be verified.');
  }
  if(m.flexible_quarterly_pilot==='v1'){
    const end=Number(sub.metadata?.alygnn_prepaid_upgrade_end);
    if(!Number.isSafeInteger(end)||sub.billing_mode?.type!=='flexible')throw new Error('Flexible quarterly renewal could not be verified.');
    if(Math.floor(Date.now()/1000)<end){
      const invoices=await stripeGet(`invoices?subscription=${encodeURIComponent(id)}&created[gte]=${Number(completedAt)}&limit=100`);
      if(invoices.has_more||!Array.isArray(invoices.data)||invoices.data.some(i=>i.total!==0||i.amount_due!==0))
        throw new Error('Unexpected invoice during prepaid quarterly term; manual review required.');
    }
  }
  if(!['active','trialing'].includes(livePlanStatus(sub)))throw new Error('Updated quarterly subscription is not active.');
  await upsertPlan({employerId,plan:target,billing:'quarterly',status:livePlanStatus(sub),periodEnd:stripePeriodEndUnix(sub),subscription:sub});
}

async function fulfillCheckout(session,completedAt) {
  const meta = session.metadata || {};
  const employerId = meta.employer_id;
  const product = String(meta.product || '').toLowerCase();
  if (!employerId || !product) return;
  if (session?.status && session.status !== 'complete') return;

  if (product === 'weekly_slot') {
    if(!['paid','no_payment_required'].includes(String(session.payment_status)) ||
       (session.status && session.status!=='complete'))return;
    await fulfillWeeklySlotPayment({
      employerId,reference:session.id,amount:Number(session.amount_total||0)
    });
    return;
  }

  if (product === 'additional_slot' || product === 'single_job') {
    // Standalone $150/month Second Job Slot. The included free slot remains,
    // so this subscription gives the employer 2 total reusable active slots.
    if (session.mode === 'subscription' && session.subscription) {
      const subscription = await stripeGet(`subscriptions/${encodeURIComponent(session.subscription)}`);
      await rpc('sync_second_job_slot_subscription', {
        p_employer_id: employerId,
        p_status: subscription.status === 'trialing' ? 'trialing' : 'active',
        p_expires_at: stripePeriodEndUnix(subscription)
          ? new Date(stripePeriodEndUnix(subscription)*1000).toISOString()
          : null,
        p_payment_reference: session.id,
        p_amount_cents: session.amount_total || 15000
      });
      return;
    }

    // Legacy one-time checkout compatibility.
    await rpc('grant_additional_reusable_slot', {
      p_employer_id: employerId,
      p_quantity: 1,
      p_payment_reference: session.id,
      p_amount_cents: session.amount_total || 15000
    });
    return;
  }

  if (product === 'job_boost') {
    await rpc('activate_paid_job_boost', {
      p_employer_id: employerId,
      p_job_id: meta.job_id,
      p_days: Math.max(1, Number.parseInt(meta.days || '1', 10) || 1),
      p_payment_reference: session.id,
      p_amount_cents: session.amount_total || null
    });
    return;
  }

  if (product === 'test_plan_upgrade') {
    // Test entitlements have no Stripe subscription. A completed, 100%-off
    // Checkout can change ONLY the existing test entitlement, not create an
    // unapproved recurring subscription or extend the test term.
    if(session?.status!=='complete' ||
       session?.payment_status!=='no_payment_required' ||
       Number(session?.amount_total)!==0){
      throw new Error('Test upgrade requires a verified completed $0 checkout.');
    }
    const current=String(meta.current_plan||'').toLowerCase();
    const target=String(meta.target_plan||'').toLowerCase();
    const billing=String(meta.billing||'').toLowerCase();
    const ranks={launch:1,growth:2,scale:3};
    if(!ranks[current]||!ranks[target]||ranks[target]<=ranks[current]||
      !['monthly','quarterly'].includes(billing)){
      throw new Error('Invalid promotional test-plan upgrade.');
    }
    const res=await fetch(
      `${supabaseBase()}/rest/v1/employer_entitlements?employer_id=eq.${encodeURIComponent(employerId)}&select=*`,
      {headers:serviceHeaders()}
    );
    const rows=await res.json().catch(()=>[]);
    if(!res.ok)throw new Error('Could not verify existing employer test plan.');
    const ent=Array.isArray(rows)?rows[0]:null;
    if(!ent||ent.test_mode!==true){
      // Already applied or subsequently moved to a real plan; do not overwrite.
      return;
    }
    const currentEntPlan=String(ent.test_plan||'').toLowerCase();
    if(currentEntPlan===target)return;
    if(currentEntPlan!==current){
      console.warn('Ignoring obsolete test upgrade for employer',employerId);
      return;
    }
    const info=planInfo(target);
    const patch={
      plan:info.legacyPlan,test_plan:target,test_mode:true,
      subscription_status:'active',billing_period:billing,
      slot_limit:info.slots,urgently_hiring:info.urgent,
      alygnn_recommended:target==='scale',
      plan_amount_cents:target==='scale'?(billing==='monthly'?64900:170000)
        :(target==='growth'?(billing==='monthly'?44900:114000):(billing==='monthly'?29900:75000)),
      pending_plan:null,pending_billing_period:null,pending_plan_effective_at:null,
      stripe_plan_schedule_id:null,updated_at:new Date().toISOString()
    };
    const updated=await fetch(
      `${supabaseBase()}/rest/v1/employer_entitlements?employer_id=eq.${encodeURIComponent(employerId)}`,
      {method:'PATCH',headers:serviceHeaders({Prefer:'return=minimal'}),body:JSON.stringify(patch)}
    );
    if(!updated.ok)throw new Error('Could not activate promotional test upgrade: '+await updated.text());
    return;
  }

  if (product === 'plan_upgrade') {
    if(meta.cross_billing_checkout==='true'&&meta.source==='ios_external_browser')return fulfillIosCrossUpgrade(session,completedAt);
    // An authenticated Checkout event is the only authority to apply an
    // upgrade. For a 100%-off code, Stripe returns no_payment_required.
    const targetPlan=String(meta.target_plan||'').toLowerCase();
    const fromPlan=String(meta.current_plan||'').toLowerCase();
    const billing=String(meta.billing||'').toLowerCase();
    const subscriptionId=String(meta.subscription_id||'').trim();
    const targetPriceId=String(meta.target_price_id||'').trim();
    const storedItemId=String(meta.subscription_item_id||'').trim();

    if(!['launch','growth','scale'].includes(targetPlan) ||
       !['monthly','quarterly'].includes(billing) ||
       !subscriptionId || !targetPriceId){
      throw new Error('Verified plan-upgrade Checkout is missing valid metadata.');
    }

    let sub=await stripeGet(`subscriptions/${encodeURIComponent(subscriptionId)}?expand[]=items.data.price`);
    const item=sub?.items?.data?.find(row=>row.id===storedItemId)||sub?.items?.data?.[0];
    if(!item?.id)throw new Error('Plan upgrade subscription item was not found.');

    const livePriceId=typeof item.price==='string'?item.price:item.price?.id;
    const livePlan=String(sub?.metadata?.plan||'').toLowerCase();

    // Stripe retries and manual redeliveries must never downgrade an employer
    // who has since legitimately changed plans. Replays for the SAME plan can
    // safely re-sync a missing Supabase entitlement.
    if(livePriceId!==targetPriceId && fromPlan && livePlan && livePlan!==fromPlan){
      console.warn('Ignoring obsolete plan-upgrade Checkout:',session.id,livePlan,'is no longer',fromPlan);
      return;
    }

    if(livePriceId!==targetPriceId){
      const scheduleId=typeof sub.schedule==='string'?sub.schedule:sub.schedule?.id;
      if(scheduleId){
        // A previously scheduled downgrade can block Stripe price updates.
        await stripePost(`subscription_schedules/${encodeURIComponent(scheduleId)}/release`,{});
        sub=await stripeGet(`subscriptions/${encodeURIComponent(subscriptionId)}?expand[]=items.data.price`);
      }
      sub=await stripePost(`subscriptions/${encodeURIComponent(subscriptionId)}`,{
        cancel_at_period_end:'false',
        'items[0][id]':item.id,
        'items[0][price]':targetPriceId,
        'items[0][quantity]':1,
        proration_behavior:'none',
        'metadata[employer_id]':employerId,
        'metadata[product]':'job_plan',
        'metadata[plan]':targetPlan,
        'metadata[billing]':billing
      });
    }

    await upsertPlan({
      employerId,
      plan:targetPlan,
      billing,
      status:livePlanStatus(await livePlanSubscription(sub.id)),
      periodEnd:stripePeriodEndUnix(sub),
      subscription:sub
    });
    return;
  }

  if (product === 'job_plan') {
    const plan = meta.plan;
    const billing = meta.billing;

    if (session.mode === 'subscription' && session.subscription) {
      const subscription = await livePlanSubscription(session.subscription);
      await upsertPlan({
        employerId,
        plan,
        billing,
        status: livePlanStatus(subscription),
        periodEnd: stripePeriodEndUnix(subscription),
        subscription,
        allowSubscriptionReplacement: true
      });
      return;
    }

    const expires = billing === 'weekly' ? plusDaysUnix(7) : plusMonthsUnix(3);
    await upsertPlan({ employerId, plan, billing, status: 'active', periodEnd: expires });
  }
}

async function fulfillSubscription(subscription, forceStatus) {
  const meta = subscription.metadata || {};
  const product = String(meta.product || '').toLowerCase();
  if (!meta.employer_id) return;

  if (product === 'weekly_slot') {
    if(!['paid','no_payment_required'].includes(String(session.payment_status)) ||
       (session.status && session.status!=='complete'))return;
    await fulfillWeeklySlotPayment({
      employerId,reference:session.id,amount:Number(session.amount_total||0)
    });
    return;
  }

  if (product === 'additional_slot' || product === 'single_job') {
    const status = forceStatus || (subscription.status === 'trialing' ? 'trialing' : subscription.status);
    await rpc('sync_second_job_slot_subscription', {
      p_employer_id: meta.employer_id,
      p_status: status,
      p_expires_at: stripePeriodEndUnix(subscription)
        ? new Date(stripePeriodEndUnix(subscription)*1000).toISOString()
        : null,
      p_payment_reference: null,
      p_amount_cents: 15000
    });
    return;
  }

  if (product !== 'job_plan') return;
  await upsertPlan({
    employerId: meta.employer_id,
    plan: meta.plan,
    billing: meta.billing || 'monthly',
    status: forceStatus || livePlanStatus(subscription),
    periodEnd: stripePeriodEndUnix(subscription),
    subscription
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end('Method not allowed');
  }

  try {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not configured.');
    if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not configured.');

    const buffer = await rawBody(req);
    verifyStripeSignature(buffer, req.headers['stripe-signature'], secret);
    const event = JSON.parse(buffer.toString('utf8'));

    switch (event.type) {
      case 'payment_intent.succeeded': {
        const intent=event.data.object;
        if(String(intent?.metadata?.product||'')==='weekly_slot' && intent.status==='succeeded' && String(intent?.metadata?.payment_flow||'')==='native'){
          await fulfillWeeklySlotPayment({
            employerId:String(intent.metadata.employer_id||''),
            reference:intent.id,
            amount:Number(intent.amount_received||intent.amount||0)
          });
        }
        if(String(intent?.metadata?.product||'')==='plan_upgrade'){
          await fulfillCheckout({
            id:intent.id,status:'complete',payment_status:'paid',
            metadata:intent.metadata
          });
        }
        break;
      }
      case 'checkout.session.completed':
        if (['paid','no_payment_required'].includes(event.data.object.payment_status) || event.data.object.mode === 'subscription') {
          await fulfillCheckout(event.data.object,event.created);
        }
        break;

      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subscription = await livePlanSubscription(event.data.object.id);
        await fulfillSubscription(subscription);
        break;
      }

      case 'customer.subscription.deleted':
        await fulfillSubscription(event.data.object, 'canceled');
        break;

      case 'invoice.paid':
      case 'invoice.payment_failed':
      case 'invoice.payment_action_required': {
        const invoice = event.data.object;
        const subscriptionId = invoiceSubscriptionId(invoice);
        if (subscriptionId) {
          const subscription = await livePlanSubscription(subscriptionId);
          // Ignore an older invoice from a previous billing period: a late
          // failure must not revoke access after the latest invoice was paid.
          const currentInvoiceId = latestInvoiceId(subscription);
          if (invoice.id && currentInvoiceId && invoice.id !== currentInvoiceId) break;

          let status = livePlanStatus(subscription);
          if (event.type !== 'invoice.paid') {
            const latest = subscription.latest_invoice;
            const latestPaid = latest && typeof latest === 'object' && latest.status === 'paid';
            if (!latestPaid && ['active', 'trialing'].includes(status)) status = 'past_due';
          }
          await fulfillSubscription(subscription, status);
          // ALYGNN_NOTIFICATION_APP_ONLY_INVOICE_V1
          // In-app billing notifications are restricted to purchases started
          // from Alygnn's Capacitor app. Website billing is unchanged.
          // Run only after verified Stripe fulfillment and ignore notice errors.
          if (String(subscription?.metadata?.source || '').trim().toLowerCase() === 'capacitor_app') {
            try {
              const employerId = String(subscription?.metadata?.employer_id || '').trim();
              if (employerId && event.id) {
                await rpc('alygnn_notify_stripe_receipt', {
                  p_event_id: event.id,
                  p_employer_id: employerId,
                  p_kind: event.type
                });
              }
            } catch (notificationError) {
              console.warn('Alygnn app billing notification unavailable:',
                String(notificationError?.message || 'Unexpected error').slice(0, 120));
            }
          }
        }
        break;
      }

      default:
        break;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ received: true }));
  } catch (error) {
    console.error('Alygnn Stripe webhook error:', error);
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: error?.message || 'Webhook failed.' }));
  }
};

// If this route is hosted through a framework that auto-parses request bodies,
// disable body parsing. In Next.js this export/config must be translated to the
// framework's expected form. Plain Vercel Node Functions generally expose the raw stream.
module.exports.config = { api: { bodyParser: false } };
