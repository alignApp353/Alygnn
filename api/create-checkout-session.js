// Vercel Node Function: /api/create-checkout-session
// Alygnn checkout + subscription management in ONE Serverless Function.
// This combined route avoids adding /api/manage-subscription on Vercel Hobby.

const STRIPE_API = 'https://api.stripe.com/v1';

// Real Stripe Prices created in Alygnn's Product Catalog on 2026-09-10.
// Price IDs are not secrets. Environment variables can override these defaults
// later without changing the app/backend code.
const PRICE_IDS = {
  launch_monthly: process.env.STRIPE_PRICE_LAUNCH_MONTHLY || 'price_1UACGoRvnGY3BeGX4Dnlv9ZP',
  launch_quarterly: process.env.STRIPE_PRICE_LAUNCH_QUARTERLY || 'price_1UEJGJRvnGY3BeGX9yK3XL2i',
  growth_monthly: process.env.STRIPE_PRICE_GROWTH_MONTHLY || 'price_1UEJI7RvnGY3BeGXXDSX5rqM',
  growth_quarterly: process.env.STRIPE_PRICE_GROWTH_QUARTERLY || 'price_1UEJJIRvnGY3BeGXPIAyRF2z',
  scale_monthly: process.env.STRIPE_PRICE_SCALE_MONTHLY || 'price_1UEJK6RvnGY3BeGXKfZEsIIk',
  scale_quarterly: process.env.STRIPE_PRICE_SCALE_QUARTERLY || 'price_1UEJMSRvnGY3BeGXEwCM1bmu',
  second_job_slot_monthly: process.env.STRIPE_PRICE_SECOND_JOB_SLOT_MONTHLY || 'price_1UEJOORvnGY3BeGXLx2mlXVv',
  weekly_job_slot: process.env.STRIPE_PRICE_WEEKLY_JOB_SLOT || 'price_1UEJUgRvnGY3BeGXLd6LyDlp',
  job_boost_day: process.env.STRIPE_PRICE_JOB_BOOST_DAY || 'price_1UEJVyRvnGY3BeGXTe3FSe0T',
  launch_team_seat: process.env.STRIPE_PRICE_LAUNCH_TEAM_SEAT || 'price_1UEJX3RvnGY3BeGXVtlptGHa',
  growth_team_seat: process.env.STRIPE_PRICE_GROWTH_TEAM_SEAT || 'price_1UEJXmRvnGY3BeGX2ZKnAUiB',
  scale_team_seat: process.env.STRIPE_PRICE_SCALE_TEAM_SEAT || 'price_1UEJYDRvnGY3BeGX3mgVEjdN',

  // Fixed one-time upgrade-difference Prices. These are charged through Stripe
  // Checkout first; only after checkout.session.completed does the webhook swap
  // the existing recurring subscription to the destination plan Price.
  upgrade_launch_growth_monthly: process.env.STRIPE_PRICE_UPGRADE_LAUNCH_GROWTH_MONTHLY || 'price_1UEK5lRvnGY3BeGXzVZONdkt',
  upgrade_growth_scale_monthly: process.env.STRIPE_PRICE_UPGRADE_GROWTH_SCALE_MONTHLY || 'price_1UEK8QRvnGY3BeGXdXSvcpSS',
  upgrade_launch_scale_monthly: process.env.STRIPE_PRICE_UPGRADE_LAUNCH_SCALE_MONTHLY || 'price_1UEKA8RvnGY3BeGX6VzTZoKp',
  upgrade_launch_growth_quarterly: process.env.STRIPE_PRICE_UPGRADE_LAUNCH_GROWTH_QUARTERLY || 'price_1UEKC3RvnGY3BeGX2c5xyzTO',
  upgrade_growth_scale_quarterly: process.env.STRIPE_PRICE_UPGRADE_GROWTH_SCALE_QUARTERLY || 'price_1UEKCsRvnGY3BeGX0kG04aVd',
  upgrade_launch_scale_quarterly: process.env.STRIPE_PRICE_UPGRADE_LAUNCH_SCALE_QUARTERLY || 'price_1UEKDnRvnGY3BeGXgUiBR0hY'
};

const CHECKOUT_CATALOG = {
  monthly: {
    launch: { name: 'Alygnn Launch', cents: 29900, slots: 3, mode: 'subscription', priceId: PRICE_IDS.launch_monthly },
    growth: { name: 'Alygnn Growth', cents: 44900, slots: 5, mode: 'subscription', priceId: PRICE_IDS.growth_monthly },
    scale:  { name: 'Alygnn Scale',  cents: 64900, slots: 8, mode: 'subscription', priceId: PRICE_IDS.scale_monthly }
  },
  quarterly: {
    launch: { name: 'Alygnn Launch — 3 months', cents: 75000, slots: 3, mode: 'subscription', priceId: PRICE_IDS.launch_quarterly },
    growth: { name: 'Alygnn Growth — 3 months', cents: 114000, slots: 5, mode: 'subscription', priceId: PRICE_IDS.growth_quarterly },
    scale:  { name: 'Alygnn Scale — 3 months',  cents: 170000, slots: 8, mode: 'subscription', priceId: PRICE_IDS.scale_quarterly }
  },
  weekly: {
    weekly_slot: { name: 'Alygnn Weekly Job Slot — 7 days', cents: 9900, slots: 1, mode: 'payment', priceId: PRICE_IDS.weekly_job_slot }
  }
};

function cors(res) {
  // Authorization is Bearer-token based, not cookie based, so wildcard origin is
  // appropriate for the local Capacitor WebView + alygnn.com.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
}

function send(res, status, payload) {
  cors(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  try { return JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body)); }
  catch (_) { return {}; }
}

function bearer(req) {
  const value = String(req.headers.authorization || '');
  return value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : '';
}

function allowedReturnUrl(value, fallback) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol === 'https:' && (url.hostname === 'alygnn.com' || url.hostname.endsWith('.alygnn.com'))) {
      return url.toString();
    }
  } catch (_) {}
  return fallback;
}

async function supabaseUser(token) {
  const base = process.env.SUPABASE_URL || 'https://auth.alygnn.com';
  const anon = process.env.SUPABASE_ANON_KEY;
  if (!anon) throw new Error('SUPABASE_ANON_KEY is not configured.');

  const response = await fetch(base.replace(/\/$/, '') + '/auth/v1/user', {
    headers: { apikey: anon, Authorization: 'Bearer ' + token }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.id) throw new Error('Invalid employer session.');
  return data;
}

async function verifyOwnedActiveJob(token, userId, jobId) {
  const base = process.env.SUPABASE_URL || 'https://auth.alygnn.com';
  const anon = process.env.SUPABASE_ANON_KEY;
  const url = new URL(base.replace(/\/$/, '') + '/rest/v1/jobs');
  url.searchParams.set('id', 'eq.' + jobId);
  url.searchParams.set('employer_id', 'eq.' + userId);
  url.searchParams.set('select', 'id,status');
  url.searchParams.set('limit', '1');

  const response = await fetch(url, {
    headers: { apikey: anon, Authorization: 'Bearer ' + token }
  });
  const rows = await response.json().catch(() => []);
  if (!response.ok || !Array.isArray(rows) || !rows[0]) throw new Error('The selected job could not be verified.');
  if (String(rows[0].status || '').toLowerCase() !== 'active') throw new Error('Only active jobs can be boosted.');
  return rows[0];
}


async function getEmployerPostingAccess(token) {
  const base=(process.env.SUPABASE_URL||'https://auth.alygnn.com').replace(/\/$/,'');
  const anon=process.env.SUPABASE_ANON_KEY;

  if(!anon) throw new Error('SUPABASE_ANON_KEY is not configured.');

  const response=await fetch(base+'/rest/v1/rpc/get_employer_posting_access',{
    method:'POST',
    headers:{
      apikey:anon,
      Authorization:'Bearer '+token,
      'Content-Type':'application/json'
    },
    body:'{}'
  });

  const data=await response.json().catch(()=>null);

  if(!response.ok){
    throw new Error(
      (data&&(data.message||data.error))||
      'Could not verify employer hiring capacity.'
    );
  }

  return data||{};
}

async function getMyTeamAccess(token) {
  const base=(process.env.SUPABASE_URL||'https://auth.alygnn.com').replace(/\/$/,'');
  const anon=process.env.SUPABASE_ANON_KEY;
  if(!anon) throw new Error('SUPABASE_ANON_KEY is not configured.');

  const response=await fetch(base+'/rest/v1/rpc/get_my_team_access',{
    method:'POST',
    headers:{
      apikey:anon,
      Authorization:'Bearer '+token,
      'Content-Type':'application/json'
    },
    body:'{}'
  });
  const data=await response.json().catch(()=>null);
  if(!response.ok){
    throw new Error((data&&(data.message||data.error))||'Could not verify team-seat access.');
  }
  return data||{};
}

function teamSeatPrice(plan){
  const key=String(plan||'').toLowerCase();
  if(key==='launch') return {priceId:PRICE_IDS.launch_team_seat,cents:9900};
  if(key==='growth') return {priceId:PRICE_IDS.growth_team_seat,cents:7500};
  if(key==='scale') return {priceId:PRICE_IDS.scale_team_seat,cents:5000};
  return null;
}

function additionalSlotEligible(access) {
  // The $150/month Second Job Slot is FREE-ACCOUNT ONLY and can exist only once.
  // The database RPC is the source of truth so direct checkout URLs cannot bypass it.
  return access?.second_slot_eligible === true &&
    access?.active_paid_plan !== true &&
    Number(access?.addon_slot_count || 0) < 1;
}

function fixedUpgradePrice(currentPlan,targetPlan,billing){
  const current=String(currentPlan||'').toLowerCase();
  const target=String(targetPlan||'').toLowerCase();
  const period=String(billing||'').toLowerCase();
  const key=`${period}:${current}->${target}`;
  return {
    'monthly:launch->growth':{priceId:PRICE_IDS.upgrade_launch_growth_monthly,cents:15000},
    'monthly:growth->scale':{priceId:PRICE_IDS.upgrade_growth_scale_monthly,cents:20000},
    'monthly:launch->scale':{priceId:PRICE_IDS.upgrade_launch_scale_monthly,cents:35000},
    'quarterly:launch->growth':{priceId:PRICE_IDS.upgrade_launch_growth_quarterly,cents:39000},
    'quarterly:growth->scale':{priceId:PRICE_IDS.upgrade_growth_scale_quarterly,cents:56000},
    'quarterly:launch->scale':{priceId:PRICE_IDS.upgrade_launch_scale_quarterly,cents:95000}
  }[key]||null;
}

async function stripeCreateCheckout(params, extraHeaders = {}) {
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) throw new Error('STRIPE_SECRET_KEY is not configured.');

  // Generate official post-purchase Stripe invoices for iOS hosted one-time
  // weekly slots and plan upgrades. Leave other platforms and recurring billing alone.
  if (params.mode === 'payment' && params['metadata[source]'] === 'ios_external_browser' &&
      ['weekly_slot', 'plan_upgrade'].includes(params['metadata[product]'])) {
    params = { ...params, 'invoice_creation[enabled]': 'true' };
    // Stripe requires a Customer for invoice creation. Reuse the existing
    // customer on upgrades; otherwise let Checkout create one if necessary.
    if (!params.customer) params.customer_creation = 'always';
    params['invoice_creation[invoice_data][metadata][employer_id]'] = params['metadata[employer_id]'];
    params['invoice_creation[invoice_data][metadata][product]'] = params['metadata[product]'];
  }

  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    body.append(key, String(value));
  }

  const response = await fetch(STRIPE_API + '/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + secret,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...extraHeaders
    },
    body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.url) {
    throw new Error(data?.error?.message || 'Stripe could not create the checkout session.');
  }
  return data;
}


// Native mobile PaymentSheet support. Website checkout continues to use
// Stripe Checkout; Capacitor can request a client secret instead so payment
// stays inside Alygnn on iOS/Android.
const STRIPE_NATIVE_API_VERSION='2025-11-17.clover';
// Use the actual Stripe Product's tax category for every one-time native payment.
// Different products (especially upgrade Prices) can have different tax codes.
// Hosted Checkout and subscriptions already use those Stripe Product settings.
async function nativeStripeProductForPrice(priceId){
  if(!priceId)throw new Error('A Stripe Price is required to calculate tax.');
  const price=await stripeNativeRequest('GET',
    'prices/'+encodeURIComponent(priceId),{'expand[]':'product'});
  const product=typeof price?.product==='string'?price.product:price?.product?.id;
  if(!product)throw new Error('Stripe Price is missing its Product tax classification.');
  if(String(price?.currency||'').toLowerCase()!=='usd'){
    throw new Error('This Alygnn payment Price is not configured in USD.');
  }
  const behavior=String(price?.tax_behavior||'').toLowerCase();
  return {product, taxBehavior:['inclusive','exclusive'].includes(behavior)?behavior:null};
}

async function stripeNativeRequest(method,path,params={},extraHeaders={}){
  const secret=process.env.STRIPE_SECRET_KEY;
  if(!secret)throw new Error('STRIPE_SECRET_KEY is not configured.');

  let url=STRIPE_API+'/'+String(path||'').replace(/^\//,'');
  const options={
    method,
    headers:{
      Authorization:'Bearer '+secret,
      'Stripe-Version':STRIPE_NATIVE_API_VERSION,
      ...extraHeaders
    }
  };

  if(method==='GET'){
    const u=new URL(url);
    Object.entries(params||{}).forEach(([key,value])=>{
      if(value===undefined||value===null||value==='')return;
      u.searchParams.append(key,String(value));
    });
    url=u.toString();
  }else{
    const body=new URLSearchParams();
    Object.entries(params||{}).forEach(([key,value])=>{
      if(value===undefined||value===null||value==='')return;
      body.append(key,String(value));
    });
    options.headers['Content-Type']='application/x-www-form-urlencoded';
    options.body=body;
  }

  const response=await fetch(url,options);
  const data=await response.json().catch(()=>({}));
  if(!response.ok){
    const error=new Error(data?.error?.message||'Stripe request failed.');
    error.status=response.status;
    error.stripe=data?.error||null;
    throw error;
  }
  return data;
}

function nativePaymentSheetRequested(input){
  return String(input?.payment_ui||'').toLowerCase()==='payment_sheet' ||
    input?.native_payment_sheet===true;
}

function normalizeBillingAddress(value){
  const input=value&&typeof value==='object'?value:{};
  const country=String(input.country||'').trim().toUpperCase();
  const postal=String(input.postal_code||input.postalCode||'').trim();
  const address={
    line1:String(input.line1||'').trim(),
    line2:String(input.line2||'').trim(),
    city:String(input.city||'').trim(),
    state:String(input.state||'').trim(),
    postal_code:postal,
    country
  };

  if(!/^[A-Z]{2}$/.test(country)){
    const error=new Error('Choose a valid billing country before payment.');
    error.status=400;
    throw error;
  }
  if(country==='US'&&!postal){
    const error=new Error('ZIP code is required for United States billing addresses.');
    error.status=400;
    throw error;
  }
  return address;
}

function customerAddressParams(address){
  const params={};
  for(const key of ['line1','line2','city','state','postal_code','country']){
    if(address?.[key])params[`address[${key}]`]=address[key];
  }
  return params;
}

async function findStripeCustomerForEmployer(employerId){
  const query=`metadata["employer_id"]:"${String(employerId).replace(/"/g,'')}"`;
  try{
    const result=await stripeNativeRequest('GET','customers/search',{query,limit:10});
    return (result?.data||[]).find(row=>!row?.deleted)||null;
  }catch(error){
    console.warn('Stripe customer search failed:',error?.message||error);
    return null;
  }
}

async function ensureNativeStripeCustomer({user,employerId,address,preferredCustomerId}){
  let customer=null;

  if(preferredCustomerId){
    try{
      customer=await stripeNativeRequest(
        'GET',
        'customers/'+encodeURIComponent(preferredCustomerId)
      );
    }catch(_error){}
  }

  if(!customer)customer=await findStripeCustomerForEmployer(employerId);

  const common={
    email:user?.email||undefined,
    'metadata[employer_id]':employerId,
    ...customerAddressParams(address)
  };

  if(customer?.id){
    customer=await stripeNativeRequest(
      'POST',
      'customers/'+encodeURIComponent(customer.id),
      common
    );
    return customer;
  }

  return await stripeNativeRequest('POST','customers',common);
}

async function createNativeTaxCalculation({customerId,cents,reference,priceId}){
  // Match hosted Stripe Checkout by reading the *selected Price's* Product.
  // Stripe applies the product's real tax code, not a single hard-coded code
  // for every plan difference, boost, seat, or weekly slot.
  const price=await nativeStripeProductForPrice(priceId);
  const params={
    currency:'usd',
    customer:customerId,
    'line_items[0][amount]':cents,
    'line_items[0][reference]':String(reference||'alygnn-payment'),
    'line_items[0][product]':price.product
  };
  if(price.taxBehavior)params['line_items[0][tax_behavior]']=price.taxBehavior;
  const calculation=await stripeNativeRequest('POST','tax/calculations',params);

  if(!calculation?.id||!Number.isFinite(Number(calculation?.amount_total))){
    throw new Error('Stripe Tax could not calculate this payment.');
  }
  return calculation;
}

async function createNativePaymentIntent({
  user,
  employerId,
  customerId,
  cents,
  priceId,
  name,
  metadata,
  requestId,
  savePaymentMethod=false
}){
  // Calculate applicable tax for every native one-time payment using
  // the selected Stripe Price's product tax code and customer billing address.
  const tax = await createNativeTaxCalculation({
    customerId,
    cents,
    priceId,
    reference:`alygnn:${requestId||Date.now()}`
  });
  const params={
    amount:Number(tax.amount_total),
    currency:'usd',
    customer:customerId,
    description:name,
    receipt_email:user?.email||undefined,
    'automatic_payment_methods[enabled]':'true',
    ...(savePaymentMethod ? {setup_future_usage:'off_session'} : {})
  };
  params['hooks[inputs][tax][calculation]']=tax.id;

  Object.entries(metadata||{}).forEach(([key,value])=>{
    if(value===undefined||value===null||value==='')return;
    params[`metadata[${key}]`]=value;
  });

  const headers={};
  if(requestId)headers['Idempotency-Key']='alygnn-pi-'+String(requestId).slice(0,180);

  const intent=await stripeNativeRequest('POST','payment_intents',params,headers);
  if(!intent?.client_secret)throw new Error('Stripe did not return a PaymentSheet client secret.');

  const subtotal=Number(cents)||0;
  const total=Number(tax.amount_total);
  const taxCents=Number(tax.tax_amount_exclusive||0);
  const includedTaxCents=Number(tax.tax_amount_inclusive||0);
  if(![total,taxCents,includedTaxCents].every(Number.isSafeInteger)||
     total<0||taxCents<0||includedTaxCents<0){
    throw new Error('Stripe returned an invalid payment amount. Payment was not prepared.');
  }

  return{
    payment_sheet:true,
    client_secret:intent.client_secret,
    payment_intent_id:intent.id,
    customer_id:customerId,
    amount_subtotal_cents:subtotal,
    tax_cents:taxCents,
    tax_included_cents:includedTaxCents,
    discount_cents:0,
    amount_total_cents:total,
    currency:'usd'
  };
}

async function createNativeSubscription({
  employerId,
  customerId,
  priceId,
  quantity,
  metadata,
  requestId,
  promotionCodeId
}){
  const params={
    customer:customerId,
    'items[0][price]':priceId,
    'items[0][quantity]':quantity||1,
    payment_behavior:'default_incomplete',
    collection_method:'charge_automatically',
    'payment_settings[save_default_payment_method]':'on_subscription',
    'automatic_tax[enabled]':'true',
    'expand[]':'latest_invoice.confirmation_secret'
  };

  if(promotionCodeId){
    params['discounts[0][promotion_code]']=promotionCodeId;
  }

  Object.entries(metadata||{}).forEach(([key,value])=>{
    if(value===undefined||value===null||value==='')return;
    params[`metadata[${key}]`]=value;
  });

  const headers={};
  if(requestId)headers['Idempotency-Key']='alygnn-sub-'+String(requestId).slice(0,178);

  const subscription=await stripeNativeRequest('POST','subscriptions',params,headers);
  const invoice=subscription?.latest_invoice||{};
  const clientSecret=invoice?.confirmation_secret?.client_secret||null;
  const status=String(subscription?.status||'').toLowerCase();

  if(!clientSecret&&!['active','trialing'].includes(status)){
    throw new Error('Stripe could not prepare the subscription payment sheet.');
  }

  const subtotal=Number(invoice?.subtotal||0);
  const total=Number(invoice?.total ?? subtotal);
  const discounts=(invoice?.total_discount_amounts||[])
    .reduce((sum,row)=>sum+Number(row?.amount||0),0);
  // Read actual invoice taxes instead of calculating total - subtotal:
  // discounts make that subtraction incorrect for promotional purchases.
  const taxes=Array.isArray(invoice?.total_taxes)?invoice.total_taxes:
    (Array.isArray(invoice?.total_tax_amounts)?invoice.total_tax_amounts:[]);
  const exclusiveTax=taxes.reduce((sum,row)=>
    sum+(String(row?.tax_behavior||'exclusive')==='inclusive'?0:Number(row?.amount||0)),0);
  const includedTax=taxes.reduce((sum,row)=>
    sum+(String(row?.tax_behavior||'exclusive')==='inclusive'?Number(row?.amount||0):0),0);
  if(![subtotal,total,discounts,exclusiveTax,includedTax].every(
    value=>Number.isSafeInteger(value)&&value>=0)){
    throw new Error('Stripe returned an invalid subscription tax total.');
  }

  return{
    payment_sheet:true,
    client_secret:clientSecret,
    subscription_id:subscription?.id||null,
    customer_id:customerId,
    already_paid:!clientSecret&&['active','trialing'].includes(status),
    amount_subtotal_cents:subtotal,
    tax_cents:exclusiveTax,
    tax_included_cents:includedTax,
    discount_cents:discounts,
    amount_total_cents:total,
    currency:String(invoice?.currency||'usd').toLowerCase()
  };
}

async function createNativePaymentSheetCheckout({
  user,
  employerId,
  input,
  mode,
  priceId,
  quantity,
  cents,
  name,
  metadata,
  preferredCustomerId,
  promotionCodeId
}){
  const publishableKey=process.env.STRIPE_PUBLISHABLE_KEY;
  if(!publishableKey)throw new Error('STRIPE_PUBLISHABLE_KEY is not configured.');

  const address=normalizeBillingAddress(input?.billing_address);
  const customer=await ensureNativeStripeCustomer({
    user,
    employerId,
    address,
    preferredCustomerId
  });

  const requestId=String(input?.checkout_request_id||'').trim();
  const result=mode==='subscription'
    ?await createNativeSubscription({
        employerId,
        customerId:customer.id,
        priceId,
        quantity,
        metadata,
        requestId,
        promotionCodeId
      })
    :await createNativePaymentIntent({
        user,
        employerId,
        customerId:customer.id,
        cents,
        priceId,
        name,
        metadata,
        requestId,
        savePaymentMethod:input?.save_payment_method===true
      });

  return{
    ...result,
    publishable_key:publishableKey,
    billing_address:address
  };
}


const MANAGE_CATALOG={
  monthly:{
    launch:{name:'Alygnn Launch',cents:29900,slots:3,rank:1,interval:'month',intervalCount:1,priceId:PRICE_IDS.launch_monthly},
    growth:{name:'Alygnn Growth',cents:44900,slots:5,rank:2,interval:'month',intervalCount:1,priceId:PRICE_IDS.growth_monthly},
    scale:{name:'Alygnn Scale',cents:64900,slots:8,rank:3,interval:'month',intervalCount:1,priceId:PRICE_IDS.scale_monthly}
  },
  quarterly:{
    launch:{name:'Alygnn Launch — 3 months',cents:75000,slots:3,rank:1,interval:'month',intervalCount:3,priceId:PRICE_IDS.launch_quarterly},
    growth:{name:'Alygnn Growth — 3 months',cents:114000,slots:5,rank:2,interval:'month',intervalCount:3,priceId:PRICE_IDS.growth_quarterly},
    scale:{name:'Alygnn Scale — 3 months',cents:170000,slots:8,rank:3,interval:'month',intervalCount:3,priceId:PRICE_IDS.scale_quarterly}
  }
};

function manageCors(res){
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type');
}
function manageSend(res,status,payload){
  manageCors(res);res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(payload));
}
function manageBody(req){
  if(!req.body)return {};
  if(typeof req.body==='object'&&!Buffer.isBuffer(req.body))return req.body;
  try{return JSON.parse(Buffer.isBuffer(req.body)?req.body.toString('utf8'):String(req.body));}catch(_){return {};}
}
function manageBearer(req){const v=String(req.headers.authorization||'');return v.toLowerCase().startsWith('bearer ')?v.slice(7).trim():'';}
function manageBase(){return (process.env.SUPABASE_URL||'https://auth.alygnn.com').replace(/\/$/,'');}
function manageServiceHeaders(extra={}){
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key)throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
  return {apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',...extra};
}
async function manageCurrentUser(token){
  const anon=process.env.SUPABASE_ANON_KEY;
  if(!anon)throw new Error('SUPABASE_ANON_KEY is not configured.');
  const r=await fetch(manageBase()+'/auth/v1/user',{headers:{apikey:anon,Authorization:'Bearer '+token}});
  const data=await r.json().catch(()=>({}));
  if(!r.ok||!data?.id){const e=new Error('Invalid employer session.');e.status=401;throw e;}
  return data;
}
async function getEntitlement(employerId){
  const url=new URL(manageBase()+'/rest/v1/employer_entitlements');
  url.searchParams.set('employer_id','eq.'+employerId);
  url.searchParams.set('select','*');
  url.searchParams.set('limit','1');
  const r=await fetch(url,{headers:manageServiceHeaders()});
  const rows=await r.json().catch(()=>[]);
  if(!r.ok)throw new Error(rows?.message||'Could not load billing entitlement.');
  return Array.isArray(rows)?(rows[0]||{}):{};
}
async function patchEntitlement(employerId,patch){
  const url=new URL(manageBase()+'/rest/v1/employer_entitlements');
  url.searchParams.set('employer_id','eq.'+employerId);
  const r=await fetch(url,{
    method:'PATCH',
    headers:manageServiceHeaders({Prefer:'return=minimal'}),
    body:JSON.stringify({...patch,plan_change_updated_at:new Date().toISOString(),updated_at:new Date().toISOString()})
  });
  if(!r.ok)throw new Error('Could not save billing state: '+await r.text());
}
function exactPlan(ent){
  const exact=String(ent?.test_plan||'').toLowerCase();
  if(['launch','growth','scale'].includes(exact))return exact;
  const legacy=String(ent?.plan||'').toLowerCase();
  if(legacy==='business')return 'launch';
  if(legacy==='enterprise')return Number(ent?.slot_limit||0)>=8?'scale':'growth';
  return ['launch','growth','scale'].includes(legacy)?legacy:'free';
}
function billingPeriod(ent){
  const billing=String(ent?.billing_period||'').toLowerCase();
  return ['monthly','quarterly'].includes(billing)?billing:billing||'free';
}
function recurringPlan(ent){
  const billing=billingPeriod(ent);
  const plan=exactPlan(ent);
  return MANAGE_CATALOG[billing]?.[plan]||null;
}
function entitlementLooksActive(ent){
  const status=String(ent?.subscription_status||'').toLowerCase();
  const end=ent?.current_period_end?new Date(ent.current_period_end).getTime():Infinity;
  if(status==='past_due') return !!recurringPlan(ent);
  return ['active','trialing'].includes(status)&&!!recurringPlan(ent)&&end>Date.now();
}
function shouldResolveSubscription(ent){
  const stored=String(ent?.stripe_plan_subscription_id||'').trim();
  if(stored) return true;

  // Developer test plans are real Supabase entitlements but intentionally have
  // no Stripe subscription. Do not make a Stripe request just to display them.
  if(ent?.test_mode===true) return false;

  const status=String(ent?.subscription_status||'').toLowerCase();
  return ['active','trialing','past_due'].includes(status)&&!!recurringPlan(ent);
}
function stripePeriodEndUnix(sub){
  const value=Number(sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end);
  return Number.isFinite(value)&&value>0?value:null;
}
function subscriptionIsActive(sub){
  if(!sub)return false;
  const status=String(sub.status||'').toLowerCase();
  const end=stripePeriodEndUnix(sub)?stripePeriodEndUnix(sub)*1000:Infinity;
  if(status==='past_due') return true;
  return ['active','trialing'].includes(status)&&end>Date.now();
}
function subscriptionPlan(ent,sub){
  const fromStripe=String(sub?.metadata?.plan||'').toLowerCase();
  return ['launch','growth','scale'].includes(fromStripe)?fromStripe:exactPlan(ent);
}
function subscriptionBilling(ent,sub){
  const fromStripe=String(sub?.metadata?.billing||'').toLowerCase();
  return ['monthly','quarterly'].includes(fromStripe)?fromStripe:billingPeriod(ent);
}

async function manageStripe(method,path,params){
  const secret=process.env.STRIPE_SECRET_KEY;
  if(!secret)throw new Error('STRIPE_SECRET_KEY is not configured.');
  let url=STRIPE_API+'/'+String(path).replace(/^\//,'');
  const options={method,headers:{Authorization:'Bearer '+secret}};
  if(method==='GET'){
    const u=new URL(url);
    Object.entries(params||{}).forEach(([k,v])=>{if(v!==undefined&&v!==null&&v!=='')u.searchParams.append(k,String(v));});
    url=u.toString();
  }else{
    const form=new URLSearchParams();
    Object.entries(params||{}).forEach(([k,v])=>{if(v!==undefined&&v!==null&&v!=='')form.append(k,String(v));});
    options.headers['Content-Type']='application/x-www-form-urlencoded';
    options.body=form;
  }
  const r=await fetch(url,options);
  const data=await r.json().catch(()=>({}));
  if(!r.ok){const err=new Error(data?.error?.message||'Stripe request failed.');err.status=r.status;err.stripe=data?.error||null;throw err;}
  return data;
}


// Verify a completed team-seat Checkout directly with Stripe, then reconcile
// the existing Supabase entitlement. Safe to repeat for the same subscription.
async function syncCompletedTeamSeatCheckout(user,sessionId){
  const id=String(sessionId||'').trim();
  if(!/^cs_[A-Za-z0-9_]+$/.test(id)){
    const error=new Error('A valid Stripe Checkout Session ID is required.');error.status=400;throw error;
  }
  const checkout=await manageStripe('GET','checkout/sessions/'+encodeURIComponent(id));
  const meta=checkout.metadata||{};
  if(String(meta.employer_id||'')!==String(user.id)){
    const error=new Error('This checkout does not belong to the signed-in employer.');error.status=403;throw error;
  }
  if(meta.product!=='team_seat'||checkout.mode!=='subscription'){
    const error=new Error('This is not an Alygnn team-seat subscription checkout.');error.status=400;throw error;
  }
  if(checkout.status!=='complete'||!checkout.subscription){
    const error=new Error('Stripe has not completed this team-seat checkout.');error.status=409;throw error;
  }
  const sub=await manageStripe('GET','subscriptions/'+encodeURIComponent(checkout.subscription),{'expand[]':'items.data.price'});
  const status=String(sub.status||'').toLowerCase();
  const item=sub.items?.data?.[0];
  const actualPrice=typeof item?.price==='string'?item.price:item?.price?.id;
  const expectedPrice=teamSeatPrice(meta.plan)?.priceId;
  if(!expectedPrice||actualPrice!==expectedPrice||String(sub.metadata?.employer_id||'')!==String(user.id)||sub.metadata?.product!=='team_seat'){
    const error=new Error('The Stripe team-seat subscription does not match this employer and plan.');error.status=409;throw error;
  }
  if(!['active','trialing'].includes(status)){
    const error=new Error('Team-seat subscription is not active yet.');error.status=409;throw error;
  }
  const response=await fetch(manageBase()+'/rest/v1/rpc/sync_team_seat_subscription',{
    method:'POST',headers:manageServiceHeaders(),
    body:JSON.stringify({
      p_employer_id:user.id,p_stripe_subscription_id:sub.id,p_status:status,
      p_expires_at:stripePeriodEndUnix(sub)?new Date(stripePeriodEndUnix(sub)*1000).toISOString():null,
      p_payment_reference:checkout.id,
      p_amount_cents:Number(item.price?.unit_amount ?? meta.unit_amount_cents ?? 0)
    })
  });
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(data?.message||data?.error||'Could not sync team-seat subscription in Supabase.');
  return {synced:true,team_seat:true,subscription_status:status};
}

async function resolvePromotionCode(code){
  const normalized=String(code||'').trim().toUpperCase();
  if(!normalized)return null;

  const result=await manageStripe(
    'GET',
    'promotion_codes',
    {
      code:normalized,
      active:'true',
      limit:1,
      'expand[]':'data.coupon'
    }
  );

  const promotion=(result?.data||[])[0]||null;
  if(!promotion||promotion.active!==true)return null;

  let coupon=
    promotion.coupon ||
    promotion.promotion?.coupon ||
    null;

  if(typeof coupon==='string'){
    coupon=await manageStripe(
      'GET',
      'coupons/'+encodeURIComponent(coupon)
    );
  }

  if(coupon?.valid===false)return null;

  return{promotion,coupon};
}

function promotionSummary(resolved){
  const coupon=resolved?.coupon||{};
  return{
    id:resolved?.promotion?.id||null,
    code:resolved?.promotion?.code||null,
    percent_off:coupon?.percent_off==null?null:Number(coupon.percent_off),
    amount_off_cents:coupon?.amount_off==null?null:Number(coupon.amount_off),
    currency:coupon?.currency||null
  };
}

async function ensureRecurringPrice(plan,billing){
  const p=MANAGE_CATALOG[billing]?.[plan];
  if(!p?.priceId)throw new Error('Unknown recurring plan or Stripe Price ID.');
  return p.priceId;
}

async function searchPlanSubscription(employerId){
  const q=`metadata[\"employer_id\"]:\"${employerId}\" AND metadata[\"product\"]:\"job_plan\"`;
  const found=await manageStripe('GET','subscriptions/search',{query:q,limit:20});
  const rows=(found?.data||[]).filter(s=>!['canceled','incomplete_expired'].includes(String(s.status||'')));
  rows.sort((a,b)=>(b.created||0)-(a.created||0));
  return rows[0]||null;
}
async function resolveSubscription(employerId,ent){
  let sub=null;
  const stored=String(ent?.stripe_plan_subscription_id||'').trim();
  if(stored){try{sub=await manageStripe('GET','subscriptions/'+encodeURIComponent(stored));}catch(_){} }
  if(!sub)sub=await searchPlanSubscription(employerId);
  if(sub){
    const customerId=typeof sub.customer==='string'?sub.customer:sub.customer?.id||null;
    const scheduleId=typeof sub.schedule==='string'?sub.schedule:sub.schedule?.id||null;
    const patch={};
    if(ent?.stripe_plan_subscription_id!==sub.id)patch.stripe_plan_subscription_id=sub.id;
    if(ent?.stripe_plan_customer_id!==customerId)patch.stripe_plan_customer_id=customerId;
    // Do not discard the historical schedule ID before reconciliation can verify it.
    if(scheduleId&&ent?.stripe_plan_schedule_id!==scheduleId)patch.stripe_plan_schedule_id=scheduleId;
    if(Object.keys(patch).length)await patchEntitlement(employerId,patch);
  }
  return sub;
}
// Read the actual future phase of an attached Stripe plan schedule.
// Never create, release or modify a schedule while reading billing status.
function pendingFromStripeSchedule(schedule,sub,now=Math.floor(Date.now()/1000)){
  if(!schedule||!['active','not_started'].includes(schedule.status))return null;
  const attached=typeof schedule.subscription==='string'?schedule.subscription:schedule.subscription?.id;
  if(attached!==sub?.id)return null;
  const currentEnd=stripePeriodEndUnix(sub);
  if(!currentEnd)return null;
  const next=(schedule.phases||[]).filter(p=>Number(p.start_date)>now)
    .sort((a,b)=>a.start_date-b.start_date)[0];
  if(!next||Number(next.start_date)!==currentEnd||next.items?.length!==1)return null;
  const price=typeof next.items[0].price==='string'?next.items[0].price:next.items[0].price?.id;
  for(const [billing,plans] of Object.entries(MANAGE_CATALOG)){
    for(const [plan,entry] of Object.entries(plans)){
      if(price!==entry.priceId)continue;
      if(plan===subscriptionPlan({},sub)&&billing===subscriptionBilling({},sub))return null;
      return {pending_plan:plan,pending_billing_period:billing,
        pending_plan_effective_at:new Date(Number(next.start_date)*1000).toISOString()};
    }
  }
  return null;
}
async function readStripePendingPlan(ent,sub,employerId,canPersist=false){
  const report=(reason,state='unverified',extra={})=>{
    console.info('Alygnn billing sync v2:',reason,{owner:!!canPersist,linked:!!sub&&ent?.stripe_plan_subscription_id===sub.id,has_schedule:!!sub?.schedule,has_pending:!!ent?.pending_plan,...extra});
    return {...ent,pending_change_state:state};
  };
  if(!sub||!['active','trialing'].includes(sub.status)||!subscriptionIsActive(sub)||sub.metadata?.employer_id!==employerId||
     ent?.stripe_plan_subscription_id!==sub.id||ent?.test_mode===true)return report('subscription_not_verified');
  const current=MANAGE_CATALOG[subscriptionBilling(ent,sub)]?.[subscriptionPlan(ent,sub)];
  const item=sub.items?.data?.[0];
  const price=typeof item?.price==='string'?item.price:item?.price?.id;
  const end=stripePeriodEndUnix(sub);
  if(!current||price!==current.priceId||sub.items?.data?.length!==1||Number(item.quantity||1)!==1||!end||sub.metadata?.product!=='job_plan')return report('current_price_or_period_not_verified');
  const id=typeof sub.schedule==='string'?sub.schedule:sub.schedule?.id;
  const hasPending=!!(ent.pending_plan||ent.pending_billing_period||ent.pending_plan_effective_at||ent.stripe_plan_schedule_id);
  let patch={};
  if(Number(ent.plan_amount_cents)!==current.cents)patch.plan_amount_cents=current.cents;
  let state='none';
  if(id){
    const schedule=await manageStripe('GET','subscription_schedules/'+encodeURIComponent(id));
    const pending=pendingFromStripeSchedule(schedule,sub);
    if(!pending)return report('attached_schedule_not_verified','unverified',{schedule_status:schedule?.status||'unknown'});
    state='scheduled';
    const confirmed={...pending,stripe_plan_schedule_id:id};
    for(const [key,value] of Object.entries(confirmed)){
      const same=key==='pending_plan_effective_at'?Date.parse(ent[key])===Date.parse(value):ent[key]===value;
      if(!same)patch[key]=value;
    }
  }else if(sub.pending_update||sub.cancel_at_period_end||sub.cancel_at){
    // Never erase an outstanding payment or cancellation.
    return report('pending_payment_or_cancellation');
  }else if(hasPending){
    const target=String(ent.pending_plan||'').toLowerCase();
    const targetBilling=String(ent.pending_billing_period||'').toLowerCase();
    const renewalShaped=!!MANAGE_CATALOG[targetBilling]?.[target]&&
      (Date.parse(ent.pending_plan_effective_at)===end*1000||Date.parse(ent.pending_plan_effective_at)===Date.parse(ent.current_period_end));
    let verifiedRemoved=false;
    if(ent.stripe_plan_schedule_id){
      const previous=await manageStripe('GET','subscription_schedules/'+encodeURIComponent(ent.stripe_plan_schedule_id));
      const linked=typeof previous.released_subscription==='string'?previous.released_subscription:previous.released_subscription?.id;
      // A released schedule must belong to this exact subscription. Other terminal
      // statuses are not sufficient evidence by themselves.
      verifiedRemoved=previous.status==='released'&&linked===sub.id;
      if(!verifiedRemoved)return report('old_schedule_not_verified','unverified',{schedule_status:previous?.status||'unknown'});
    }
    if(!verifiedRemoved&&!renewalShaped)return report('pending_fields_not_renewal_shaped');
    patch={...patch,pending_plan:null,pending_billing_period:null,pending_plan_effective_at:null,stripe_plan_schedule_id:null};
  }
  if(!Object.keys(patch).length)return report('already_synchronized',state);
  if(!canPersist)return {...ent,...patch,pending_change_state:state};
  // Recheck the current Stripe subscription before changing the database; no
  // Stripe writes, payment creation, cancellations, or entitlement grants here.
  const fresh=await manageStripe('GET','subscriptions/'+encodeURIComponent(sub.id));
  const freshPrice=fresh.items?.data?.[0]?.price;
  const freshSchedule=typeof fresh.schedule==='string'?fresh.schedule:fresh.schedule?.id;
  if(fresh.metadata?.employer_id!==employerId||fresh.metadata?.product!=='job_plan'||freshSchedule!==id||fresh.pending_update||fresh.cancel_at||fresh.cancel_at_period_end||
     !['active','trialing'].includes(fresh.status)||!subscriptionIsActive(fresh)||stripePeriodEndUnix(fresh)!==end||fresh.items?.data?.length!==1||
     (typeof freshPrice==='string'?freshPrice:freshPrice?.id)!==price)return report('stripe_changed_during_verification');
  if(id){
    const latest=await manageStripe('GET','subscription_schedules/'+encodeURIComponent(id));
    const pending=pendingFromStripeSchedule(latest,fresh);
    if(!pending||pending.pending_plan!==(patch.pending_plan??ent.pending_plan)||pending.pending_billing_period!==(patch.pending_billing_period??ent.pending_billing_period)||
       Date.parse(pending.pending_plan_effective_at)!==Date.parse(patch.pending_plan_effective_at??ent.pending_plan_effective_at))return report('schedule_changed_during_verification');
  }
  const url=new URL(manageBase()+'/rest/v1/employer_entitlements');
  for(const [key,value] of Object.entries({employer_id:employerId,stripe_plan_subscription_id:sub.id,pending_plan:ent.pending_plan,pending_billing_period:ent.pending_billing_period,pending_plan_effective_at:ent.pending_plan_effective_at,stripe_plan_schedule_id:ent.stripe_plan_schedule_id,plan_amount_cents:ent.plan_amount_cents,updated_at:ent.updated_at})){
    if(key==='updated_at'&&!value)return report('missing_database_revision');
    url.searchParams.set(key,value==null?'is.null':'eq.'+value);
  }
  const r=await fetch(url,{method:'PATCH',headers:manageServiceHeaders({Prefer:'return=representation'}),body:JSON.stringify({...patch,updated_at:new Date().toISOString(),plan_change_updated_at:new Date().toISOString()})});
  if(!r.ok)throw new Error('Could not reconcile verified Stripe billing fields (HTTP '+r.status+').');
  const rows=await r.json();
  if(!Array.isArray(rows)||rows.length!==1)return report('database_changed_during_verification');
  console.info('Alygnn billing sync v2: synchronized',{state,updated_fields:Object.keys(patch)});
  return {...rows[0],pending_change_state:state};
}

function subscriptionSummary(ent,sub){
  const rawPlan=subscriptionPlan(ent,sub);
  const rawBilling=subscriptionBilling(ent,sub);
  const status=String(sub?.status||ent?.subscription_status||'free').toLowerCase();
  const terminal=['canceled','unpaid','incomplete_expired','inactive'].includes(status);
  const plan=terminal?'free':rawPlan;
  const billing=terminal?'free':rawBilling;
  const p=terminal?null:(MANAGE_CATALOG[billing]?.[plan]||null);
  const endUnix=stripePeriodEndUnix(sub);
  return {
    current_plan:plan,
    billing_period:billing,
    subscription_status:status,
    current_period_end:endUnix?new Date(endUnix*1000).toISOString():(ent?.current_period_end||null),
    amount_cents:p?.cents??0,
    slot_limit:p ? Number(p.slots||0)+1 : 1,
    plan_slot_limit:p?.slots??0,
    included_free_slot_count:1,
    pending_change_state:ent?.pending_change_state||(ent?.test_mode===true&&!sub?'scheduled':'unverified'),
    pending_plan:ent?.pending_plan||null,
    pending_billing_period:ent?.pending_billing_period||null,
    pending_plan_effective_at:ent?.pending_plan_effective_at||null,
    cancel_at_period_end:
      !terminal && (
        sub?.cancel_at_period_end===true ||
        (
          String(ent?.pending_plan||'').toLowerCase()==='free' &&
          !!ent?.pending_plan_effective_at
        )
      ),
    cancel_effective_at:
      !terminal && sub?.cancel_at_period_end===true && stripePeriodEndUnix(sub)
        ? new Date(stripePeriodEndUnix(sub)*1000).toISOString()
        : (
            !terminal && String(ent?.pending_plan||'').toLowerCase()==='free'
              ? ent?.pending_plan_effective_at||null
              : null
          ),
    stripe_subscription_id:sub?.id||ent?.stripe_plan_subscription_id||null,
    managed_subscription:!!sub,
    test_mode:ent?.test_mode===true
  };
}

async function searchSubscriptionByProduct(employerId,product){
  const q=`metadata[\"employer_id\"]:\"${employerId}\" AND metadata[\"product\"]:\"${product}\"`;
  const found=await manageStripe('GET','subscriptions/search',{query:q,limit:20});
  const rows=(found?.data||[])
    .filter(row=>!['canceled','incomplete_expired'].includes(String(row.status||'')));
  rows.sort((a,b)=>(b.created||0)-(a.created||0));
  return rows[0]||null;
}

async function resolveSecondSlotSubscription(employerId){
  let sub=await searchSubscriptionByProduct(employerId,'additional_slot');
  if(!sub)sub=await searchSubscriptionByProduct(employerId,'single_job');
  return sub;
}

function secondSlotSummary(sub){
  if(!sub)return {
    managed_subscription:false,
    subscription_status:null,
    current_period_end:null,
    cancel_at_period_end:false,
    cancel_effective_at:null
  };

  return {
    managed_subscription:true,
    subscription_status:String(sub.status||'').toLowerCase(),
    current_period_end:stripePeriodEndUnix(sub)
      ? new Date(stripePeriodEndUnix(sub)*1000).toISOString()
      : null,
    cancel_at_period_end:sub.cancel_at_period_end===true,
    cancel_effective_at:
      sub.cancel_at_period_end===true && stripePeriodEndUnix(sub)
        ? new Date(stripePeriodEndUnix(sub)*1000).toISOString()
        : null,
    stripe_subscription_id:sub.id||null
  };
}

async function cancelPlanAtRenewal({employerId,ent,sub}){
  const effectiveIso=
    stripePeriodEndUnix(sub)
      ? new Date(stripePeriodEndUnix(sub)*1000).toISOString()
      : ent?.current_period_end||null;

  if(sub&&subscriptionIsActive(sub)){
    // A scheduled downgrade and a scheduled cancellation should never coexist.
    await releaseSchedule(sub,ent);

    const updated=await manageStripe(
      'POST',
      'subscriptions/'+encodeURIComponent(sub.id),
      {cancel_at_period_end:'true'}
    );

    const endIso=stripePeriodEndUnix(updated)
      ? new Date(stripePeriodEndUnix(updated)*1000).toISOString()
      : effectiveIso;

    await patchEntitlement(employerId,{
      stripe_plan_schedule_id:null,
      pending_plan:null,
      pending_billing_period:null,
      pending_plan_effective_at:null
    });

    return {
      change:'cancellation_scheduled',
      effective_at:endIso,
      cancel_at_period_end:true
    };
  }

  // Developer test plans are prepaid test terms rather than Stripe subscriptions.
  // Scheduling "free" lets the app demonstrate the same cancel-at-renewal UX.
  if(ent?.test_mode===true && recurringPlan(ent) && entitlementLooksActive(ent)){
    if(!effectiveIso)throw new Error('Could not determine when this test plan ends.');

    await patchEntitlement(employerId,{
      stripe_plan_schedule_id:null,
      pending_plan:'free',
      pending_billing_period:'free',
      pending_plan_effective_at:effectiveIso
    });

    return {
      change:'cancellation_scheduled',
      effective_at:effectiveIso,
      cancel_at_period_end:true,
      test_mode:true
    };
  }

  const error=new Error(
    'This plan is already prepaid without automatic renewal, so there is no future charge to cancel.'
  );
  error.status=409;
  throw error;
}

async function resumePlanRenewal({employerId,ent,sub}){
  if(sub&&sub.cancel_at_period_end===true){
    await manageStripe(
      'POST',
      'subscriptions/'+encodeURIComponent(sub.id),
      {cancel_at_period_end:'false'}
    );
  }

  await patchEntitlement(employerId,{
    pending_plan:null,
    pending_billing_period:null,
    pending_plan_effective_at:null
  });

  return {
    change:'cancellation_reversed',
    cancel_at_period_end:false
  };
}

async function cancelSecondSlotAtRenewal({sub}){
  if(!sub||!subscriptionIsActive(sub)){
    const error=new Error(
      'The Second Job Slot does not have an active recurring subscription to cancel.'
    );
    error.status=409;
    throw error;
  }

  const updated=await manageStripe(
    'POST',
    'subscriptions/'+encodeURIComponent(sub.id),
    {cancel_at_period_end:'true'}
  );

  return {
    change:'second_slot_cancellation_scheduled',
    effective_at:stripePeriodEndUnix(updated)
      ? new Date(stripePeriodEndUnix(updated)*1000).toISOString()
      : null,
    cancel_at_period_end:true
  };
}

async function resumeSecondSlotRenewal({sub}){
  if(!sub){
    const error=new Error('Second Job Slot subscription could not be found.');
    error.status=409;
    throw error;
  }

  await manageStripe(
    'POST',
    'subscriptions/'+encodeURIComponent(sub.id),
    {cancel_at_period_end:'false'}
  );

  return {
    change:'second_slot_cancellation_reversed',
    cancel_at_period_end:false
  };
}

async function releaseSchedule(sub,ent){
  const scheduleId=(typeof sub?.schedule==='string'?sub.schedule:sub?.schedule?.id)||ent?.stripe_plan_schedule_id;
  if(!scheduleId)return false;
  try{
    await manageStripe('POST','subscription_schedules/'+encodeURIComponent(scheduleId)+'/release',{});
  }catch(error){
    if(!/released|completed|not found|no such subscription schedule/i.test(error.message||''))throw error;
  }
  return true;
}

async function detachPlanScheduleForImmediateChange({employerId,ent,sub}){
  let current=sub;
  const scheduleId=(typeof current?.schedule==='string'?current.schedule:current?.schedule?.id)||ent?.stripe_plan_schedule_id||null;

  if(scheduleId){
    await releaseSchedule(current,ent);
    await patchEntitlement(employerId,{
      stripe_plan_schedule_id:null,
      pending_plan:null,
      pending_billing_period:null,
      pending_plan_effective_at:null,
      plan_change_updated_at:new Date().toISOString()
    });
    current=await manageStripe('GET','subscriptions/'+encodeURIComponent(current.id),{
      'expand[]':'items.data.price'
    });
  }

  // Stripe blocks cancel_at_period_end changes while a schedule owns the
  // subscription. At this point the schedule is detached, so it is safe to
  // restore renewal if an older scheduled change had marked it for cancellation.
  if(current?.cancel_at_period_end===true){
    current=await manageStripe(
      'POST',
      'subscriptions/'+encodeURIComponent(current.id),
      {cancel_at_period_end:'false'}
    );
  }

  return current;
}
async function scheduleDowngrade({employerId,ent,sub,currentPlan,targetPlan,billing,currentBilling=billing}){
  if(sub?.cancel_at_period_end===true){
    sub=await manageStripe(
      'POST',
      'subscriptions/'+encodeURIComponent(sub.id),
      {cancel_at_period_end:'false'}
    );
  }

  const item=sub?.items?.data?.[0];
  const currentPriceId=typeof item?.price==='string'?item.price:item?.price?.id;
  if(!item?.id||!currentPriceId)throw new Error('Stripe subscription item could not be identified.');
  const targetPrice=await ensureRecurringPrice(targetPlan,billing);

  let scheduleId=(typeof sub.schedule==='string'?sub.schedule:sub.schedule?.id)||ent?.stripe_plan_schedule_id||null;
  let schedule=null;
  if(scheduleId){
    schedule=await manageStripe('GET','subscription_schedules/'+encodeURIComponent(scheduleId));
  }else{
    schedule=await manageStripe('POST','subscription_schedules',{from_subscription:sub.id});
    scheduleId=schedule.id;
  }

  const now=Math.floor(Date.now()/1000);
  const phase=(schedule?.phases||[]).find(p=>p.start_date<=now&&p.end_date>now)||(schedule?.phases||[])[0];
  const start=phase?.start_date||sub.current_period_start;
  const end=phase?.end_date||stripePeriodEndUnix(sub);
  if(!start||!end)throw new Error('Could not determine the current billing-period boundary.');

  const phasePrice=typeof phase?.items?.[0]?.price==='string'?phase.items[0].price:phase?.items?.[0]?.price?.id;
  const currentPrice=phasePrice||currentPriceId;
  const currentQty=phase?.items?.[0]?.quantity||item.quantity||1;
  const intervalCount=MANAGE_CATALOG[billing][targetPlan].intervalCount;

  await manageStripe('POST','subscription_schedules/'+encodeURIComponent(scheduleId),{
    end_behavior:'release',
    'phases[0][start_date]':start,
    'phases[0][end_date]':end,
    'phases[0][items][0][price]':currentPrice,
    'phases[0][items][0][quantity]':currentQty,
    'phases[0][proration_behavior]':'none',
    ...(sub.metadata?.alygnn_prepaid_upgrade_session && Number(sub.trial_end)>now && Number(sub.trial_end)===Number(end)?{'phases[0][trial_end]':end}:{}),
    'phases[0][metadata][employer_id]':employerId,
    'phases[0][metadata][product]':'job_plan',
    'phases[0][metadata][plan]':currentPlan,
    'phases[0][metadata][billing]':currentBilling,
    'phases[1][start_date]':end,
    'phases[1][duration][interval]':'month',
    'phases[1][duration][interval_count]':intervalCount,
    'phases[1][items][0][price]':targetPrice,
    'phases[1][items][0][quantity]':1,
    'phases[1][proration_behavior]':'none',
    'phases[1][metadata][employer_id]':employerId,
    'phases[1][metadata][product]':'job_plan',
    'phases[1][metadata][plan]':targetPlan,
    'phases[1][metadata][billing]':billing
  });

  await patchEntitlement(employerId,{
    stripe_plan_schedule_id:scheduleId,
    pending_plan:targetPlan,
    pending_billing_period:billing,
    pending_plan_effective_at:new Date(end*1000).toISOString()
  });
  const saved=await getEntitlement(employerId);
  if(saved.pending_plan!==targetPlan||saved.pending_billing_period!==billing||
     Date.parse(saved.pending_plan_effective_at)!==end*1000){
    const error=new Error('Stripe schedule was requested but the database change could not be verified. Open Billing before retrying.');
    error.status=409;throw error;
  }
  return {change:'plan_change_scheduled',effective_at:new Date(end*1000).toISOString(),schedule_id:scheduleId,billing_period:billing};
}
function planLegacyName(plan){
  return plan==='launch'?'business':'enterprise';
}

async function applyPaidFixedUpgrade({employerId,sub,targetPlan,billing,targetPrice}){
  // Make these changes ONLY after Stripe confirms payment. Abandoned payment
  // attempts must not cancel an existing downgrade or renewal schedule.
  const ent=await getEntitlement(employerId);
  sub=await detachPlanScheduleForImmediateChange({employerId,ent,sub});
  const item=sub?.items?.data?.[0];
  if(!item?.id)throw new Error('Stripe subscription item could not be identified.');

  const updated=await manageStripe('POST','subscriptions/'+encodeURIComponent(sub.id),{
    'items[0][id]':item.id,
    'items[0][price]':targetPrice,
    'items[0][quantity]':1,
    proration_behavior:'none',
    'metadata[employer_id]':employerId,
    'metadata[product]':'job_plan',
    'metadata[plan]':targetPlan,
    'metadata[billing]':billing
  });

  const catalog=MANAGE_CATALOG[billing]?.[targetPlan];
  await patchEntitlement(employerId,{
    plan:planLegacyName(targetPlan),
    test_plan:targetPlan,
    test_mode:false,
    subscription_status:String(updated.status||'active').toLowerCase(),
    current_period_end:stripePeriodEndUnix(updated)
      ? new Date(stripePeriodEndUnix(updated)*1000).toISOString()
      : null,
    slot_limit:catalog?.slots||null,
    billing_period:billing,
    urgently_hiring:['growth','scale'].includes(targetPlan),
    alygnn_recommended:targetPlan==='scale',
    plan_amount_cents:catalog?.cents||null,
    stripe_plan_subscription_id:updated.id,
    stripe_plan_customer_id:typeof updated.customer==='string'?updated.customer:updated.customer?.id||null,
    stripe_plan_schedule_id:null,
    pending_plan:null,
    pending_billing_period:null,
    pending_plan_effective_at:null
  });

  return updated;
}


/*
 * Fully-discounted plan upgrades are completed server-side with a real, paid
 * $0 Stripe invoice. A PaymentIntent cannot collect $0, so it must NOT open
 * Stripe Checkout (which previously redirected Capacitor to a website login).
 * Stripe validates/redeems the promotion on this one-time invoice first.
 * Alygnn grants access ONLY after Stripe finalizes the invoice as PAID at $0.
 */
async function confirmZeroUpgradeInvoice({
  employerId,userEmail,customerId,priceId,promotionId,expectedCents,metadata,periodKey
}){
  if(!promotionId||!priceId||!(Number(expectedCents)>0)){
    throw new Error('Alygnn cannot verify the discounted upgrade.');
  }
  let customer=customerId||null;
  if(!customer){
    const existing=await findStripeCustomerForEmployer(employerId);
    customer=existing?.id||null;
    if(!customer){
      const created=await stripeNativeRequest('POST','customers',{
        email:userEmail||undefined,
        'metadata[employer_id]':employerId
      },{'Idempotency-Key':'alygnn-zero-customer-'+employerId});
      customer=created.id;
    }
  }
  if(!customer)throw new Error('Stripe customer could not be prepared.');

  // Stable across retries; never accidentally charge or redeem twice after a
  // network interruption. PeriodKey distinguishes a later billing term.
  const idempotencyBase='alygnn-zero-'+require('crypto').createHash('sha256')
    .update([employerId,customer,priceId,promotionId,periodKey||''].join('|'))
    .digest('hex').slice(0,42);
  const invoiceParams={
    customer,
    currency:'usd',
    collection_method:'charge_automatically',
    auto_advance:'false',
    pending_invoice_items_behavior:'exclude',
    'discounts[0][promotion_code]':promotionId,
    description:'Alygnn '+String(metadata.current_plan||'')+' to '+String(metadata.target_plan||'')+' plan upgrade'
  };
  for(const [key,value] of Object.entries(metadata||{})){
    if(value!==undefined&&value!==null&&value!=='')invoiceParams[`metadata[${key}]`]=String(value);
  }
  const draft=await stripeNativeRequest('POST','invoices',invoiceParams,{
    'Idempotency-Key':idempotencyBase+'-invoice'
  });
  if(!draft?.id)throw new Error('Stripe did not create an upgrade invoice.');

  // Attach ONLY the selected upgrade Price to this invoice, never the next
  // subscription invoice. Its coupon redemption is limited to this invoice.
  if(draft.status==='draft'){
    await stripeNativeRequest('POST','invoiceitems',{
      customer,invoice:draft.id,
      'pricing[price]':priceId,
      quantity:1,
      discountable:'true'
    },{'Idempotency-Key':idempotencyBase+'-item'});
  }
  let invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(draft.id));
  const subtotal=Number(invoice.subtotal);
  const total=Number(invoice.total);
  const discountTotal=(invoice.total_discount_amounts||[])
    .reduce((sum,item)=>sum+Number(item?.amount||0),0);
  const hasInvoiceDiscount=Boolean((invoice.discounts||[]).length)||discountTotal>0;
  // Absolutely do not finalize an invoice with any amount due.
  if(subtotal!==Number(expectedCents)||total!==0||!hasInvoiceDiscount){
    throw new Error('Stripe did not apply the full discount. No payment was attempted or plan access changed.');
  }
  if(invoice.status==='draft'){
    invoice=await stripeNativeRequest('POST','invoices/'+encodeURIComponent(invoice.id)+'/finalize',{
      auto_advance:'false'
    },{'Idempotency-Key':idempotencyBase+'-finalize'});
  }
  if(invoice.status!=='paid'||Number(invoice.total)!==0||Number(invoice.amount_remaining)!==0){
    throw new Error('Stripe has not confirmed the $0 upgrade invoice as paid yet. No upgrade was activated.');
  }
  return{invoiceId:invoice.id,customerId:customer};
}

// Approved one-time Stripe catalog prices for immediate monthly-to-quarterly
// upgrades. These are validation references only: Stripe collects payment on
// the updated subscription invoice, not by charging the one-time Price again.
const CROSS_BILLING_PRICE_IDS = {
  'launch:monthly:scale:quarterly': process.env.STRIPE_PRICE_LAUNCH_MONTHLY_TO_SCALE_QUARTERLY || 'price_1UQCjfRvnGY3BeGX4EY6sA82',
  'launch:monthly:growth:quarterly': process.env.STRIPE_PRICE_LAUNCH_MONTHLY_TO_GROWTH_QUARTERLY || 'price_1UQCiyRvnGY3BeGXwWupW6sf',
  'growth:monthly:scale:quarterly': process.env.STRIPE_PRICE_GROWTH_MONTHLY_TO_SCALE_QUARTERLY || 'price_1UQCcwRvnGY3BeGXaZZqsCkb'
};
async function verifyCrossBillingDifferencePrice({ent,sub,targetPlan,billing,quote}){
  const from=subscriptionPlan(ent,sub);
  const fromBilling=subscriptionBilling(ent,sub);
  const key=`${from}:${fromBilling}:${targetPlan}:${billing}`;
  const priceId=CROSS_BILLING_PRICE_IDS[key];
  if(!priceId)throw new Error('The immediate upgrade Stripe Price ID is not configured for this billing change. No plan change was started.');
  const price=await manageStripe('GET','prices/'+encodeURIComponent(priceId));
  if(price?.active===false||String(price?.currency||'').toLowerCase()!=='usd'||
     Number(price?.unit_amount)!==Number(quote?.amount_due_now_cents)||
     String(price?.type||'')!=='one_time'){
    throw new Error('The Stripe upgrade Price must be an active one-time USD price matching the exact plan difference. No plan change was started.');
  }
  return price.id;
}

// Alygnn immediate cross-cadence upgrade policy: credit the FULL listed price
// of the current plan against the first invoice of the new plan, regardless
// of unused days. This is a commercial fixed-price credit, not time proration.
function fixedCrossBillingQuote({ent,sub,targetPlan,billing,previewOnly=false}){
  const fromPlan=subscriptionPlan(ent,sub);
  const fromBilling=subscriptionBilling(ent,sub);
  const from=MANAGE_CATALOG[fromBilling]?.[fromPlan];
  const to=MANAGE_CATALOG[billing]?.[targetPlan];
  if(!from||!to||to.rank<=from.rank||fromBilling===billing)
    throw new Error('This immediate billing change is not eligible for a fixed plan credit.');
  if(sub?.pending_update && !previewOnly)throw new Error('A previous subscription change is awaiting payment.');
  if(Array.isArray(sub?.discounts)&&sub.discounts.length)
    throw new Error('A discount already exists on this subscription. Contact support for an accurate upgrade quote.');
  const due=to.cents-from.cents;
  if(!Number.isSafeInteger(due)||due<=0)throw new Error('Invalid upgrade difference.');
  return {subtotal_cents:due,amount_due_now_cents:due,tax_cents:null,
    original_price_cents:to.cents,credit_cents:from.cents,
    quote_type:'fixed_full_plan_credit',
    tax_note:'Applicable taxes are confirmed on the Stripe invoice.'};
}

// Flexible pilot: a preview is read-only; fail closed on unexpected invoice lines.
function flexibleQuarterEnd(timestamp){
  const d=new Date(timestamp*1000), day=d.getUTCDate();
  d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+3);
  d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));
  return Math.floor(d.getTime()/1000);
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

async function crossBillingUpgradeNow({employerId,ent,sub,targetPlan,billing,input={}}){
  const currentPlan=subscriptionPlan(ent,sub);
  const currentBilling=subscriptionBilling(ent,sub);
  const target=MANAGE_CATALOG[billing]?.[targetPlan];
  if(!target||MANAGE_CATALOG[currentBilling]?.[currentPlan]?.rank>=target.rank)
    throw new Error('Immediate billing-cadence changes require a higher plan.');
  if(sub.pending_update)throw new Error('A prior subscription invoice is awaiting payment. Resolve it in Stripe Billing before starting another upgrade.');
  if(Array.isArray(sub.discounts)&&sub.discounts.length)
    throw new Error('This subscription already has a discount. Contact support before a fixed-price upgrade.');
  const existingInvoices=await manageStripe('GET','invoices',{
    subscription:sub.id,status:'open',limit:10
  });
  if((existingInvoices.data||[]).some(invoice=>Number(invoice.amount_remaining||0)>0))
    throw new Error('An existing Stripe subscription invoice is unpaid. Resolve or void it before starting a new upgrade to avoid duplicate charges.');
  const item=sub.items?.data?.[0];
  if(!item?.id)throw new Error('The existing Stripe subscription item could not be identified.');
  const iosCross=input.source==='ios_external_browser';
  const validatedGrowthScale=iosCross&&currentPlan==='growth'&&currentBilling==='monthly'&&targetPlan==='scale'&&billing==='quarterly';
  const sandbox=String(process.env.STRIPE_SECRET_KEY||'').startsWith('sk_test_');
  const pilotEmployer=String(process.env.ALYGNN_QUARTERLY_TEST_EMPLOYER_ID||'').trim();
  const pilot=validatedGrowthScale&&!sandbox&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pilotEmployer)&&String(employerId)===pilotEmployer;
  const releasedGrowthScale=validatedGrowthScale&&!sandbox&&!pilot&&process.env.ALYGNN_IOS_CROSS_BILLING_LIVE_ENABLED==='true';
  if(iosCross){
    // Only Growth Monthly -> Scale Quarterly passed the real Stripe-only sandbox test.
    // Keep the live gate until the app/webhook/database integration is validated.
    // The existing opt-in can enable only the tested transition, not Launch transitions.
    if(!sandbox&&!pilot&&!releasedGrowthScale)throw Object.assign(new Error('Immediate quarterly upgrades are pending Stripe test-mode validation. No payment has been started.'),{status:409});
    if((sub.billing_mode?.type==='flexible'&&!(validatedGrowthScale&&(pilot||sandbox||releasedGrowthScale)))||(sub.collection_method&&sub.collection_method!=='charge_automatically'))throw Object.assign(new Error('This subscription billing configuration requires manual review before an immediate quarterly upgrade.'),{status:409});
    const end=stripePeriodEndUnix(sub);
    const priceId=typeof item.price==='string'?item.price:item.price?.id;
    if(currentBilling!=='monthly'||billing!=='quarterly'||sub.items?.data?.length!==1||Number(item.quantity||1)!==1||priceId!==MANAGE_CATALOG.monthly[currentPlan]?.priceId||String(sub.metadata?.employer_id||'')!==String(employerId)||String(ent.stripe_plan_subscription_id||'')!==sub.id||!['active','trialing'].includes(sub.status))throw Object.assign(new Error('The current monthly subscription could not be verified.'),{status:409});
    if(sub.schedule||sub.cancel_at_period_end||ent.pending_plan)throw Object.assign(new Error('Cancel the scheduled plan change or restore renewal in Billing before upgrading.'),{status:409});
    if(!end||end<=Math.floor(Date.now()/1000)+2100)throw Object.assign(new Error('Your renewal is too close for an immediate quarterly upgrade. Try after renewal or schedule the change.'),{status:409});
    if(existingInvoices.has_more)throw Object.assign(new Error('Unable to verify all open subscription invoices.'),{status:409});
    if(validatedGrowthScale){
      if(sub.metadata?.plan!=='growth'||sub.metadata?.billing!=='monthly'||sub.cancel_at||sub.pause_collection||sub.pending_invoice_item_interval)
        throw Object.assign(new Error('The current Stripe subscription needs review before this upgrade.'),{status:409});
      const linkedCustomer=stripeCustomerId(sub,ent);
      if(!linkedCustomer||!String(linkedCustomer).startsWith('cus_'))throw Object.assign(new Error('The current Stripe customer could not be verified.'),{status:409});
      const pending=await manageStripe('GET','invoiceitems',{customer:linkedCustomer,pending:'true',limit:1});
      if(pending.has_more||(pending.data||[]).length)throw Object.assign(new Error('Pending invoice items must be resolved before upgrading.'),{status:409});
    }
  }
  const targetPrice=await ensureRecurringPrice(targetPlan,billing);
  if(validatedGrowthScale){
    const price=await manageStripe('GET','prices/'+encodeURIComponent(targetPrice));
    if(price.id!==targetPrice||price.active!==true||price.currency!=='usd'||price.type!=='recurring'||price.unit_amount!==target.cents||price.recurring?.interval!=='month'||price.recurring?.interval_count!==3)
      throw Object.assign(new Error('The destination Scale Quarterly Price does not match the $1,700 three-month plan.'),{status:409});
  }
  if(validatedGrowthScale&&sub.billing_mode?.type==='flexible'){
    const end=flexibleQuarterEnd(Math.floor(Date.now()/1000));
    const preview=await manageStripe('POST','invoices/create_preview',{
      subscription:sub.id,'subscription_details[items][0][id]':item.id,
      'subscription_details[items][0][price]':targetPrice,'subscription_details[items][0][quantity]':1,
      'subscription_details[proration_behavior]':'none','subscription_details[trial_end]':end
    });
    verifyFlexibleQuarterPreview(preview,end);
  }
  const quote=fixedCrossBillingQuote({ent,sub,targetPlan,billing});
  const upgradePriceId=await verifyCrossBillingDifferencePrice({ent,sub,targetPlan,billing,quote});
  const customerId=stripeCustomerId(sub,ent);
  if(!customerId)throw new Error('Stripe customer could not be identified.');
  const successUrl=allowedReturnUrl(input.success_url,
    `https://alygnn.com/employer-dashboard.html?payment=upgrade-success&plan=${encodeURIComponent(targetPlan)}&billing=${encodeURIComponent(billing)}`);
  const cancelUrl=allowedReturnUrl(input.cancel_url,
    'https://alygnn.com/employer-account.html?billing=upgrade-cancelled');
  const metadata={
    employer_id:employerId,product:'plan_upgrade',cross_billing_checkout:'true',
    current_plan:currentPlan,current_billing:currentBilling,
    target_plan:targetPlan,billing,
    subscription_id:sub.id,subscription_item_id:item.id,
    target_price_id:targetPrice,upgrade_price_id:upgradePriceId,
    fixed_difference_cents:String(quote.amount_due_now_cents),
    terms_version:String(input.terms_version||'')
  };
  const params={
    mode:'payment',customer:customerId,
    success_url:successUrl,cancel_url:cancelUrl,
    client_reference_id:employerId,
    'line_items[0][price]':upgradePriceId,
    'line_items[0][quantity]':1,
    'automatic_tax[enabled]':'true',
    billing_address_collection:'auto',
    ...(input.save_payment_method===true ? {'payment_intent_data[setup_future_usage]':'off_session'} : {})
  };
  Object.entries(metadata).forEach(([key,value])=>{
    if(value===undefined||value===null||value==='')return;
    params[`metadata[${key}]`]=String(value);
  });
  // Apply a validated coupon in Checkout, or allow entry on Stripe when none supplied.
  const requestedPromo=String(input.promotion_code||'').trim().toUpperCase();
  const resolvedPromo=requestedPromo?await resolvePromotionCode(requestedPromo):null;
  if(requestedPromo&&!resolvedPromo?.promotion?.id)
    throw Object.assign(new Error('Promotion code is invalid or expired.'),{status:400});
  if(pilot){
    if(!resolvedPromo?.promotion?.id||Number(resolvedPromo.coupon?.percent_off)!==100)throw Object.assign(new Error('This controlled quarterly test requires a valid 100% promotion code.'),{status:409});
    const applicable=resolvedPromo.coupon?.applies_to?.products;
    if(Array.isArray(applicable)&&applicable.length){
      const p=await manageStripe('GET','prices/'+encodeURIComponent(upgradePriceId));
      const product=typeof p.product==='string'?p.product:p.product?.id;
      if(!applicable.includes(product))throw Object.assign(new Error('The promotion does not cover the quarterly upgrade product.'),{status:409});
    }
  }
  if(resolvedPromo?.promotion?.id)params['discounts[0][promotion_code]']=resolvedPromo.promotion.id;
  else params.allow_promotion_codes='true';
  if(iosCross){
    params['metadata[current_price_id]']=typeof item.price==='string'?item.price:item.price.id;
    params['metadata[current_period_end]']=String(stripePeriodEndUnix(sub));
    params['metadata[quarterly_prepaid_upgrade]']='v1';
    if(validatedGrowthScale&&sub.billing_mode?.type==='flexible')params['metadata[flexible_quarterly_pilot]']='v1';
    if(releasedGrowthScale)params['metadata[quarterly_release_route]']='growth_monthly_to_scale_quarterly_v1';
    params['metadata[promotion_code]']=requestedPromo;
    // Limit the checkout window to before the current monthly renewal.
    params.expires_at=Math.floor(Date.now()/1000)+1860;
    params['payment_method_types[0]']='card';
    configureIosUpgradeReturn(params);
  }
  let checkout;
  if(validatedGrowthScale){
    // Prevent multiple payable checkouts for the same source subscription term.
    // Stripe's idempotency key also covers simultaneous first requests.
    const prior=[];
    let cursor;
    for(let page=0;page<10;page++){
      const list=await manageStripe('GET','checkout/sessions',{customer:customerId,limit:100,starting_after:cursor});
      const rows=Array.isArray(list.data)?list.data:[];
      prior.push(...rows.filter(s=>s.metadata?.quarterly_prepaid_upgrade==='v1'&&s.metadata?.subscription_id===sub.id&&s.metadata?.current_period_end===String(stripePeriodEndUnix(sub))));
      if(!list.has_more){cursor=null;break;}
      cursor=rows[rows.length-1]?.id;
      if(!cursor)throw Object.assign(new Error('Could not verify previous upgrade orders.'),{status:409});
    }
    if(cursor)throw Object.assign(new Error('Too many prior orders to verify safely. Contact support.'),{status:409});
    if(prior.some(s=>s.status==='complete'))throw Object.assign(new Error('An upgrade checkout already completed. Return to Billing for activation; do not pay again.'),{status:409});
    const open=prior.find(s=>s.status==='open');
    if(open){
      if(open.url&&open.payment_status==='unpaid'&&String(open.metadata?.promotion_code||'')===requestedPromo&&open.metadata?.target_price_id===targetPrice&&(sub.billing_mode?.type!=='flexible'||open.metadata?.flexible_quarterly_pilot==='v1')&&(!releasedGrowthScale||open.metadata?.quarterly_release_route==='growth_monthly_to_scale_quarterly_v1'))checkout=open;
      else throw Object.assign(new Error('An upgrade checkout is already open. Cancel it before changing your promotion or starting a new payment.'),{status:409});
    }
    if(!checkout){
      if(prior.some(s=>s.status!=='expired'))throw Object.assign(new Error('Could not safely verify the previous upgrade checkout.'),{status:409});
      const last=prior[0]?.id||'first';
      const key='alygnn-ios-growth-scale-quarter-'+sub.id+'-'+stripePeriodEndUnix(sub)+'-'+last;
      checkout=await stripeCreateCheckout(params,{'Idempotency-Key':key});
    }
  }else checkout=await stripeCreateCheckout(params);
  if(pilot&&(checkout.amount_total!==0||checkout.amount_subtotal!==125100)){
    if(checkout.status==='open')await manageStripe('POST','checkout/sessions/'+encodeURIComponent(checkout.id)+'/expire',{});
    throw Object.assign(new Error('Controlled test requires a confirmed zero-dollar checkout. No checkout link was returned.'),{status:409});
  }
  return {
    change:'upgrade_payment_required',effective:'after_payment',
    amount_due_now_cents:quote.amount_due_now_cents,
    fixed_difference_cents:quote.amount_due_now_cents,
    checkout_url:checkout.url,checkout_session_id:checkout.id,
    billing_period:billing,current_plan:currentPlan,target_plan:targetPlan,
    next_renewal_amount_cents:target.cents
  };
}

async function upgradeNow({employerId,ent,sub,targetPlan,billing,input={}}){
  const item=sub?.items?.data?.[0];
  if(!item?.id)throw new Error('Stripe subscription item could not be identified.');

  const currentPlan=subscriptionPlan(ent,sub);
  const currentCatalog=MANAGE_CATALOG[billing]?.[currentPlan];
  const targetCatalog=MANAGE_CATALOG[billing]?.[targetPlan];
  if(!currentCatalog||!targetCatalog)throw new Error('Could not calculate the plan upgrade price.');

  const difference=Math.max(0,Number(targetCatalog.cents)-Number(currentCatalog.cents));
  if(difference<=0)throw new Error('This plan change is not an upgrade.');

  const upgrade=fixedUpgradePrice(currentPlan,targetPlan,billing);
  if(!upgrade?.priceId){
    throw new Error('The Stripe Price ID for this Alygnn upgrade difference is not configured.');
  }
  if(Number(upgrade.cents)!==difference){
    throw new Error("The configured Stripe upgrade Price does not match Alygnn's fixed plan difference.");
  }

  const customerId=stripeCustomerId(sub,ent);
  if(!customerId)throw new Error('Stripe customer could not be identified.');

  const targetPrice=await ensureRecurringPrice(targetPlan,billing);
  const requestedPromotionCode=String(input.promotion_code||'').trim().toUpperCase();
  const resolvedPromotion=requestedPromotionCode
    ? await resolvePromotionCode(requestedPromotionCode)
    : null;

  if(requestedPromotionCode&&!resolvedPromotion){
    const error=new Error('This promotion code is invalid, expired, or inactive.');
    error.status=400;
    throw error;
  }

  const coupon=resolvedPromotion?.coupon||{};
  let amountDue=difference;
  if(coupon.percent_off!=null&&Number.isFinite(Number(coupon.percent_off))){
    amountDue=Math.max(0,Math.round(difference*(1-(Number(coupon.percent_off)/100))));
  }else if(coupon.amount_off!=null&&Number.isFinite(Number(coupon.amount_off))){
    const couponCurrency=String(coupon.currency||'').toLowerCase();
    if(!couponCurrency||couponCurrency==='usd'){
      amountDue=Math.max(0,difference-Number(coupon.amount_off));
    }
  }

  const metadata={
    employer_id:employerId,
    product:'plan_upgrade',
    current_plan:currentPlan,
    target_plan:targetPlan,
    billing,
    subscription_id:sub.id,
    subscription_item_id:item.id,
    target_price_id:targetPrice,
    upgrade_price_id:upgrade.priceId,
    fixed_difference_cents:difference,
    charged_difference_cents:amountDue,
    promotion_code:requestedPromotionCode||'',
    source:String(input.source||'billing_settings'),
    terms_version:String(input.terms_version||'')
  };

  // On app, never silently activate a 100%-discounted upgrade before the
  // Stripe SetupIntent card form has been completed and verified.
  if(resolvedPromotion?.promotion?.id&&amountDue===0&&
     input.source==='capacitor_ios_app'&&nativePaymentSheetRequested(input)){
    await verifyIosZeroCardSetup({user:{id:employerId},
      input:{...input,product:'plan_upgrade',setup_intent_id:input.verified_setup_intent_id,
        target_plan:targetPlan,billing},product:'plan_upgrade'});
  }
  // No browser for a fully discounted immediate upgrade. Stripe first
  // records the coupon redemption on a paid $0 invoice, then we switch plans.
  if(input.source!=='ios_external_browser' && resolvedPromotion?.promotion?.id && amountDue===0){
    const paid=await confirmZeroUpgradeInvoice({
      employerId,
      userEmail:input.employer_email||null,
      customerId,
      priceId:upgrade.priceId,
      promotionId:resolvedPromotion.promotion.id,
      expectedCents:difference,
      metadata,
      periodKey:sub.current_period_end||''
    });
    // Apply the Stripe subscription change ONLY after invoice verification.
    const current=await detachPlanScheduleForImmediateChange({employerId,ent,sub});
    await applyPaidFixedUpgrade({
      employerId,sub:current,targetPlan,billing,targetPrice
    });
    return{
      ok:true,change:'upgrade_applied',effective:'immediate',
      amount_due_now_cents:0,amount_due_cents:0,amount_paid_cents:0,
      invoice_id:paid.invoiceId,
      current_plan:currentPlan,target_plan:targetPlan,billing_period:billing,
      next_renewal_amount_cents:targetCatalog.cents
    };
  }

  // Other upgrades use the native Stripe PaymentSheet when possible.
  // For partial promotional payments, Stripe's hosted Checkout still verifies
  // coupon usage; do not bypass that verification for a positive amount.
  if(nativePaymentSheetRequested(input)&&!resolvedPromotion){
    const native=await createNativePaymentSheetCheckout({
      user:{email:input.employer_email||null},
      employerId,
      input,
      mode:'payment',
      priceId:upgrade.priceId,
      quantity:1,
      cents:amountDue,
      name:`Alygnn ${currentPlan} to ${targetPlan} upgrade`,
      metadata,
      preferredCustomerId:customerId
    });

    return{
      change:'upgrade_payment_required',
      effective:'after_payment',
      fixed_difference_cents:difference,
      amount_due_now_cents:amountDue,
      amount_due_cents:amountDue,
      amount_paid_cents:0,
      billing_period:billing,
      current_plan:currentPlan,
      target_plan:targetPlan,
      next_renewal_amount_cents:targetCatalog.cents,
      stripe_upgrade_price_id:upgrade.priceId,
      stripe_target_plan_price_id:targetPrice,
      ...native
    };
  }

  if(nativePaymentSheetRequested(input)&&resolvedPromotion?.promotion?.id&&amountDue>0&&
     ['capacitor_app','capacitor_ios_app'].includes(String(input.source||''))){
    const native=await createIosDiscountedInvoice({
      user:{id:employerId,email:input.employer_email||null},
      input:{...input,ios_upgrade_from:currentPlan,ios_upgrade_to:targetPlan,
        ios_upgrade_billing:billing,ios_upgrade_subscription_id:sub.id,
        ios_upgrade_target_price_id:targetPrice},
      product:'plan_upgrade',priceId:upgrade.priceId,quantity:1,
      cents:difference,name:`Alygnn ${currentPlan} to ${targetPlan} upgrade`,
      promotionCodeId:resolvedPromotion.promotion.id
    });
    if(!native.payment_sheet||!native.client_secret)throw new Error('Stripe did not prepare the discounted upgrade payment sheet.');
    return{
      change:'upgrade_payment_required',effective:'after_payment',
      fixed_difference_cents:difference,amount_due_now_cents:native.amount_total_cents,
      amount_due_cents:native.amount_total_cents,amount_paid_cents:0,
      current_plan:currentPlan,target_plan:targetPlan,billing_period:billing,
      next_renewal_amount_cents:targetCatalog.cents,...native
    };
  }

  const successUrl=allowedReturnUrl(
    input.success_url,
    `https://alygnn.com/employer-dashboard.html?payment=upgrade-success&plan=${encodeURIComponent(targetPlan)}&billing=${encodeURIComponent(billing)}`
  );
  const cancelUrl=allowedReturnUrl(
    input.cancel_url,
    'https://alygnn.com/employer-account.html?billing=upgrade-cancelled'
  );

  const params={
    mode:'payment',
    customer:customerId,
    success_url:successUrl,
    cancel_url:cancelUrl,
    client_reference_id:employerId,
    'line_items[0][price]':upgrade.priceId,
    'line_items[0][quantity]':1,
    'automatic_tax[enabled]':'true',
    billing_address_collection:'auto'
  };
  if(amountDue>0 && input.save_payment_method===true){
    params['payment_intent_data[setup_future_usage]']='off_session';
  }

  if(resolvedPromotion?.promotion?.id){
    params['discounts[0][promotion_code]']=resolvedPromotion.promotion.id;
  }else{
    params.allow_promotion_codes='true';
  }

  Object.entries(metadata).forEach(([key,value])=>{
    if(value===undefined||value===null||value==='')return;
    params[`metadata[${key}]`]=value;
    if(amountDue>0)params[`payment_intent_data[metadata][${key}]`]=value;
  });

  if(input.source==='ios_external_browser'){
    configureIosUpgradeReturn(params);
  }
  const checkout=await stripeCreateCheckout(params);

  return{
    change:'upgrade_payment_required',
    effective:'after_payment',
    fixed_difference_cents:difference,
    amount_due_now_cents:amountDue,
    amount_due_cents:amountDue,
    amount_paid_cents:0,
    hosted_invoice_url:checkout.url,
    checkout_url:checkout.url,
    checkout_session_id:checkout.id,
    payment_status:'unpaid',
    billing_period:billing,
    current_plan:currentPlan,
    target_plan:targetPlan,
    next_renewal_amount_cents:targetCatalog.cents,
    stripe_upgrade_price_id:upgrade.priceId,
    stripe_target_plan_price_id:targetPrice
  };
}

function stripeCustomerId(sub,ent){
  return (
    (typeof sub?.customer==='string' ? sub.customer : sub?.customer?.id) ||
    ent?.stripe_plan_customer_id ||
    null
  );
}

function normalizePaymentMethod(pm){
  if(!pm || typeof pm!=='object')return null;

  if(pm.type==='card' && pm.card){
    return {
      type:'card',
      brand:String(pm.card.brand||'card').toLowerCase(),
      last4:String(pm.card.last4||''),
      exp_month:Number(pm.card.exp_month||0)||null,
      exp_year:Number(pm.card.exp_year||0)||null
    };
  }

  return {
    type:String(pm.type||'payment_method'),
    brand:String(pm.type||'payment method'),
    last4:'',
    exp_month:null,
    exp_year:null
  };
}

// Display-only: Stripe uses a trial boundary for a prepaid quarterly upgrade.
// Keep genuine trial invoices and the original Stripe receipt untouched.
function billingInvoiceDescription(invoice,sub){
  if(invoice?.metadata?.alygnn_receipt_kind==='historical_zero_v1')return String(invoice.description||'Alygnn historical purchase').replace(/ — historical \$0 purchase$/,'');
  const line=invoice?.lines?.data?.[0];
  const original=line?.description||invoice?.description||null;
  if(invoice?.billing_reason!=='subscription_update'||invoice?.status!=='paid'||
     Number(invoice.total)!==0||Number(invoice.amount_paid)!==0||
     !/^free trial\b/i.test(String(original||''))||invoice.lines?.has_more||
     invoice.lines?.data?.length!==1)return original;
  const ref=invoice.parent?.subscription_details?.subscription??invoice.subscription;
  const subscriptionId=typeof ref==='string'?ref:ref?.id;
  const snapshot=invoice.parent?.subscription_details?.metadata??invoice.subscription_details?.metadata;
  const priceRef=line?.pricing?.price_details?.price??line?.price;
  const priceId=typeof priceRef==='string'?priceRef:priceRef?.id;
  const plan=Object.keys(MANAGE_CATALOG.quarterly).find(key=>MANAGE_CATALOG.quarterly[key].priceId===priceId);
  if(!subscriptionId||!plan)return original;
  const matches=m=>!!m?.alygnn_prepaid_upgrade_session&&m.billing==='quarterly'&&m.plan===plan&&
    Number(m.alygnn_prepaid_upgrade_end)>0&&Number(m.alygnn_prepaid_upgrade_end)===Number(line?.period?.end);
  if(!matches(snapshot)&&!(sub?.id===subscriptionId&&matches(sub.metadata)))return original;
  return `${plan.charAt(0).toUpperCase()+plan.slice(1)} Quarterly — prepaid term (no additional charge)`;
}

async function customerSnapshot(customerId,sub){
  if(!customerId)return {
    customer_id:null,
    email:null,
    payment_method:null,
    invoices:[]
  };

  let customer=null;
  try{
    customer=await manageStripe(
      'GET',
      'customers/'+encodeURIComponent(customerId),
      {'expand[]':'invoice_settings.default_payment_method'}
    );
  }catch(error){
    console.warn('Could not load Stripe customer:',error?.message||error);
  }

  let pm=
    customer?.invoice_settings?.default_payment_method ||
    sub?.default_payment_method ||
    null;

  if(typeof pm==='string'){
    try{
      pm=await manageStripe(
        'GET',
        'payment_methods/'+encodeURIComponent(pm)
      );
    }catch(error){
      console.warn('Could not load Stripe payment method:',error?.message||error);
      pm=null;
    }
  }

  // A saved card can exist without being the customer's invoice default.
  // The website's billing portal lists these attached methods; surface one
  // on the app/website summary instead of incorrectly saying no card exists.
  if(!pm?.card){
    try{
      const cards=await manageStripe('GET','payment_methods',{
        customer:customerId,type:'card',limit:30
      });
      const attached=(cards?.data||[]).filter(row=>
        row?.type==='card' && row?.card &&
        String(row?.customer||'')===String(customerId)
      );
      attached.sort((a,b)=>Number(b.created||0)-Number(a.created||0));
      if(attached.length)pm=attached[0];
    }catch(error){
      console.warn('Could not list saved cards:',error?.message||error);
    }
  }

  let invoices=[];
  try{
    const result=await manageStripe('GET','invoices',{
      customer:customerId,
      limit:8
    });

    invoices=(result?.data||[]).map(invoice=>{
      const taxCents=(invoice.total_tax_amounts||[]).reduce(
        (sum,row)=>sum+Number(row?.amount||0),
        0
      );
      return {
        id:invoice.id,
        number:invoice.number||null,
        created:invoice.created
          ? new Date(Number(invoice.created)*1000).toISOString()
          : null,
        status:String(invoice.status||'').toLowerCase(),
        amount_paid_cents:Number(invoice.amount_paid||0),
        amount_due_cents:Number(invoice.amount_due||0),
        subtotal_cents:Number(invoice.subtotal||0),
        tax_cents:taxCents,
        total_cents:Number(invoice.total||invoice.amount_due||invoice.amount_paid||0),
        currency:String(invoice.currency||'usd').toLowerCase(),
        hosted_invoice_url:invoice.hosted_invoice_url||null,
        invoice_pdf:invoice.invoice_pdf||null,
        description:billingInvoiceDescription(invoice,sub),
        payment_kind:'invoice'
      };
    });
  }catch(error){
    console.warn('Could not load Stripe invoice history:',error?.message||error);
  }

  return {
    customer_id:customerId,
    email:customer?.email||null,
    payment_method:normalizePaymentMethod(pm),
    invoices
  };
}


function oneTimePaymentLabel(product,metadata={}){
  const key=String(product||'').toLowerCase();
  if(key==='job_boost')return 'Job Boost';
  if(key==='weekly_slot')return 'Weekly Job Slot';
  if(key==='additional_slot'||key==='single_job')return 'Second Job Slot';
  if(key==='plan_upgrade'){
    if(metadata?.quarterly_prepaid_upgrade==='v1'&&metadata?.current_plan==='growth'&&metadata?.target_plan==='scale'&&metadata?.current_billing==='monthly'&&metadata?.billing==='quarterly')return 'Growth → Scale Quarterly Upgrade';
    const target=String(metadata?.target_plan||metadata?.plan||'').trim();
    return target
      ? `Plan upgrade to ${target.charAt(0).toUpperCase()+target.slice(1)}`
      : 'Plan upgrade';
  }
  if(key==='team_seat')return 'Extra Team Seat';
  return 'Alygnn payment';
}

async function stripeCheckoutForPaymentIntent(paymentIntentId){
  if(!paymentIntentId)return null;
  try{
    const result=await manageStripe('GET','checkout/sessions',{
      payment_intent:paymentIntentId,
      limit:1
    });
    return (result?.data||[])[0]||null;
  }catch(error){
    console.warn(
      'Could not load Stripe Checkout session for payment:',
      error?.message||error
    );
    return null;
  }
}

async function employerJobSnapshot(jobIds){
  const ids=[...new Set(
    (jobIds||[]).map(value=>String(value||'').trim()).filter(Boolean)
  )];

  if(!ids.length)return new Map();

  const url=new URL(manageBase()+'/rest/v1/jobs');
  url.searchParams.set('id',`in.(${ids.join(',')})`);
  url.searchParams.set(
    'select',
    'id,title,status,boosted_until,created_at,updated_at'
  );

  const response=await fetch(url,{headers:manageServiceHeaders()});
  const rows=await response.json().catch(()=>[]);

  if(!response.ok){
    console.warn(
      'Could not load job names for billing history:',
      rows?.message||rows?.error||response.status
    );
    return new Map();
  }

  return new Map(
    (Array.isArray(rows)?rows:[]).map(row=>[String(row.id),row])
  );
}

async function employerOneTimePayments(employerId){
  const safeEmployer=String(employerId||'').replace(/"/g,'').trim();
  if(!safeEmployer)return [];

  let result=null;
  try{
    result=await manageStripe(
      'GET',
      'payment_intents/search',
      {
        query:`metadata["employer_id"]:"${safeEmployer}"`,
        limit:25
      }
    );
  }catch(error){
    console.warn(
      'Could not load one-time Stripe payment history:',
      error?.message||error
    );
    return [];
  }

  const raw=(result?.data||[]).filter(payment=>{
    if(payment?.invoice)return false;
    const product=String(payment?.metadata?.product||'').toLowerCase();
    return !!product;
  });

  const jobIds=raw
    .map(payment=>payment?.metadata?.job_id)
    .filter(Boolean);

  const jobs=await employerJobSnapshot(jobIds);
  const payments=[];

  for(const payment of raw){
    const metadata=payment?.metadata||{};
    const product=String(metadata.product||'').toLowerCase();
    const checkout=await stripeCheckoutForPaymentIntent(payment.id);

    const subtotal=Number(
      checkout?.amount_subtotal ??
      payment?.amount ??
      0
    );

    const total=Number(
      checkout?.amount_total ??
      payment?.amount_received ??
      payment?.amount ??
      0
    );

    const tax=Number(
      checkout?.total_details?.amount_tax ??
      Math.max(0,total-subtotal)
    );

    const jobId=String(metadata.job_id||'').trim()||null;
    const job=jobId?jobs.get(jobId):null;
    const days=Math.max(
      0,
      Number.parseInt(metadata.days||'0',10)||0
    );

    payments.push({
      id:payment.id,
      created:payment.created
        ? new Date(Number(payment.created)*1000).toISOString()
        : null,
      status:String(payment.status||'').toLowerCase(),
      currency:String(payment.currency||'usd').toLowerCase(),
      description:oneTimePaymentLabel(product,metadata),
      product,
      subtotal_cents:subtotal,
      tax_cents:tax,
      total_cents:total,
      amount_paid_cents:Number(payment.amount_received||total||0),
      receipt_url:
        (typeof payment?.latest_charge==='object'
          ? payment.latest_charge?.receipt_url
          : null) || null,
      checkout_session_id:checkout?.id||null,
      payment_kind:'one_time',
      job_id:jobId,
      job_title:job?.title||null,
      job_status:job?.status||null,
      boosted_until:job?.boosted_until||null,
      days
    });
  }

  payments.sort((a,b)=>{
    const at=a?.created?new Date(a.created).getTime():0;
    const bt=b?.created?new Date(b.created).getTime():0;
    return bt-at;
  });

  return payments;
}

function calculateNextPlanCharge(ent,sub){
  if(ent?.test_mode===true && !sub) return 0;
  const currentPlan=subscriptionPlan(ent,sub);
  const billing=subscriptionBilling(ent,sub);

  if(
    sub?.cancel_at_period_end===true ||
    (
      String(ent?.pending_plan||'').toLowerCase()==='free' &&
      !!ent?.pending_plan_effective_at
    )
  ){
    return 0;
  }

  const pending=String(ent?.pending_plan||'').toLowerCase();
  const pendingBilling=String(
    ent?.pending_billing_period||billing
  ).toLowerCase();

  if(MANAGE_CATALOG[pendingBilling]?.[pending]){
    return MANAGE_CATALOG[pendingBilling][pending].cents;
  }

  return MANAGE_CATALOG[billing]?.[currentPlan]?.cents ??
    Number(ent?.plan_amount_cents||0);
}

// Billing history must include Stripe customers used for extra team seats.
// These subscriptions can have a separate customer from the plan/second slot.
// Read only; never changes subscriptions, invoices, or entitlements.
async function teamSeatBillingCustomerIds(employerId){
  const safeEmployer=String(employerId||'').replace(/"/g,'').trim();
  if(!safeEmployer)return [];
  try{
    const result=await manageStripe('GET','subscriptions/search',{
      query:`metadata["employer_id"]:"${safeEmployer}" AND metadata["product"]:"team_seat"`,
      limit:100
    });
    return [...new Set((result?.data||[])
      .map(sub=>typeof sub?.customer==='string'?sub.customer:sub?.customer?.id)
      .filter(Boolean))];
  }catch(error){
    console.warn('Could not load team-seat customers for billing history:',error?.message||error);
    return [];
  }
}

// Read-only history of hosted one-time Checkouts, including $0 promo orders.
// Stripe may create a different Customer for each Checkout. Email is used only
// for discovery: ownership is ALWAYS checked against Checkout metadata.
// Historical $0 invoices are issued explicitly by an administrator, never by
// a billing-history request. Verify the exact Checkout and invoice metadata.
async function historicalCheckoutInvoice(checkout,employerId,knownCustomerIds){
  const meta=checkout.metadata||{};
  if(meta.source!=='ios_external_browser'||!['weekly_slot','plan_upgrade'].includes(meta.product)||
     checkout.amount_total!==0||!['paid','no_payment_required'].includes(checkout.payment_status)||
     checkout.currency!=='usd'||checkout.invoice||!/^cs_(live|test)_[A-Za-z0-9]+$/.test(checkout.id)||
     !/^[A-Za-z0-9-]+$/.test(employerId))return null;
  const query=`metadata['alygnn_receipt_checkout']:'${checkout.id}' AND metadata['alygnn_receipt_employer']:'${employerId}'`;
  const result=await manageStripe('GET','invoices/search',{query,limit:10});
  const customer=typeof checkout.customer==='string'?checkout.customer:checkout.customer?.id;
  const allowed=new Set([customer,...knownCustomerIds].filter(Boolean));
  const matches=(result.data||[]).filter(i=>
    i.metadata?.alygnn_receipt_checkout===checkout.id&&i.metadata?.alygnn_receipt_employer===employerId&&
    i.metadata?.alygnn_receipt_kind==='historical_zero_v1'&&i.livemode===checkout.livemode&&
    allowed.has(typeof i.customer==='string'?i.customer:i.customer?.id)&&
    i.status==='paid'&&i.currency==='usd'&&i.total===0&&i.amount_due===0&&i.amount_paid===0&&
    i.hosted_invoice_url);
  return matches.length===1?matches[0]:null;
}

async function employerHostedOneTimeCheckouts(user,knownCustomerIds=[]){
  const employerId=String(user?.id||'').trim();
  if(!employerId)return [];
  const customerIds=new Set(knownCustomerIds.filter(Boolean));
  try{
    if(user?.email){
      let cursor='';
      for(let page=0;page<3;page++){
        const params={email:String(user.email),limit:100};
        if(cursor)params.starting_after=cursor;
        const result=await manageStripe('GET','customers',params);
        const rows=result?.data||[];
        rows.forEach(c=>{if(c?.id&&!c.deleted)customerIds.add(c.id);});
        if(!result?.has_more||!rows.length)break;
        cursor=rows[rows.length-1].id;
      }
    }
  }catch(error){
    console.warn('Could not discover checkout billing customers:',error?.message||error);
  }

  const sessions=new Map();
  for(const customerId of customerIds){
    try{
      let cursor='';
      for(let page=0;page<3;page++){
        const params={customer:customerId,limit:100};
        if(cursor)params.starting_after=cursor;
        const result=await manageStripe('GET','checkout/sessions',params);
        const rows=result?.data||[];
        for(const checkout of rows){
          const meta=checkout?.metadata||{};
          if(String(meta.employer_id||'')!==employerId)continue;
          if(!['weekly_slot','job_boost','plan_upgrade'].includes(String(meta.product||'').toLowerCase()))continue;
          if(checkout.mode!=='payment'||checkout.status!=='complete')continue;
          if(!['paid','no_payment_required'].includes(String(checkout.payment_status||'')))continue;
          sessions.set(checkout.id,checkout);
        }
        if(!result?.has_more||!rows.length)break;
        cursor=rows[rows.length-1].id;
      }
    }catch(error){
      console.warn('Could not read one-time Checkout history for customer:',error?.message||error);
    }
  }

  // Zero-dollar one-time Checkout often has neither a Stripe Customer nor a
  // PaymentIntent. Searching only per-customer sessions misses those completed
  // purchases. Read the most recent account Checkouts as a bounded fallback,
  // then require the authenticated employer ID in Stripe metadata. This is
  // strictly billing-history retrieval, never payment fulfillment.
  try{
    let cursor='';
    const cutoff=Math.floor(Date.now()/1000)-90*24*60*60;
    for(let page=0;page<8;page++){
      const params={limit:100,'created[gte]':cutoff};
      if(cursor)params.starting_after=cursor;
      const result=await manageStripe('GET','checkout/sessions',params);
      const rows=result?.data||[];
      for(const checkout of rows){
        const meta=checkout?.metadata||{};
        if(String(meta.employer_id||'')!==employerId)continue;
        if(!['weekly_slot','job_boost','plan_upgrade'].includes(String(meta.product||'').toLowerCase()))continue;
        if(checkout.mode!=='payment'||checkout.status!=='complete')continue;
        if(!['paid','no_payment_required'].includes(String(checkout.payment_status||'')))continue;
        sessions.set(checkout.id,checkout);
      }
      if(!result?.has_more||!rows.length)break;
      cursor=rows[rows.length-1].id;
    }
  }catch(error){
    console.warn('Could not load uncoupled one-time Checkout history:',error?.message||error);
  }

  const jobIds=[...sessions.values()].map(c=>c.metadata?.job_id).filter(Boolean);
  const jobs=await employerJobSnapshot(jobIds);
  // A completed Checkout is already verified against the employer metadata above.
  // Fetch existing receipt documents only; never create a charge or invoice here.
  return Promise.all([...sessions.values()].map(async checkout=>{
    const meta=checkout.metadata||{};
    let invoiceId=typeof checkout.invoice==='string'?checkout.invoice:checkout.invoice?.id;
    const intentId=typeof checkout.payment_intent==='string'?checkout.payment_intent:checkout.payment_intent?.id;
    let invoice=typeof checkout.invoice==='object'?checkout.invoice:null;
    let receiptUrl=null;
    try{
      if(invoiceId&&!invoice?.hosted_invoice_url&&!invoice?.invoice_pdf){
        invoice=await manageStripe('GET','invoices/'+encodeURIComponent(invoiceId));
      }
    }catch(error){console.warn('Could not retrieve Checkout invoice:',error?.message||error);}
    if(!invoiceId){
      try{
        const historical=await historicalCheckoutInvoice(checkout,employerId,knownCustomerIds);
        if(historical){invoice=historical;invoiceId=historical.id;}
      }catch(error){console.warn('Could not look up historical Checkout invoice:',error?.message||error);}
    }
    if(intentId&&!invoice?.hosted_invoice_url&&!invoice?.invoice_pdf){
      try{
        // Stripe only supports one value for this expansion in manageStripe.
        const intent=await manageStripe('GET','payment_intents/'+encodeURIComponent(intentId),{'expand[]':'latest_charge'});
        const charge=typeof intent.latest_charge==='string'
          ?await manageStripe('GET','charges/'+encodeURIComponent(intent.latest_charge))
          :intent.latest_charge;
        if(charge?.paid===true)receiptUrl=charge.receipt_url||null;
      }catch(error){console.warn('Could not retrieve Checkout charge receipt:',error?.message||error);}
    }
    const product=String(meta.product||'').toLowerCase();
    const jobId=String(meta.job_id||'').trim()||null;
    const job=jobId?jobs.get(jobId):null;
    const subtotal=Number(checkout.amount_subtotal||0);
    const total=Number(checkout.amount_total||0);
    const tax=Number(checkout.total_details?.amount_tax||0);
    const discount=Number(checkout.total_details?.amount_discount||0);
    return {
      id:checkout.id,checkout_session_id:checkout.id,
      stripe_invoice_id:invoiceId||null,
      hosted_invoice_url:invoice?.hosted_invoice_url||null,
      invoice_pdf:invoice?.invoice_pdf||null,receipt_url:receiptUrl,
      payment_intent_id:typeof checkout.payment_intent==='string'?checkout.payment_intent:checkout.payment_intent?.id||null,
      created:checkout.created?new Date(Number(checkout.created)*1000).toISOString():null,
      status:'succeeded',currency:String(checkout.currency||'usd').toLowerCase(),
      description:oneTimePaymentLabel(product,meta),product,
      subtotal_cents:subtotal,discount_cents:discount,tax_cents:tax,total_cents:total,
      amount_paid_cents:total,payment_kind:'checkout',
      job_id:jobId,job_title:job?.title||null,job_status:job?.status||null,
      boosted_until:job?.boosted_until||null,days:Number.parseInt(meta.days||'0',10)||0
    };
  }));
}

async function billingAccountSummary(user,ent,planSub,secondSub){
  const teamSeatCustomerIds=await teamSeatBillingCustomerIds(user?.id);
  const ids=[
    stripeCustomerId(planSub,ent),
    typeof secondSub?.customer==='string'
      ? secondSub.customer
      : secondSub?.customer?.id,
    ...teamSeatCustomerIds
  ].filter(Boolean);

  // Card-only/$0 checkouts may create a billing customer before a
  // subscription is associated with the employer entitlement.
  try{
    const savedCustomer=await findStripeCustomerForEmployer(user?.id);
    if(savedCustomer?.id)ids.push(savedCustomer.id);
  }catch(error){
    console.warn('Could not resolve saved-card customer:',error?.message||error);
  }

  const uniqueIds=[...new Set(ids)];
  const snapshots=[];

  for(const customerId of uniqueIds){
    const related=
      stripeCustomerId(planSub,ent)===customerId
        ? planSub
        : secondSub;

    snapshots.push(
      await customerSnapshot(customerId,related)
    );
  }

  const paymentMethod=
    snapshots.map(row=>row.payment_method).find(Boolean) ||
    null;

  const stripeEmail=
    snapshots.map(row=>row.email).find(Boolean) ||
    null;

  const invoices=[];
  const seen=new Set();

  for(const snap of snapshots){
    for(const invoice of snap.invoices||[]){
      if(!invoice?.id || seen.has(invoice.id))continue;
      seen.add(invoice.id);
      invoices.push(invoice);
    }
  }

  invoices.sort((a,b)=>{
    const at=a?.created?new Date(a.created).getTime():0;
    const bt=b?.created?new Date(b.created).getTime():0;
    return bt-at;
  });

  const [intentPayments,checkoutPayments]=await Promise.all([
    employerOneTimePayments(user?.id),
    employerHostedOneTimeCheckouts(user,uniqueIds)
  ]);
  const checkoutIntentIds=new Set(checkoutPayments.map(p=>p.payment_intent_id).filter(Boolean));
  const oneTimePayments=[
    ...checkoutPayments,
    ...intentPayments.filter(p=>!checkoutIntentIds.has(p.id))
  ].sort((a,b)=>new Date(b.created||0)-new Date(a.created||0));

  return {
    billing_email:stripeEmail||user?.email||null,
    payment_method:paymentMethod,
    invoices:invoices.slice(0,12),
    one_time_payments:oneTimePayments.slice(0,25),
    stripe_customer_count:uniqueIds.length,
    next_plan_charge_cents:calculateNextPlanCharge(ent,planSub)
  };
}


async function syncPlanUpgradePayment({user,paymentIntentId}){
  const paymentId=String(paymentIntentId||'').trim();
  if(!paymentId){
    const error=new Error('Missing Stripe payment intent.');
    error.status=400;
    throw error;
  }

  const payment=await manageStripe(
    'GET',
    'payment_intents/'+encodeURIComponent(paymentId)
  );

  const meta=payment?.metadata||{};
  const employerId=String(meta.employer_id||'').trim();
  const product=String(meta.product||'').toLowerCase();

  if(product!=='plan_upgrade'){
    const error=new Error('This payment is not an Alygnn plan upgrade.');
    error.status=400;
    throw error;
  }

  if(employerId!==String(user.id)){
    const error=new Error('This upgrade payment does not belong to this employer account.');
    error.status=403;
    throw error;
  }

  if(String(payment.status||'').toLowerCase()!=='succeeded'){
    const error=new Error('Stripe has not confirmed this payment yet.');
    error.status=409;
    throw error;
  }

  const targetPlan=String(meta.target_plan||'').toLowerCase();
  const billing=String(meta.billing||'monthly').toLowerCase();
  const subscriptionId=String(meta.subscription_id||'').trim();
  const targetPrice=String(meta.target_price_id||'').trim();

  if(
    !['launch','growth','scale'].includes(targetPlan) ||
    !['monthly','quarterly'].includes(billing) ||
    !subscriptionId ||
    !targetPrice
  ){
    const error=new Error('The upgrade payment is missing required plan metadata.');
    error.status=400;
    throw error;
  }

  const ent=await getEntitlement(user.id);
  const existingPlan=exactPlan(ent);

  if(existingPlan===targetPlan){
    return{
      ok:true,
      change:'upgrade_applied',
      effective:'immediate',
      target_plan:targetPlan,
      billing_period:billing,
      already_applied:true
    };
  }

  let sub=await manageStripe(
    'GET',
    'subscriptions/'+encodeURIComponent(subscriptionId)
  );

  const paymentMethodId=
    typeof payment?.payment_method==='string'
      ?payment.payment_method
      :payment?.payment_method?.id||null;

  if(paymentMethodId){
    const customerId=
      typeof sub?.customer==='string'
        ?sub.customer
        :sub?.customer?.id||null;

    sub=await manageStripe(
      'POST',
      'subscriptions/'+encodeURIComponent(subscriptionId),
      {
        default_payment_method:paymentMethodId
      }
    );

    if(customerId){
      await manageStripe(
        'POST',
        'customers/'+encodeURIComponent(customerId),
        {
          'invoice_settings[default_payment_method]':paymentMethodId
        }
      );
    }
  }

  await applyPaidFixedUpgrade({
    employerId:user.id,
    sub,
    targetPlan,
    billing,
    targetPrice
  });

  return{
    ok:true,
    change:'upgrade_applied',
    effective:'immediate',
    target_plan:targetPlan,
    billing_period:billing,
    already_applied:false
  };
}

// Recover a verified, completed plan Checkout if the webhook has not yet
// recorded the subscription in Supabase. Applies to full-price and $0 promos.
// Never trusts a plan, amount, or entitlement supplied by the browser.
async function syncCompletedPlanCheckout({user,checkoutSessionId}){
  const id=String(checkoutSessionId||'').trim();
  if(!/^cs_(?:live|test)_[A-Za-z0-9]+$/.test(id)){
    const error=new Error('Invalid Stripe checkout session ID.');error.status=400;throw error;
  }
  const checkout=await manageStripe('GET','checkout/sessions/'+encodeURIComponent(id));
  const meta=checkout?.metadata||{};
  if(String(meta.employer_id||'')!==String(user.id)){
    const error=new Error('Checkout does not belong to this employer.');error.status=403;throw error;
  }
  if(checkout.mode!=='subscription'||meta.product!=='job_plan'||
     checkout.status!=='complete'||!checkout.subscription){
    const error=new Error('This is not a completed plan subscription Checkout.');error.status=409;throw error;
  }
  const sub=await manageStripe('GET','subscriptions/'+encodeURIComponent(checkout.subscription),{
    'expand[]':'items.data.price'
  });
  if(String(sub.metadata?.employer_id||'')!==String(user.id)||
     String(sub.metadata?.product||'')!=='job_plan'){
    const error=new Error('Stripe subscription ownership could not be verified.');error.status=403;throw error;
  }
  const customerId=typeof sub.customer==='string'?sub.customer:sub.customer?.id;
  const checkoutCustomer=typeof checkout.customer==='string'?checkout.customer:checkout.customer?.id;
  if(!customerId||customerId!==checkoutCustomer){
    const error=new Error('Checkout customer and subscription do not match.');error.status=409;throw error;
  }
  const status=String(sub.status||'').toLowerCase();
  if(!['active','trialing','past_due'].includes(status)){
    const error=new Error('The Stripe subscription is not active yet.');error.status=409;throw error;
  }
  const price=sub.items?.data?.[0]?.price;
  const priceId=typeof price==='string'?price:price?.id;
  const allowed=Object.entries(MANAGE_CATALOG).flatMap(([billing,plans])=>
    Object.entries(plans).map(([plan,value])=>({billing,plan,value})));
  const match=allowed.find(row=>row.value.priceId===priceId);
  if(!match||String(meta.plan||'').toLowerCase()!==match.plan||
     String(meta.billing||'').toLowerCase()!==match.billing){
    const error=new Error('Subscription price does not match the purchased plan.');error.status=409;throw error;
  }
  const ent=await getEntitlement(user.id);
  const existingId=String(ent.stripe_plan_subscription_id||'');
  if(existingId&&existingId!==sub.id){
    const other=await manageStripe('GET','subscriptions/'+encodeURIComponent(existingId));
    if(subscriptionIsActive(other)){
      const error=new Error('Another active plan subscription is already linked to this account.');
      error.status=409;throw error;
    }
  }
  const endUnix=stripePeriodEndUnix(sub);
  const patch={
    employer_id:user.id,
    plan:match.plan==='launch'?'business':'enterprise',
    test_plan:match.plan,test_mode:false,subscription_status:status,
    billing_period:match.billing,slot_limit:match.value.slots,
    plan_amount_cents:match.value.cents,
    urgently_hiring:['growth','scale'].includes(match.plan),
    alygnn_recommended:match.plan==='scale',
    current_period_end:endUnix?new Date(endUnix*1000).toISOString():null,
    stripe_plan_subscription_id:sub.id,stripe_plan_customer_id:customerId,
    stripe_plan_schedule_id:null,
    pending_plan:null,pending_billing_period:null,pending_plan_effective_at:null,
    updated_at:new Date().toISOString()
  };
  const response=await fetch(manageBase()+'/rest/v1/employer_entitlements?on_conflict=employer_id',{
    method:'POST',headers:manageServiceHeaders({Prefer:'resolution=merge-duplicates,return=minimal'}),
    body:JSON.stringify(patch)
  });
  if(!response.ok)throw new Error('Could not synchronize paid plan: '+await response.text());
  return{ok:true,synced:true,plan:match.plan,billing:match.billing,subscription_status:status};
}

async function syncCompletedPlanUpgradeCheckout({user,checkoutSessionId}){
  const id=String(checkoutSessionId||'').trim();
  if(!/^cs_(test_|live_)[A-Za-z0-9]+$/.test(id)){
    const error=new Error('Invalid Stripe checkout session ID.');error.status=400;throw error;
  }
  const checkout=await manageStripe('GET','checkout/sessions/'+encodeURIComponent(id));
  const meta=checkout?.metadata||{};
  if(String(meta.employer_id||'')!==String(user.id)){
    const error=new Error('This checkout belongs to another account.');error.status=403;throw error;
  }
  if(checkout.mode!=='payment'||checkout.status!=='complete'||
     !['paid','no_payment_required'].includes(String(checkout.payment_status))){
    const error=new Error('Stripe has not confirmed this checkout yet.');error.status=409;throw error;
  }
  const kind=String(meta.product||'');
  const current=String(meta.current_plan||'').toLowerCase();
  const target=String(meta.target_plan||'').toLowerCase();
  const billing=String(meta.billing||'').toLowerCase();
  if(!['test_plan_upgrade','plan_upgrade'].includes(kind) ||
     !MANAGE_CATALOG[billing]?.[target] ||
     !MANAGE_CATALOG[billing]?.[current] ||
     MANAGE_CATALOG[billing][target].rank<=MANAGE_CATALOG[billing][current].rank){
    const error=new Error('Checkout is not a valid Alygnn plan upgrade.');error.status=409;throw error;
  }
  const ent=await getEntitlement(user.id);
  if(kind==='test_plan_upgrade'){
    if(Number(checkout.amount_total)!==0||checkout.payment_status!=='no_payment_required'){
      const error=new Error('A test upgrade requires a confirmed $0 checkout.');error.status=409;throw error;
    }
    if(ent.test_mode!==true){
      if(exactPlan(ent)===target)return{ok:true,change:'upgrade_applied',target_plan:target,already_applied:true};
      const error=new Error('This account is no longer in test mode.');error.status=409;throw error;
    }
    if(meta.source==='ios_external_browser' && (billingPeriod(ent)!==billing || Date.parse(ent.current_period_end)!==Date.parse(meta.current_period_end) || !entitlementLooksActive(ent)))throw Object.assign(new Error('The test access term changed or expired.'),{status:409});
    if(exactPlan(ent)!==current && exactPlan(ent)!==target){
      const error=new Error('The account plan changed since this checkout.');error.status=409;throw error;
    }
    if(exactPlan(ent)!==target){
      const item=MANAGE_CATALOG[billing][target];
      await patchEntitlement(user.id,{
        plan:target==='launch'?'business':'enterprise',test_plan:target,
        test_mode:true,subscription_status:'active',billing_period:billing,
        slot_limit:item.slots,plan_amount_cents:item.cents,
        urgently_hiring:['growth','scale'].includes(target),alygnn_recommended:target==='scale',
        pending_plan:null,pending_billing_period:null,pending_plan_effective_at:null,
        stripe_plan_schedule_id:null
        // Keep current_period_end unchanged; test access does not auto-renew.
      });
    }
    return{ok:true,change:'upgrade_applied',target_plan:target,test_mode:true,
      test_access_expires_at:ent.current_period_end||null,already_applied:exactPlan(ent)===target};
  }
  const subscriptionId=String(meta.subscription_id||'').trim();
  const targetPrice=String(meta.target_price_id||'').trim();
  if(!subscriptionId||!targetPrice){
    const error=new Error('The completed upgrade is missing subscription details.');error.status=409;throw error;
  }
  let sub=await manageStripe('GET','subscriptions/'+encodeURIComponent(subscriptionId));
  if(meta.source==='ios_external_browser'&&meta.cross_billing_checkout==='true'){
    const expectedId=CROSS_BILLING_PRICE_IDS[`${current}:monthly:${target}:quarterly`];
    const expectedCents=MANAGE_CATALOG.quarterly?.[target]?.cents-MANAGE_CATALOG.monthly?.[current]?.cents;
    const actualCustomer=typeof checkout.customer==='string'?checkout.customer:checkout.customer?.id;
    const subCustomer=typeof sub.customer==='string'?sub.customer:sub.customer?.id;
    if(meta.quarterly_prepaid_upgrade!=='v1'||meta.current_billing!=='monthly'||billing!=='quarterly'||!expectedId||meta.upgrade_price_id!==expectedId||Number(checkout.amount_subtotal)!==expectedCents||Number(meta.fixed_difference_cents)!==expectedCents||targetPrice!==MANAGE_CATALOG.quarterly[target].priceId||!actualCustomer||actualCustomer!==subCustomer||String(sub.metadata?.employer_id||'')!==String(user.id)||String(ent.stripe_plan_subscription_id||'')!==sub.id)throw Object.assign(new Error('The completed quarterly upgrade could not be verified. Contact Alygnn before retrying.'),{status:409});
    const applied=sub.metadata?.alygnn_prepaid_upgrade_session===checkout.id&&subscriptionPlan(ent,sub)===target&&subscriptionBilling(ent,sub)===billing&&exactPlan(ent)===target&&billingPeriod(ent)===billing&&subscriptionIsActive(sub)&&Date.parse(ent.current_period_end)===stripePeriodEndUnix(sub)*1000;
    if(!applied)return {ok:true,change:'upgrade_pending_activation',target_plan:target,billing_period:billing};
    return {ok:true,change:'upgrade_applied',target_plan:target,billing_period:billing,already_applied:true};
  }
  if(meta.source==='ios_external_browser'){
    const expected=fixedUpgradePrice(current,target,billing);
    const actualCustomer=typeof checkout.customer==='string'?checkout.customer:checkout.customer?.id;
    const subCustomer=typeof sub.customer==='string'?sub.customer:sub.customer?.id;
    if(!expected||meta.upgrade_price_id!==expected.priceId||targetPrice!==MANAGE_CATALOG[billing][target].priceId||Number(checkout.amount_subtotal)!==expected.cents||!actualCustomer||actualCustomer!==subCustomer||String(sub.metadata?.employer_id||'')!==String(user.id)||!subscriptionIsActive(sub)||subscriptionBilling(ent,sub)!==billing){
      throw Object.assign(new Error('The completed upgrade does not match the current subscription. Contact Alygnn before retrying.'),{status:409});
    }
  }
  const livePlan=subscriptionPlan(ent,sub);
  const currentPrice=typeof sub?.items?.data?.[0]?.price==='string'
    ?sub.items.data[0].price:sub?.items?.data?.[0]?.price?.id;
  if(livePlan!==current && livePlan!==target){
    const error=new Error('The account subscription changed after this checkout.');error.status=409;throw error;
  }
  if(livePlan!==target||currentPrice!==targetPrice){
    await applyPaidFixedUpgrade({employerId:user.id,sub,targetPlan:target,billing,targetPrice});
  }else if(exactPlan(ent)!==target){
    await applyPaidFixedUpgrade({employerId:user.id,sub,targetPlan:target,billing,targetPrice});
  }
  return{ok:true,change:'upgrade_applied',target_plan:target,already_applied:livePlan===target};
}

// Resolve the authenticated user's company membership for billing, never a client-supplied owner ID.
// All employers use the same logic; team permissions are verified using the user's JWT.
async function resolveAuthorizedBillingWorkspace(token,user){
  const base=manageBase();
  const anon=process.env.SUPABASE_ANON_KEY;
  if(!anon)throw Object.assign(new Error('Billing authentication is not configured.'),{status:503});
  const response=await fetch(base+'/rest/v1/rpc/get_my_team_operational_state',{
    method:'POST',
    headers:{apikey:anon,Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:'{}'
  });
  const raw=await response.json().catch(()=>null);
  if(!response.ok){
    // Do not fall back to personal billing if team membership cannot be checked.
    throw Object.assign(new Error('Could not verify your company billing access. Please retry.'),{status:503});
  }
  const runtime=Array.isArray(raw)?raw[0]:raw;
  const access=runtime?.access||{};
  if(!runtime?.has_company){
    // Legacy employer owners may not have a company row yet; retain own billing.
    return {employerId:user.id,isOwner:true,canView:true,canManage:true,companyName:null};
  }
  const isOwner=access.is_owner===true;
  const ownerId=String(access.owner_user_id||(isOwner?user.id:'')).trim();
  if(!ownerId){
    throw Object.assign(new Error('Company billing owner could not be verified.'),{status:403});
  }
  const permissions=access.permissions&&typeof access.permissions==='object'?access.permissions:{};
  const canManage=isOwner||permissions.billing_manage===true;
  const canView=isOwner||permissions.billing_view===true||canManage;
  if(!canView){
    throw Object.assign(new Error('You do not have permission to view this company billing account.'),{status:403});
  }
  return {
    employerId:ownerId,isOwner,canView,canManage,
    companyName:String(runtime?.company_name||access.company_name||runtime?.owner_profile?.company_name||'').trim()||null,
    role:String(access.role||'').trim()||null,
    ownerEmail:String(runtime?.owner_profile?.email||'').trim()||null
  };
}

async function runManageAction(res,user,input){
  const action=String(input.action||'summary').toLowerCase();
  const authenticatedUser=user;
  const context=await resolveAuthorizedBillingWorkspace(input.__authToken,user);
  if(!context.isOwner && action!=='summary' && !(action==='billing_portal' && context.canManage)){
    throw Object.assign(new Error('Only the company billing owner can perform this billing action.'),{status:403});
  }
  // All payment, entitlement and invoice lookups must use the verified company owner.
  // The owner's identity is derived from the authenticated membership RPC.
  user={...user,id:context.employerId,email:context.ownerEmail||(context.isOwner?user.email:null)};

  let ent=await getEntitlement(user.id);
  let sub=null;

  if(shouldResolveSubscription(ent)){
    try{
      sub=await resolveSubscription(user.id,ent);
    }catch(error){
      // The account page should still be able to display the employer's
      // Supabase entitlement if Stripe is temporarily unavailable. Actions
      // that actually change billing still require Stripe and must fail.
      if(action!=='summary') throw error;
      console.warn('Could not resolve Stripe subscription for billing summary:',error?.message||error);
    }
  }

  ent=await getEntitlement(user.id);

  if(action==='billing_portal'){
    let secondSlot=null;
    try{ secondSlot=await resolveSecondSlotSubscription(user.id); }catch(error){
      console.warn('Could not resolve Second Job Slot for billing portal:',error?.message||error);
    }

    const customerId=
      stripeCustomerId(sub,ent) ||
      (typeof secondSlot?.customer==='string' ? secondSlot.customer : secondSlot?.customer?.id) ||
      (await findStripeCustomerForEmployer(user.id))?.id ||
      null;

    if(!customerId){
      const error=new Error('No Stripe billing account is connected to this employer yet.');
      error.status=409;
      throw error;
    }

    const returnUrl=allowedReturnUrl(
      input.return_url,
      'https://alygnn.com/employer-account.html?billing=return'
    );
    const portal=await manageStripe('POST','billing_portal/sessions',{
      customer:customerId,
      return_url:returnUrl
    });

    return send(res,200,{ok:true,url:portal.url});
  }

  if(action==='summary'){
    console.info('Alygnn billing sync v2: summary entered',{owner:context.isOwner,has_subscription:!!sub,linked:!!sub&&ent?.stripe_plan_subscription_id===sub.id});
    /*
     * Self-heal stale scheduled-plan data.
     *
     * A canceled/terminal job-plan subscription can leave pending_plan,
     * pending_billing_period, or pending_plan_effective_at behind from an
     * earlier test downgrade. That must never make a Free account look as
     * though Launch (or another plan) will start automatically.
     */
    try{
      ent=await readStripePendingPlan(ent,sub,user.id,context.isOwner);
    }catch(error){
      console.warn('Could not verify Stripe plan schedule:',error?.message||error);
    }
    let planSummary=subscriptionSummary(ent,sub);

    const hasStalePendingPlan=
      planSummary.current_plan==='free' &&
      (
        !!ent?.pending_plan ||
        !!ent?.pending_billing_period ||
        !!ent?.pending_plan_effective_at ||
        !!ent?.stripe_plan_schedule_id
      );

    if(hasStalePendingPlan && context.isOwner){
      try{
        if(sub){
          await releaseSchedule(sub,ent);
        }
      }catch(error){
        console.warn(
          'Could not release stale plan schedule while cleaning billing summary:',
          error?.message||error
        );
      }

      await patchEntitlement(user.id,{
        stripe_plan_schedule_id:null,
        pending_plan:null,
        pending_billing_period:null,
        pending_plan_effective_at:null
      });

      ent=await getEntitlement(user.id);
      planSummary=subscriptionSummary(ent,sub);
    }

    let secondSlot=null;

    try{
      secondSlot=await resolveSecondSlotSubscription(user.id);
    }catch(error){
      console.warn(
        'Could not resolve Second Job Slot subscription:',
        error?.message||error
      );
    }

    let billingAccount={
      billing_email:user?.email||null,
      payment_method:null,
      invoices:[],
      one_time_payments:[],
      stripe_customer_count:0,
      next_plan_charge_cents:calculateNextPlanCharge(ent,sub)
    };

    try{
      billingAccount=await billingAccountSummary(
        user,
        ent,
        sub,
        secondSlot
      );
    }catch(error){
      console.warn(
        'Could not load billing account summary:',
        error?.message||error
      );
    }

    return send(res,200,{
      ok:true,
      summary:{
        ...planSummary,
        billing_access:{
          is_owner:context.isOwner,
          can_view:context.canView,
          can_manage:context.canManage,
          company_name:context.companyName,
          team_role:context.role
        },
        // Only fields required for plan display; never expose Stripe secret IDs.
        billing_entitlement:{
          plan:ent?.plan||null,
          test_plan:ent?.test_plan||null,
          test_mode:ent?.test_mode===true,
          subscription_status:ent?.subscription_status||null,
          billing_period:ent?.billing_period||null,
          slot_limit:ent?.slot_limit??null,
          addon_slot_count:ent?.addon_slot_count??null,
          addon_slots_expires_at:ent?.addon_slots_expires_at||null,
          current_period_end:ent?.current_period_end||null,
          plan_amount_cents:ent?.plan_amount_cents??null,
          pending_plan:ent?.pending_plan||null,
          pending_billing_period:ent?.pending_billing_period||null,
          pending_plan_effective_at:ent?.pending_plan_effective_at||null
        },
        second_job_slot:secondSlotSummary(secondSlot),
        billing_account:billingAccount
      }
    });
  }

  // Read-only quote. Match the amount actually charged by upgradeNow;
  // never invent a monthly-to-quarterly proration that checkout cannot collect.
  if(action==='preview_plan_change'){
    const current=subscriptionPlan(ent,sub);
    const currentBilling=subscriptionBilling(ent,sub);
    const target=String(input.target_plan||'').toLowerCase();
    const targetBilling=String(input.billing||currentBilling).toLowerCase();
    if(!subscriptionIsActive(sub)||!MANAGE_CATALOG[currentBilling]?.[current]){
      return send(res,409,{error:'No active recurring subscription was found for this account.'});
    }
    if(!MANAGE_CATALOG[targetBilling]?.[target]){
      return send(res,400,{error:'Invalid destination plan or billing period.'});
    }
    if(currentBilling!==targetBilling){
      if(MANAGE_CATALOG[targetBilling][target].rank<=MANAGE_CATALOG[currentBilling][current].rank)
        return send(res,409,{error:'Immediate cadence changes require an upgrade to a higher plan.'});
      // An unpaid invoice must not hide the price quote, but must prevent checkout.
      // This is read-only: previewing cannot modify Stripe billing.
      const quote=fixedCrossBillingQuote({ent,sub,targetPlan:target,billing:targetBilling,previewOnly:true});
      const verifiedPriceId=await verifyCrossBillingDifferencePrice({ent,sub,targetPlan:target,billing:targetBilling,quote});
      let checkoutBlocked=!!sub?.pending_update;
      let blockedReason=checkoutBlocked
        ? 'A previous subscription change is awaiting payment. Resolve the old Stripe invoice before starting another checkout.'
        : null;
      const openInvoices=await manageStripe('GET','invoices',{subscription:sub.id,status:'open',limit:100});
      if((openInvoices.data||[]).some(invoice=>Number(invoice.amount_remaining||0)>0)){
        checkoutBlocked=true;
        blockedReason='An earlier unpaid Stripe subscription invoice is still open. Resolve or void it in Stripe before starting another checkout. No new payment has been started.';
      }
      return send(res,200,{ok:true,...quote,upgrade_price_id:verifiedPriceId,current_plan:current,target_plan:target,
        billing_period:targetBilling,checkout_blocked:checkoutBlocked,blocked_reason:blockedReason});
    }
    const currentCents=MANAGE_CATALOG[currentBilling][current].cents;
    const targetCents=MANAGE_CATALOG[targetBilling][target].cents;
    if(MANAGE_CATALOG[targetBilling][target].rank<=MANAGE_CATALOG[currentBilling][current].rank){
      return send(res,409,{error:'Immediate checkout is only available for a higher plan on the same billing period.'});
    }
    const upgrade=fixedUpgradePrice(current,target,targetBilling);
    const difference=targetCents-currentCents;
    if(!upgrade||upgrade.cents!==difference){
      return send(res,409,{error:'The configured Stripe upgrade price does not match the current plan difference.'});
    }
    return send(res,200,{
      ok:true,quote_type:'fixed_plan_difference',
      amount_due_now_cents:difference,subtotal_cents:difference,tax_cents:null,
      current_plan:current,target_plan:target,billing_period:targetBilling,
      tax_note:'Applicable tax and any promotion discounts are confirmed by Stripe Checkout.'
    });
  }

  if(action==='cancel_scheduled_change'){
    if(sub)await releaseSchedule(sub,ent);
    await patchEntitlement(user.id,{
      stripe_plan_schedule_id:null,
      pending_plan:null,
      pending_billing_period:null,
      pending_plan_effective_at:null
    });
    return send(res,200,{ok:true,change:'scheduled_change_canceled'});
  }

  if(action==='cancel_plan'){
    const result=await cancelPlanAtRenewal({
      employerId:user.id,
      ent,
      sub
    });
    return send(res,200,{ok:true,...result});
  }

  if(action==='resume_plan'){
    const result=await resumePlanRenewal({
      employerId:user.id,
      ent,
      sub
    });
    return send(res,200,{ok:true,...result});
  }

  if(action==='cancel_second_slot'){
    const secondSlot=await resolveSecondSlotSubscription(user.id);
    const result=await cancelSecondSlotAtRenewal({sub:secondSlot});
    return send(res,200,{ok:true,...result});
  }

  if(action==='resume_second_slot'){
    const secondSlot=await resolveSecondSlotSubscription(user.id);
    const result=await resumeSecondSlotRenewal({sub:secondSlot});
    return send(res,200,{ok:true,...result});
  }

  if(action!=='change_plan'){
    return send(res,400,{error:'Unknown billing action.'});
  }

  ent=await readStripePendingPlan(ent,sub,user.id,true);

  const target=String(input.target_plan||'').toLowerCase();
  const current=subscriptionPlan(ent,sub);
  const currentBilling=subscriptionBilling(ent,sub);
  const requestedBilling=String(input.billing||input.target_billing||currentBilling).toLowerCase();
  const targetBilling=['monthly','quarterly'].includes(requestedBilling)?requestedBilling:currentBilling;
  const currentCatalog=MANAGE_CATALOG[currentBilling];
  const targetCatalog=MANAGE_CATALOG[targetBilling];

  if(!targetCatalog?.[target]){
    return send(res,400,{error:'Choose Launch, Growth, or Scale with Monthly or Quarterly billing.'});
  }

  const requestedTiming=String(
    input.effective||input.timing||input.change_timing||'immediate'
  ).toLowerCase();
  if(input.source==='ios_external_browser'){
    if(input.terms_accepted!==true||nativePaymentSheetRequested(input))return send(res,400,{error:'Confirm terms and use external checkout.'});
    if(targetBilling!==currentBilling && !(currentBilling==='monthly'&&targetBilling==='quarterly'&&targetCatalog[target].rank>Number(currentCatalog?.[current]?.rank||0)))return send(res,409,{error:'This billing-cycle change must be scheduled at renewal.'});
  }


  // Test plans have NO recurring Stripe subscription. Honor an explicit
  // immediate request instead of quietly scheduling it for the next billing
  // date. A promotional test upgrade must be verified by a completed $0
  // Stripe Checkout; its access still expires with the existing test term.
  if(ent?.test_mode===true && !subscriptionIsActive(sub) &&
     currentCatalog?.[current] && entitlementLooksActive(ent)){
    if(current===target && currentBilling===targetBilling){
      return send(res,200,{ok:true,change:'none'});
    }
    const currentRank=Number(currentCatalog?.[current]?.rank||0);
    const targetRank=Number(targetCatalog?.[target]?.rank||0);
    const isImmediate=!['renewal','next_billing','next-renewal','scheduled'].includes(requestedTiming);
    if(input.source==='ios_external_browser'&&targetBilling!==currentBilling&&isImmediate)return send(res,409,{error:'Immediate quarterly upgrades require a recurring Stripe subscription. This account has prepaid test access; schedule the change or use a Stripe test subscription.'});
    if(targetBilling===currentBilling && targetRank>currentRank && isImmediate){
      const promo=String(input.promotion_code||'').trim().toUpperCase();
      const resolved=promo?await resolvePromotionCode(promo):null;
      const fullDiscount=resolved?.coupon?.percent_off!=null && Number(resolved.coupon.percent_off)===100;
      const price=fixedUpgradePrice(current,target,targetBilling);
      const coveredByAmount=resolved?.coupon?.amount_off!=null &&
        Number(resolved.coupon.amount_off)>=Number(price?.cents||Infinity) &&
        (!resolved.coupon.currency||String(resolved.coupon.currency).toLowerCase()==='usd');
      if(!resolved||(!fullDiscount&&!coveredByAmount)){
        return send(res,409,{
          error:'This account uses a non-billing test plan. An immediate test upgrade requires a valid 100% discount code. To make a paid upgrade, first activate a real Stripe subscription.'
        });
      }
      if(input.source==='capacitor_ios_app'&&nativePaymentSheetRequested(input)){
        await verifyIosZeroCardSetup({user,input:{...input,product:'plan_upgrade',
          setup_intent_id:input.verified_setup_intent_id},product:'plan_upgrade'});
      }
      if(!price?.priceId){
        return send(res,409,{error:'The test upgrade Price is not configured.'});
      }
      if(!ent?.current_period_end){
        return send(res,409,{error:'Test plan expiration is missing. Contact Alygnn support before upgrading.'});
      }
      const meta={
        employer_id:user.id,product:'test_plan_upgrade',
        current_plan:current,target_plan:target,billing:targetBilling,
        current_period_end:String(ent.current_period_end),
        promotion_code:promo,source:String(input.source||'capacitor_app')
      };
      if(input.source==='ios_external_browser'){
        if(!String(process.env.STRIPE_SECRET_KEY||'').startsWith('sk_test_')){
          return send(res,409,{error:'This is a prepaid test-access plan, not a recurring Stripe subscription. To test hosted upgrades without a possible live charge, use a Stripe test-mode subscription or a real recurring employer subscription with a valid promo.'});
        }
        const params={mode:'payment',client_reference_id:user.id,
          customer_email:user.email||undefined,
          'line_items[0][price]':price.priceId,'line_items[0][quantity]':1,
          'discounts[0][promotion_code]':resolved.promotion.id,
          'automatic_tax[enabled]':'true',billing_address_collection:'auto'};
        Object.entries(meta).forEach(([key,value])=>{if(value)params[`metadata[${key}]`]=String(value);});
        configureIosUpgradeReturn(params);
        const checkout=await stripeCreateCheckout(params);
        return send(res,200,{ok:true,change:'upgrade_payment_required',checkout_url:checkout.url,checkout_session_id:checkout.id,target_plan:target,billing_period:targetBilling});
      }
      // This account has test access but no paid recurring subscription.
      // Verify a genuine $0 Stripe invoice, then grant immediate TEST access.
      const paid=await confirmZeroUpgradeInvoice({
        employerId:user.id,
        userEmail:user.email,
        customerId:ent?.stripe_plan_customer_id||null,
        priceId:price.priceId,
        promotionId:resolved.promotion.id,
        expectedCents:price.cents,
        metadata:meta,
        periodKey:ent.current_period_end
      });
      const nextPlan=MANAGE_CATALOG[targetBilling][target];
      await patchEntitlement(user.id,{
        plan:target==='launch'?'business':'enterprise',
        test_plan:target,
        test_mode:true,
        subscription_status:'active',
        slot_limit:nextPlan.slots,
        billing_period:targetBilling,
        plan_amount_cents:nextPlan.cents,
        urgently_hiring:['growth','scale'].includes(target),
        alygnn_recommended:target==='scale',
        stripe_plan_customer_id:paid.customerId,
        pending_plan:null,
        pending_billing_period:null,
        pending_plan_effective_at:null,
        stripe_plan_schedule_id:null
        // Keep the test access end date; no recurring Stripe charge is created.
      });
      return send(res,200,{
        ok:true,change:'upgrade_applied',effective:'immediate',
        amount_due_now_cents:0,amount_due_cents:0,
        current_plan:current,target_plan:target,billing_period:targetBilling,
        test_mode:true,has_recurring_subscription:false,
        test_access_expires_at:ent.current_period_end,
        invoice_id:paid.invoiceId
      });
    }

    // Only renewals/downgrades are scheduled. Test-mode immediate requests
    // must never silently fall through to this scheduled branch.
    const effectiveAt=ent?.current_period_end||null;
    if(!effectiveAt){
      return send(res,409,{error:'Could not determine the current test-plan renewal date.'});
    }
    await patchEntitlement(user.id,{
      pending_plan:target,
      pending_billing_period:targetBilling,
      pending_plan_effective_at:effectiveAt,
      plan_change_updated_at:new Date().toISOString()
    });
    const saved=await getEntitlement(user.id);
    if(saved.pending_plan!==target||saved.pending_billing_period!==targetBilling||
       Date.parse(saved.pending_plan_effective_at)!==Date.parse(effectiveAt)){
      return send(res,409,{error:'The test-plan change could not be verified in Supabase. Check Billing before retrying.'});
    }
    return send(res,200,{
      ok:true,
      change:'plan_change_scheduled',
      effective_at:effectiveAt,
      billing_period:targetBilling,
      current_plan:current,
      target_plan:target,
      test_mode:true
    });
  }

  if(!subscriptionIsActive(sub)||!currentCatalog?.[current]){
    return send(res,409,{
      error:'This account does not have a recurring Alygnn plan that can be modified automatically. Choose a plan through secure checkout first.',
      requires_checkout:true,
      billing_period:currentBilling
    });
  }

  if(current===target && currentBilling===targetBilling){
    return send(res,200,{
      ok:true,
      change:'none',
      message:'You are already on this plan and billing cadence.'
    });
  }

  if(String(sub?.status||ent?.subscription_status||'').toLowerCase()==='past_due'){
    return send(res,409,{
      error:'Resolve the outstanding payment before changing plans. Update your payment method, then try the plan change again.',
      payment_required:true
    });
  }

  const immediateUpgradeRequest=
    Number(targetCatalog?.[target]?.rank||0)>Number(currentCatalog?.[current]?.rank||0) &&
    !['renewal','next_billing','next-renewal','scheduled'].includes(requestedTiming);

  // A *paid* immediate upgrade must preserve the existing subscription and
  // renewal schedule until payment actually succeeds. Only an explicit
  // renewal-based selection may change its schedule ahead of time.
  if(sub?.cancel_at_period_end===true && !immediateUpgradeRequest){
    const scheduleId=(typeof sub?.schedule==='string'?sub.schedule:sub?.schedule?.id)||ent?.stripe_plan_schedule_id||null;
    if(scheduleId){
      sub=await detachPlanScheduleForImmediateChange({
        employerId:user.id,
        ent,
        sub
      });
      ent=await getEntitlement(user.id);
    }else{
      sub=await manageStripe(
        'POST',
        'subscriptions/'+encodeURIComponent(sub.id),
        {cancel_at_period_end:'false'}
      );
    }
  }

  if(String(ent?.pending_plan||'').toLowerCase()==='free' && !immediateUpgradeRequest){
    await patchEntitlement(user.id,{
      pending_plan:null,
      pending_billing_period:null,
      pending_plan_effective_at:null
    });
    ent=await getEntitlement(user.id);
  }

  const currentRank=Number(currentCatalog?.[current]?.rank||0);
  const targetRank=Number(targetCatalog?.[target]?.rank||0);
  const sameBilling=currentBilling===targetBilling;
  // The timing choice was resolved before the test-plan branch above.

  // Every higher-plan move supports two choices:
  // 1) immediate = pay the exact difference now and unlock immediately
  // 2) renewal   = pay $0 today and switch on the next billing date
  if(
    sameBilling &&
    targetRank>currentRank &&
    ['renewal','next_billing','next-renewal','scheduled'].includes(requestedTiming)
  ){
    const scheduled=await scheduleDowngrade({
      employerId:user.id,
      ent,
      sub,
      currentPlan:current,
      targetPlan:target,
      billing:targetBilling,
      currentBilling
    });

    return send(res,200,{
      ok:true,
      ...scheduled,
      change:'upgrade_scheduled',
      current_billing_period:currentBilling,
      target_billing_period:targetBilling,
      current_plan:current,
      target_plan:target,
      amount_due_now_cents:0,
      next_renewal_amount_cents:targetCatalog?.[target]?.cents??null
    });
  }

  // Same-cadence upgrades create payment FIRST. A schedule, if present, is
  // only released by the confirmed-payment fulfillment path.
  if(sameBilling&&targetRank>currentRank){
    const result=await upgradeNow({
      employerId:user.id,
      ent,
      sub,
      targetPlan:target,
      billing:targetBilling,
      input
    });
    return send(res,200,{ok:true,...result});
  }

  if(!sameBilling&&targetRank>currentRank&&immediateUpgradeRequest){
    const result=await crossBillingUpgradeNow({employerId:user.id,ent,sub,targetPlan:target,billing:targetBilling,input});
    return send(res,200,{ok:true,...result});
  }

  // Downgrades and renewal-selected billing-cadence changes are scheduled.
  const result=await scheduleDowngrade({
    employerId:user.id,
    ent,
    sub,
    currentPlan:current,
    targetPlan:target,
    billing:targetBilling,
    currentBilling
  });

  return send(res,200,{
    ok:true,
    ...result,
    change:targetRank<currentRank&&sameBilling?'downgrade_scheduled':'plan_change_scheduled',
    current_billing_period:currentBilling,
    target_billing_period:targetBilling,
    current_plan:current,
    target_plan:target,
    amount_due_now_cents:0
  });
}



// iOS-only: show the SAME native Stripe PaymentSheet for fully discounted weekly slots.
// This SetupIntent saves a payment method; it NEVER activates a job slot by itself.
async function prepareIosWeeklyZeroPaymentMethod({user,input,token}){
  if(input.source!=='capacitor_ios_app' || !nativePaymentSheetRequested(input) ||
     input.product!=='weekly_slot' || input.terms_accepted!==true){
    throw Object.assign(new Error('Invalid iOS payment-method setup request.'),{status:400});
  }
  const requestId=String(input.checkout_request_id||'').trim();
  if(!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)){
    throw Object.assign(new Error('Invalid checkout request.'),{status:400});
  }
  const promo=await resolvePromotionCode(input.promotion_code);
  if(!promo?.promotion?.id || !(Number(promo?.coupon?.percent_off)===100 ||
     (promo?.coupon?.amount_off!=null && Number(promo.coupon.amount_off)>=9900 &&
      (!promo.coupon.currency||String(promo.coupon.currency).toLowerCase()==='usd')))){
    throw Object.assign(new Error('A valid 100%-off promotion is required.'),{status:400});
  }
  const address=normalizeBillingAddress(input.billing_address);
  const ent=await getEntitlement(user.id);
  const customer=await ensureNativeStripeCustomer({
    user,employerId:user.id,address,preferredCustomerId:ent?.stripe_plan_customer_id||null
  });
  const key='alygnn-ios-setup-weekly-'+require('crypto').createHash('sha256')
    .update([user.id,requestId,promo.promotion.id].join('|')).digest('hex').slice(0,44);
  const setup=await stripeNativeRequest('POST','setup_intents',{
    customer:customer.id,
    usage:'off_session',
    // A fully discounted purchase still collects the card in the same
    // card-entry UI as a normal Alygnn checkout. Do not show Pix/Bank/etc.
    'payment_method_types[0]':'card',
    'metadata[employer_id]':user.id,
    'metadata[product]':'weekly_slot',
    'metadata[payment_flow]':'ios_zero_setup',
    'metadata[checkout_request_id]':requestId,
    'metadata[promotion_code_id]':promo.promotion.id,
    'metadata[price_id]':PRICE_IDS.weekly_job_slot
  },{'Idempotency-Key':key});
  if(!setup?.client_secret || !setup?.id)throw new Error('Stripe could not prepare secure card setup.');
  return {ok:true,setup_payment_sheet:true,setup_intent_id:setup.id,
    setup_intent_client_secret:setup.client_secret,
    publishable_key:process.env.STRIPE_PUBLISHABLE_KEY,
    amount_total_cents:0};
}

async function finalizeIosWeeklyZeroPaymentMethod({user,input}){
  if(input.source!=='capacitor_ios_app'||!nativePaymentSheetRequested(input)||
     input.product!=='weekly_slot'||input.terms_accepted!==true){
    throw Object.assign(new Error('Invalid iOS checkout completion request.'),{status:400});
  }
  const id=String(input.setup_intent_id||'').trim();
  if(!/^seti_[A-Za-z0-9_]+$/.test(id)){
    throw Object.assign(new Error('Invalid Stripe card setup reference.'),{status:400});
  }
  const setup=await stripeNativeRequest('GET','setup_intents/'+encodeURIComponent(id));
  const meta=setup.metadata||{};
  const promo=await resolvePromotionCode(input.promotion_code);
  const customerId=typeof setup.customer==='string'?setup.customer:setup.customer?.id;
  if(setup.status!=='succeeded'||!setup.payment_method||!customerId ||
     String(meta.employer_id||'')!==String(user.id)||
     meta.product!=='weekly_slot'||meta.payment_flow!=='ios_zero_setup'||
     String(meta.checkout_request_id||'')!==String(input.checkout_request_id||'')||
     !promo?.promotion?.id||!(Number(promo?.coupon?.percent_off)===100||
       (promo?.coupon?.amount_off!=null&&Number(promo.coupon.amount_off)>=9900&&
        (!promo.coupon.currency||String(promo.coupon.currency).toLowerCase()==='usd')))||
     String(meta.promotion_code_id)!==String(promo.promotion.id)||
     String(meta.price_id)!==String(PRICE_IDS.weekly_job_slot)){
    throw Object.assign(new Error('Stripe has not verified the card setup and promotion for this checkout.'),{status:409});
  }
  // A completed SetupIntent is *not* a payment. Existing invoice logic must
  // verify the exact Stripe price, promo, zero total and paid invoice first.
  const result=await createIosDiscountedInvoice({
    user,input:{...input,expected_setup_customer_id:customerId},
    product:'weekly_slot',priceId:PRICE_IDS.weekly_job_slot,quantity:1,
    cents:9900,name:'Alygnn Weekly Job Slot',jobId:'',days:7,
    promotionCodeId:promo.promotion.id
  });
  if(result?.completed_in_app!==true||result?.verified_payment!==true||
     result?.synced!==true||Number(result?.amount_total_cents)!==0){
    throw Object.assign(new Error('Stripe has not confirmed a $0 invoice. No job slot was activated.'),{status:409});
  }
  return result;
}

// iOS-only weekly $0 purchase: create a real invoice containing the existing
// Stripe weekly Price and promotion. Never grant a slot based on UI totals.
// Stripe verifies the discount and marks the invoice paid before activation.
async function confirmIosZeroWeeklyInvoice({user,input,promotionCodeId,priceId,cents,name}){
  const employerId=String(user?.id||'');
  const requestId=String(input?.checkout_request_id||'').trim();
  if(!employerId||!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)){
    throw Object.assign(new Error('Invalid iOS Weekly Job Slot checkout request.'),{status:400});
  }
  if(!priceId||!promotionCodeId||!Number.isSafeInteger(cents)||cents<=0){
    throw Object.assign(new Error('Weekly Job Slot promotion is not configured.'),{status:400});
  }
  const address=normalizeBillingAddress(input.billing_address);
  const entitlement=await getEntitlement(employerId);
  const customer=await ensureNativeStripeCustomer({
    user,employerId,address,preferredCustomerId:entitlement?.stripe_plan_customer_id||null
  });
  if(!customer?.id)throw new Error('Stripe customer could not be verified.');
  const key='alygnn-ios-weekly0-'+require('crypto').createHash('sha256')
    .update([employerId,requestId,priceId,promotionCodeId].join('|')).digest('hex').slice(0,44);
  const invoiceParams={
    customer:customer.id,currency:'usd',collection_method:'charge_automatically',
    auto_advance:'false',pending_invoice_items_behavior:'exclude',
    'discounts[0][promotion_code]':promotionCodeId,
    description:name,
    'metadata[employer_id]':employerId,
    'metadata[product]':'weekly_slot',
    'metadata[payment_flow]':'ios_zero_invoice',
    'metadata[stripe_price_id]':priceId,
    'metadata[checkout_request_id]':requestId,
    'metadata[promotion_code]':String(input.promotion_code||'').trim().toUpperCase()
  };
  let invoice=await stripeNativeRequest('POST','invoices',invoiceParams,
    {'Idempotency-Key':key+'-invoice'});
  if(!invoice?.id)throw new Error('Stripe did not create the weekly invoice.');

  if(invoice.status==='draft'){
    await stripeNativeRequest('POST','invoiceitems',{
      customer:customer.id,invoice:invoice.id,'pricing[price]':priceId,
      quantity:1,discountable:'true',description:name
    },{'Idempotency-Key':key+'-item'});
    invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoice.id));
    const discount=(invoice.total_discount_amounts||[])
      .reduce((sum,row)=>sum+Number(row?.amount||0),0);
    if(invoice.status!=='draft'||Number(invoice.subtotal)!==cents||
       Number(invoice.total)!==0||discount<cents){
      throw Object.assign(new Error('Stripe did not apply a full 100% Weekly Job Slot discount. No purchase was made.'),{status:409});
    }
    invoice=await stripeNativeRequest('POST','invoices/'+encodeURIComponent(invoice.id)+'/finalize',
      {auto_advance:'false'},{'Idempotency-Key':key+'-finalize'});
  }

  // A retry after finalization must re-read the same Stripe invoice.
  const verified=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoice.id));
  const discount=(verified.total_discount_amounts||[])
    .reduce((sum,row)=>sum+Number(row?.amount||0),0);
  const verifiedCustomer=typeof verified.customer==='string'
    ?verified.customer:verified.customer?.id;
  if(verified.status!=='paid'||verified.paid!==true||
     Number(verified.subtotal)!==cents||Number(verified.total)!==0||
     Number(verified.amount_remaining)!==0||discount<cents||
     String(verified.metadata?.employer_id||'')!==employerId||
     String(verified.metadata?.product||'')!=='weekly_slot'||
     String(verified.metadata?.stripe_price_id||'')!==priceId||
     String(verified.metadata?.checkout_request_id||'')!==requestId||
     String(verifiedCustomer||'')!==String(customer.id)){
    throw Object.assign(new Error('Stripe has not verified a paid $0 Weekly Job Slot invoice. No slot was activated.'),{status:409});
  }
  // Same idempotent fulfillment helper as the existing paid weekly flow.
  const saved=await recordVerifiedWeeklySlotPurchase({
    employerId,reference:verified.id,amount:0
  });
  return{
    ok:true,completed_in_app:true,verified_payment:true,product:'weekly_slot',
    invoice_id:verified.id,amount_total_cents:0,synced:true,
    already_synced:!!saved.already_synced
  };
}


// iOS-only reconciliation. Never trust the client to declare a payment successful.
async function fulfillVerifiedIosBoost({employerId,jobId,days,reference,amountCents}){
  if(!employerId||!jobId||!reference||!Number.isSafeInteger(Number(amountCents))||Number(amountCents)<0){
    throw Object.assign(new Error('The Stripe Boost receipt was incomplete.'),{status:409});
  }
  const response=await fetch(manageBase()+'/rest/v1/rpc/activate_paid_job_boost',{
    method:'POST',headers:manageServiceHeaders(),body:JSON.stringify({
      p_employer_id:employerId,p_job_id:jobId,p_days:days,
      p_payment_reference:reference,p_amount_cents:Number(amountCents)
    })
  });
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw Object.assign(new Error(data?.message||data?.error||'Stripe verified payment, but Boost activation is still pending.'),{status:409});
  return {ok:true,synced:true,product:'job_boost',boost_activated:true,job_id:jobId,days,boosted_until:data?.boosted_until||null};
}

async function syncIosBoostPayment(user,paymentIntentId){
  if(!/^pi_[A-Za-z0-9_]+$/.test(String(paymentIntentId||'')))throw Object.assign(new Error('Invalid Stripe payment reference.'),{status:400});
  const intent=await manageStripe('GET','payment_intents/'+encodeURIComponent(paymentIntentId));
  const meta=intent.metadata||{};
  if(String(meta.employer_id||'')!==String(user.id)||String(meta.product||'')!=='job_boost'||meta.payment_flow!=='native'){
    throw Object.assign(new Error('This is not your in-app Job Boost payment.'),{status:403});
  }
  if(intent.status!=='succeeded'||Number(intent.amount_received)!==Number(intent.amount)){
    throw Object.assign(new Error('Stripe has not completed this Boost payment.'),{status:409});
  }
  const days=Number(meta.days);
  if(!Number.isInteger(days)||days<1||days>30||!String(meta.job_id||'')){
    throw Object.assign(new Error('Invalid Boost details on Stripe payment.'),{status:409});
  }
  await verifyOwnedActiveJob(String(user.access_token||''),user.id,meta.job_id);
  return await fulfillVerifiedIosBoost({
    employerId:user.id,jobId:meta.job_id,days,reference:intent.id,amountCents:intent.amount_received
  });
}

// Create a Stripe invoice to let Stripe, rather than a UI estimate, determine
// a coupon's exact discount. Only opted-in iOS one-time purchases use this flow.
// A paid invoice is also a permanent $0/discounted record in Billing history.
async function createIosDiscountedInvoice({user,input,product,priceId,quantity,cents,name,jobId,days,promotionCodeId}){
  if(!['weekly_slot','job_boost','plan_upgrade'].includes(product) || !promotionCodeId ||
     !Number.isSafeInteger(cents)||cents<=0||!priceId){
    throw Object.assign(new Error('This discounted iOS checkout is not available.'),{status:400});
  }
  const requestId=String(input.checkout_request_id||'').trim();
  if(!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)){
    throw Object.assign(new Error('A valid checkout request ID is required.'),{status:400});
  }
  if(product==='job_boost')await verifyOwnedActiveJob(input.__authToken,user.id,jobId);
  const entitlement=await getEntitlement(user.id);
  const customer=await ensureNativeStripeCustomer({
    user,employerId:user.id,address:normalizeBillingAddress(input.billing_address),
    preferredCustomerId:entitlement?.stripe_plan_customer_id||null
  });
  if(!customer?.id)throw new Error('Stripe customer could not be verified.');
  if(input.expected_setup_customer_id && String(customer.id)!==String(input.expected_setup_customer_id)){
    throw Object.assign(new Error('Stripe customer changed during secure checkout.'),{status:409});
  }
  const key='alygnn-ios-promo-'+require('crypto').createHash('sha256')
    .update([user.id,requestId,product,jobId||'',priceId,promotionCodeId].join('|'))
    .digest('hex').slice(0,42);
  const invoiceParams={
    customer:customer.id,currency:'usd',collection_method:'charge_automatically',
    auto_advance:'false',pending_invoice_items_behavior:'exclude',
    'discounts[0][promotion_code]':promotionCodeId,
    'automatic_tax[enabled]':'true',description:name,
    'metadata[employer_id]':user.id,'metadata[product]':product,
    'metadata[payment_flow]':'ios_promo_invoice',
    'metadata[stripe_price_id]':priceId,
    'metadata[checkout_request_id]':requestId,
    'metadata[job_id]':jobId||'',
    'metadata[days]':days||'',
    'metadata[expected_subtotal_cents]':String(cents),
    'metadata[promotion_code]':String(input.promotion_code||'').trim().toUpperCase(),
    'metadata[upgrade_from_plan]':String(input.ios_upgrade_from||''),
    'metadata[upgrade_to_plan]':String(input.ios_upgrade_to||''),
    'metadata[upgrade_billing]':String(input.ios_upgrade_billing||''),
    'metadata[upgrade_subscription_id]':String(input.ios_upgrade_subscription_id||''),
    'metadata[upgrade_target_price_id]':String(input.ios_upgrade_target_price_id||'')
  };
  let invoice=await stripeNativeRequest('POST','invoices',invoiceParams,{'Idempotency-Key':key+'-invoice'});
  if(!invoice?.id)throw new Error('Stripe did not create a discounted invoice.');
  if(invoice.status==='draft'){
    await stripeNativeRequest('POST','invoiceitems',{
      customer:customer.id,invoice:invoice.id,'pricing[price]':priceId,
      quantity,discountable:'true',description:name
    },{'Idempotency-Key':key+'-item'});
  }
  invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoice.id),{'expand[]':'confirmation_secret'});
  const discount=(invoice.total_discount_amounts||[]).reduce((n,row)=>n+Number(row?.amount||0),0);
  const actualSubtotal=Number(invoice.subtotal), total=Number(invoice.total);
  if(actualSubtotal!==cents || !Number.isSafeInteger(total) || total<0 ||
     total>=actualSubtotal || discount<=0){
    throw Object.assign(new Error('Stripe could not apply the selected promotion. Nothing was charged.'),{status:409});
  }
  if(invoice.status==='draft'){
    invoice=await stripeNativeRequest('POST','invoices/'+encodeURIComponent(invoice.id)+'/finalize',{
      auto_advance:'false'
    },{'Idempotency-Key':key+'-finalize'});
  }
  invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoice.id),{'expand[]':'confirmation_secret'});
  if(Number(invoice.total)!==total)throw Object.assign(new Error('Stripe invoice amount changed during finalization.'),{status:409});
  const discountCents=(invoice.total_discount_amounts||[]).reduce((n,row)=>n+Number(row?.amount||0),0);
  const taxes=(invoice.total_tax_amounts||invoice.total_taxes||[]).reduce((n,row)=>n+Number(row?.amount||0),0);
  const base={invoice_id:invoice.id,product,amount_subtotal_cents:cents,
    discount_cents:discountCents,tax_cents:taxes,amount_total_cents:total,currency:'usd'};
  if(total===0){
    // Stripe can return an open invoice after finalization when automatic
    // advancement is disabled. Settle only a verified zero-due invoice using
    // Stripe's normal invoice pay endpoint (never paid_out_of_band).
    // Reuse the same invoice idempotency key on retries.
    if(invoice.status==='open' && Number(invoice.amount_due)===0 &&
       Number(invoice.amount_remaining)===0 && invoice.paid!==true){
      await stripeNativeRequest('POST','invoices/'+encodeURIComponent(invoice.id)+'/pay',{},
        {'Idempotency-Key':key+'-pay-zero'});
      invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoice.id));
    }
    // A confirmed Stripe status='paid' is authoritative even when the legacy
    // invoice.paid flag is false for a fully discounted $0 invoice.
    // A freshly settled zero-dollar invoice can take a short time to become
    // visible in the GET response. Poll the SAME invoice; never issue a new
    // invoice or grant an entitlement from the coupon preview alone.
    if(invoice.status!=='paid'){
      for(let check=0;check<5;check++){
        await new Promise(resolve=>setTimeout(resolve,500));
        invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoice.id));
        if(invoice.status==='paid')break;
      }
    }
    // Log only non-sensitive invoice verification data. This distinguishes
    // settlement delays from Stripe's subtotal/discount representation.
    // Never log billing address, email, auth tokens, or Stripe client secrets.
    const finalDiscount=(invoice.total_discount_amounts||[])
      .reduce((n,row)=>n+Number(row?.amount||0),0);
    if(invoice.status!=='paid'||
       invoice.paid_out_of_band===true||
       Number(invoice.total)!==0||Number(invoice.amount_remaining)!==0||
       Number(invoice.subtotal)!==cents || finalDiscount<=0){
      console.error('Alygnn iOS $0 invoice verification details:',{
        invoice_id:String(invoice.id||''),
        stripe_status:String(invoice.status||''),
        paid:invoice.paid===true,
        paid_out_of_band:invoice.paid_out_of_band===true,
        subtotal_cents:Number(invoice.subtotal),
        expected_subtotal_cents:cents,
        total_cents:Number(invoice.total),
        amount_due_cents:Number(invoice.amount_due),
        remaining_cents:Number(invoice.amount_remaining),
        discount_cents:finalDiscount,
        automatic_tax_status:String(invoice.automatic_tax?.status||'')
      });
      throw Object.assign(new Error('Stripe has not verified this $0 invoice as paid.'),{status:409});
    }
    return {...base,completed_in_app:true,verified_payment:true,
      ...await syncIosDiscountedInvoice(user,invoice.id)};
  }
  const secret=invoice?.confirmation_secret?.client_secret;
  if(!secret||invoice.status!=='open')throw Object.assign(new Error('Stripe did not prepare the discounted native payment sheet.'),{status:409});
  return {...base,payment_sheet:true,client_secret:secret,
    publishable_key:process.env.STRIPE_PUBLISHABLE_KEY,
    billing_address:normalizeBillingAddress(input.billing_address)};
}

async function syncIosDiscountedInvoice(user,invoiceId){
  if(!/^in_[A-Za-z0-9_]+$/.test(String(invoiceId||'')))throw Object.assign(new Error('Invalid Stripe invoice reference.'),{status:400});
  const invoice=await stripeNativeRequest('GET','invoices/'+encodeURIComponent(invoiceId));
  const meta=invoice.metadata||{};
  if(String(meta.employer_id||'')!==String(user.id)||meta.payment_flow!=='ios_promo_invoice'||
     !['job_boost','weekly_slot','plan_upgrade'].includes(String(meta.product||''))){
    throw Object.assign(new Error('This is not your Alygnn iOS purchase.'),{status:403});
  }
  // Verify Stripe's paid status, full invoice amounts and ownership; do not
  // reject legitimate $0 invoices solely for invoice.paid === false.
  const expected=Number(meta.expected_subtotal_cents);
  const discount=(invoice.total_discount_amounts||[]).reduce((n,row)=>n+Number(row?.amount||0),0);
  const total=Number(invoice.total),paid=Number(invoice.amount_paid);
  if(invoice.status!=='paid'||invoice.paid_out_of_band===true||
     !Number.isSafeInteger(expected)||expected<=0||Number(invoice.subtotal)!==expected||
     !Number.isSafeInteger(total)||total<0||total>=expected||discount<=0||
     Number(invoice.amount_remaining)!==0||paid!==total){
    throw Object.assign(new Error('Stripe has not verified this discounted invoice as paid.'),{status:409});
  }
  if(meta.product==='plan_upgrade'){
    const from=String(meta.upgrade_from_plan||'').toLowerCase();
    const target=String(meta.upgrade_to_plan||'').toLowerCase();
    const billing=String(meta.upgrade_billing||'').toLowerCase();
    const targetPrice=MANAGE_CATALOG[billing]?.[target]?.priceId;
    const upgrade=fixedUpgradePrice(from,target,billing);
    if(!targetPrice||!upgrade||Number(upgrade.cents)!==expected||
       String(upgrade.priceId)!==String(meta.stripe_price_id)||
       String(targetPrice)!==String(meta.upgrade_target_price_id)){
      throw Object.assign(new Error('Stripe invoice does not match the authorized plan upgrade.'),{status:409});
    }
    const ent=await getEntitlement(user.id);
    const subscription=await resolveSubscription(user.id,ent);
    if(!subscription||String(subscription.id)!==String(meta.upgrade_subscription_id)){
      throw Object.assign(new Error('The upgrade is not linked to your active Stripe plan.'),{status:409});
    }
    const current=subscriptionPlan(ent,subscription);
    const currentBilling=subscriptionBilling(ent,subscription);
    if(current===target&&currentBilling===billing){
      return {ok:true,synced:true,product:'plan_upgrade',change:'upgrade_applied',already_synced:true};
    }
    if(current!==from||currentBilling!==billing){
      throw Object.assign(new Error('The source plan changed before the invoice was applied. Contact Alygnn support.'),{status:409});
    }
    await applyPaidFixedUpgrade({employerId:user.id,sub:subscription,
      targetPlan:target,billing,targetPrice});
    return {ok:true,synced:true,product:'plan_upgrade',change:'upgrade_applied'};
  }
  if(meta.product==='weekly_slot'){
    const saved=await recordVerifiedWeeklySlotPurchase({employerId:user.id,reference:invoice.id,amount:paid});
    return {ok:true,synced:true,product:'weekly_slot',already_synced:!!saved.already_synced};
  }
  const days=Number(meta.days);
  if(!Number.isInteger(days)||days<1||days>30||!meta.job_id||expected!==days*1500){
    throw Object.assign(new Error('The Stripe invoice does not match the expected Boost.'),{status:409});
  }
  return await fulfillVerifiedIosBoost({employerId:user.id,jobId:meta.job_id,
    days,reference:invoice.id,amountCents:paid});
}

async function recordVerifiedWeeklySlotPurchase({employerId,reference,amount}){
  if(!employerId||!reference)throw new Error('Missing confirmed Weekly Job Slot payment details.');
  const url=new URL(manageBase()+'/rest/v1/employer_weekly_slot_purchases');
  url.searchParams.set('payment_reference','eq.'+reference);
  url.searchParams.set('select','id,employer_id');
  url.searchParams.set('limit','1');
  async function existing(){
    const r=await fetch(url,{headers:manageServiceHeaders()});
    const rows=await r.json().catch(()=>[]);
    if(!r.ok)throw new Error('Could not validate the Weekly Job Slot purchase.');
    return Array.isArray(rows)?rows[0]:null;
  }
  const prior=await existing();
  if(prior){
    if(String(prior.employer_id)!==String(employerId))throw new Error('Purchase belongs to another employer.');
    return {already_synced:true};
  }
  const r=await fetch(manageBase()+'/rest/v1/employer_weekly_slot_purchases',{
    method:'POST',headers:manageServiceHeaders({Prefer:'return=minimal'}),
    body:JSON.stringify({
      employer_id:employerId,payment_reference:reference,
      amount_cents:amount,test_mode:false,
      expires_at:new Date(Date.now()+7*86400000).toISOString(),activated_at:null
    })
  });
  if(!r.ok){
    // Stripe may have delivered its webhook at the same moment.
    const saved=await existing();
    if(!saved||String(saved.employer_id)!==String(employerId)){
      throw new Error('Could not activate Weekly Job Slot: '+await r.text());
    }
    return {already_synced:true};
  }
  return {already_synced:false};
}

async function syncCompletedWeeklySlotCheckout({user,checkoutSessionId}) {
  const employerId=String(user?.id||'');
  if(!employerId)throw Object.assign(new Error('Employer login required.'),{status:401});
  const sessionId=String(checkoutSessionId||'').trim();
  if(!/^cs_(?:live|test)_[A-Za-z0-9]+$/.test(sessionId)){
    throw Object.assign(new Error('Invalid Stripe Checkout session ID.'),{status:400});
  }
  const checkout=await manageStripe('GET','checkout/sessions/'+encodeURIComponent(sessionId));
  if(String(checkout.metadata?.employer_id||'')!==employerId ||
     String(checkout.metadata?.product||'').toLowerCase()!=='weekly_slot'){
    throw Object.assign(new Error('This Weekly Job Slot checkout does not belong to your employer account.'),{status:403});
  }
  if(checkout.mode!=='payment' || checkout.status!=='complete' ||
     !['paid','no_payment_required'].includes(String(checkout.payment_status||''))){
    throw Object.assign(new Error('Weekly Job Slot checkout has not completed successfully.'),{status:409});
  }
  const purchasesUrl=new URL(manageBase()+'/rest/v1/employer_weekly_slot_purchases');
  purchasesUrl.searchParams.set('payment_reference','eq.'+sessionId);
  purchasesUrl.searchParams.set('select','id,employer_id');
  purchasesUrl.searchParams.set('limit','1');
  async function findExisting(){
    const response=await fetch(purchasesUrl,{headers:manageServiceHeaders()});
    const data=await response.json().catch(()=>null);
    if(!response.ok)throw new Error(data?.message||'Unable to check the Weekly Job Slot purchase.');
    return Array.isArray(data)?data[0]||null:null;
  }
  let existing=await findExisting();
  if(existing){
    if(String(existing.employer_id)!==employerId)throw Object.assign(new Error('Purchase is linked to another employer.'),{status:403});
    return {ok:true,synced:true,product:'weekly_slot',already_synced:true};
  }
  const purchase={
    employer_id:employerId,
    payment_reference:sessionId,
    amount_cents:Number(checkout.amount_total??0),
    test_mode:false,
    expires_at:new Date(Date.now()+7*86400000).toISOString(),
    activated_at:null
  };
  const response=await fetch(manageBase()+'/rest/v1/employer_weekly_slot_purchases',{
    method:'POST',
    headers:manageServiceHeaders({Prefer:'return=minimal'}),
    body:JSON.stringify(purchase)
  });
  if(!response.ok){
    // The signed Stripe webhook may have fulfilled this session concurrently.
    existing=await findExisting();
    if(!existing || String(existing.employer_id)!==employerId){
      throw new Error('Weekly Job Slot payment confirmed, but slot activation failed: '+await response.text());
    }
  }
  return {ok:true,synced:true,product:'weekly_slot'};
}


async function syncCompletedBoostCheckout({ user, checkoutSessionId }) {
  const sessionId = String(checkoutSessionId || '').trim();
  if (!sessionId) {
    const error = new Error('Checkout session ID is required.');
    error.status = 400;
    throw error;
  }

  const checkout = await manageStripe(
    'GET',
    'checkout/sessions/' + encodeURIComponent(sessionId),
    {}
  );

  const metadata = checkout?.metadata || {};
  const product = String(metadata.product || '').toLowerCase();
  const employerId = String(metadata.employer_id || '').trim();
  const jobId = String(metadata.job_id || '').trim();
  const days = Math.max(
    1,
    Math.min(30, Number.parseInt(metadata.days || '1', 10) || 1)
  );

  if (product !== 'job_boost') {
    return { synced: false, product: product || null };
  }

  if (!employerId || employerId !== String(user?.id || '')) {
    const error = new Error('This Job Boost checkout does not belong to this employer.');
    error.status = 403;
    throw error;
  }

  if (!jobId) {
    const error = new Error('This Job Boost checkout is missing its job ID.');
    error.status = 400;
    throw error;
  }

  const paymentStatus = String(checkout?.payment_status || '').toLowerCase();
  const checkoutStatus = String(checkout?.status || '').toLowerCase();

  // Stripe uses "paid" for normal payments and "no_payment_required" for a
  // valid $0 checkout created by a 100%-off promotion.
  const paymentComplete =
    paymentStatus === 'paid' ||
    paymentStatus === 'no_payment_required' ||
    (checkoutStatus === 'complete' && Number(checkout?.amount_total || 0) === 0);

  if (!paymentComplete) {
    const error = new Error('This Job Boost checkout has not completed payment yet.');
    error.status = 409;
    throw error;
  }

  const response = await fetch(
    manageBase() + '/rest/v1/rpc/activate_paid_job_boost',
    {
      method: 'POST',
      headers: manageServiceHeaders(),
      body: JSON.stringify({
        p_employer_id: employerId,
        p_job_id: jobId,
        p_days: days,
        p_payment_reference: checkout.id,
        p_amount_cents: Number.isFinite(Number(checkout?.amount_total))
          ? Number(checkout.amount_total)
          : null
      })
    }
  );

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      (data && (data.message || data.error)) ||
      'Could not activate the completed Job Boost.'
    );
  }

  return {
    synced: true,
    product: 'job_boost',
    job_id: jobId,
    days,
    boosted_until: data?.boosted_until || null
  };
}

// Restore an existing verified Second Job Slot subscription without a new charge.
// Both actions are already called by employer-dashboard.html.
async function reconcileVerifiedSecondSlot(user, checkoutSessionId=null){
  let subscription=null;
  let reference=null;
  if(checkoutSessionId){
    const id=String(checkoutSessionId).trim();
    if(!/^cs_[A-Za-z0-9_]+$/.test(id)){
      const error=new Error('Invalid Stripe Checkout Session ID.');error.status=400;throw error;
    }
    const checkout=await manageStripe('GET','checkout/sessions/'+encodeURIComponent(id));
    const meta=checkout.metadata||{};
    if(String(meta.employer_id||'')!==String(user.id)){
      const error=new Error('This checkout belongs to a different employer.');error.status=403;throw error;
    }
    if(!['additional_slot','single_job'].includes(String(meta.product||'')) ||
       checkout.mode!=='subscription' || checkout.status!=='complete' || !checkout.subscription){
      const error=new Error('This is not a completed Second Job Slot checkout.');error.status=409;throw error;
    }
    reference=checkout.id;
    subscription=await manageStripe('GET','subscriptions/'+encodeURIComponent(checkout.subscription),{'expand[]':'latest_invoice'});
  }else{
    subscription=await resolveSecondSlotSubscription(user.id);
    if(!subscription){
      const error=new Error('No existing Second Job Slot subscription was found.');error.status=404;throw error;
    }
    subscription=await manageStripe('GET','subscriptions/'+encodeURIComponent(subscription.id),{'expand[]':'latest_invoice'});
  }
  const status=String(subscription.status||'').toLowerCase();
  const meta=subscription.metadata||{};
  const price=subscription.items?.data?.[0]?.price;
  const actualPriceId=typeof price==='string'?price:price?.id;
  if(String(meta.employer_id||'')!==String(user.id) ||
     !['additional_slot','single_job'].includes(String(meta.product||'')) ||
     actualPriceId!==PRICE_IDS.second_job_slot_monthly){
    const error=new Error('The Stripe Second Job Slot subscription does not match this account.');error.status=409;throw error;
  }
  if(!['active','trialing'].includes(status)){
    const error=new Error('The Second Job Slot subscription is not active in Stripe.');error.status=409;throw error;
  }
  const periodEnd=stripePeriodEndUnix(subscription);
  const response=await fetch(manageBase()+'/rest/v1/rpc/sync_second_job_slot_subscription',{
    method:'POST',headers:manageServiceHeaders(),
    body:JSON.stringify({
      p_employer_id:user.id,
      p_status:status,
      p_expires_at:periodEnd?new Date(periodEnd*1000).toISOString():null,
      p_payment_reference:reference,
      p_amount_cents:reference?Number((await manageStripe('GET','checkout/sessions/'+encodeURIComponent(reference))).amount_total??0):Number(subscription.latest_invoice?.amount_paid??price?.unit_amount??15000)
    })
  });
  if(!response.ok)throw new Error('Could not synchronize Second Job Slot: '+await response.text());
  return {ok:true,synced:true,product:'additional_slot',subscription_status:status};
}



async function prepareIosZeroSubscriptionSetup({user,input}){
  if(input.source!=='capacitor_ios_app'||!nativePaymentSheetRequested(input)||input.terms_accepted!==true)
    throw Object.assign(new Error('Invalid in-app subscription checkout.'),{status:400});
  const product=String(input.product||'');
  const plan=String(input.plan||'').toLowerCase();
  const billing=String(input.billing||'').toLowerCase();
  let item=null;
  if(product==='additional_slot')item={priceId:PRICE_IDS.second_job_slot_monthly,cents:15000};
  else if(product==='job_plan')item=CHECKOUT_CATALOG[billing]?.[plan];
  if(!item||item.mode==='payment')throw Object.assign(new Error('Unknown subscription product.'),{status:400});
  const promo=await resolvePromotionCode(input.promotion_code);
  if(!promo?.promotion?.id)throw Object.assign(new Error('A verified promo code is required.'),{status:400});
  const c=promo.coupon||{};
  const amount=c.percent_off!=null?Math.max(0,Math.round(item.cents*(1-Number(c.percent_off)/100))):
    c.amount_off!=null&&(!c.currency||String(c.currency).toLowerCase()==='usd')
    ?Math.max(0,item.cents-Number(c.amount_off)):item.cents;
  if(amount!==0)throw Object.assign(new Error('The discount does not cover this subscription.'),{status:409});
  const requestId=String(input.checkout_request_id||'');
  if(!/^[A-Za-z0-9_-]{8,120}$/.test(requestId))throw Object.assign(new Error('Invalid purchase reference.'),{status:400});
  const ent=await getEntitlement(user.id);
  const customer=await ensureNativeStripeCustomer({user,employerId:user.id,
    address:normalizeBillingAddress(input.billing_address),
    preferredCustomerId:ent?.stripe_plan_customer_id||null});
  const key='alygnn-sub-card-'+require('crypto').createHash('sha256')
    .update([user.id,requestId,product,item.priceId,promo.promotion.id].join('|')).digest('hex').slice(0,42);
  const setup=await stripeNativeRequest('POST','setup_intents',{
    customer:customer.id,usage:'off_session','payment_method_types[0]':'card',
    'metadata[employer_id]':user.id,'metadata[product]':product,
    'metadata[payment_flow]':'alygnn_zero_subscription_setup',
    'metadata[checkout_request_id]':requestId,
    'metadata[promotion_code_id]':promo.promotion.id,
    'metadata[price_id]':item.priceId
  },{'Idempotency-Key':key});
  if(!setup?.client_secret||!setup?.id)throw new Error('Stripe could not prepare card entry.');
  return {ok:true,setup_payment_sheet:true,setup_intent_id:setup.id,
    setup_intent_client_secret:setup.client_secret,
    publishable_key:process.env.STRIPE_PUBLISHABLE_KEY,amount_total_cents:0};
}
async function verifyIosZeroSubscriptionSetup({user,input,priceId,promotionId,product}){
  const id=String(input.verified_setup_intent_id||input.setup_intent_id||'');
  if(!/^seti_[A-Za-z0-9_]+$/.test(id))throw Object.assign(new Error('Complete Stripe card entry first.'),{status:409});
  const setup=await stripeNativeRequest('GET','setup_intents/'+encodeURIComponent(id));
  const meta=setup.metadata||{};
  if(setup.status!=='succeeded'||!setup.payment_method||!setup.customer||
     meta.payment_flow!=='alygnn_zero_subscription_setup'||
     meta.product!==product||meta.employer_id!==user.id||
     meta.checkout_request_id!==String(input.checkout_request_id||'')||
     meta.promotion_code_id!==promotionId||meta.price_id!==priceId)
    throw Object.assign(new Error('Card setup has not been confirmed for this subscription.'),{status:409});
  // A customer-level default lets future normal renewal invoices use the card.
  const customerId=typeof setup.customer==='string'?setup.customer:setup.customer.id;
  const entitlement=await getEntitlement(user.id);
  const existingCustomer=entitlement?.stripe_plan_customer_id;
  if(existingCustomer&&existingCustomer!==customerId)
    throw Object.assign(new Error('The subscription billing customer has changed.'),{status:409});
  await stripeNativeRequest('POST','customers/'+encodeURIComponent(customerId),{
    'invoice_settings[default_payment_method]':setup.payment_method
  });
  return setup;
}

// Card collection for fully discounted app purchases. The SetupIntent never grants access;
// a verified Stripe $0 invoice is still required before anything is activated.
async function prepareIosZeroCardSetup({user,input,token,product}){
  if(input.source!=='capacitor_ios_app'||!nativePaymentSheetRequested(input)||
     input.terms_accepted!==true||input.product!==product){
    throw Object.assign(new Error('Invalid in-app card setup request.'),{status:400});
  }
  const requestId=String(input.checkout_request_id||'').trim();
  if(!/^[A-Za-z0-9_-]{8,120}$/.test(requestId))
    throw Object.assign(new Error('Invalid purchase reference.'),{status:400});
  const promo=await resolvePromotionCode(input.promotion_code);
  if(!promo?.promotion?.id)
    throw Object.assign(new Error('A verified promo code is required.'),{status:400});
  let amount=0,priceId='',jobId='',days=0,from='',to='',billing='',subscriptionId='';
  const ent=await getEntitlement(user.id);
  if(product==='job_boost'){
    jobId=String(input.job_id||'');days=Number(input.days);
    if(!Number.isInteger(days)||days<1||days>30)
      throw Object.assign(new Error('Choose a valid Boost duration.'),{status:400});
    await verifyOwnedActiveJob(token,user.id,jobId);
    amount=days*1500;priceId=PRICE_IDS.job_boost_day;
  }else{
    to=String(input.target_plan||'').toLowerCase();
    billing=String(input.billing||'').toLowerCase();
    const sub=ent?.test_mode===true?null:await resolveSubscription(user.id,ent);
    from=subscriptionPlan(ent,sub);
    const currentBilling=subscriptionBilling(ent,sub);
    const current=MANAGE_CATALOG[currentBilling]?.[from];
    const target=MANAGE_CATALOG[billing]?.[to];
    if(!current||!target||currentBilling!==billing||target.rank<=current.rank||
       (!subscriptionIsActive(sub)&&!(ent?.test_mode===true&&entitlementLooksActive(ent))))
      throw Object.assign(new Error('This immediate plan upgrade is not eligible.'),{status:409});
    const upgrade=fixedUpgradePrice(from,to,billing);
    if(!upgrade?.priceId||upgrade.cents!==target.cents-current.cents)
      throw Object.assign(new Error('The exact upgrade price cannot be verified.'),{status:409});
    amount=upgrade.cents;priceId=upgrade.priceId;subscriptionId=sub?.id||'';
  }
  const coupon=promo.coupon||{};
  const percent=Number(coupon.percent_off);
  const fixed=Number(coupon.amount_off);
  const total= coupon.percent_off!=null ? Math.max(0,Math.round(amount*(1-percent/100))):
    coupon.amount_off!=null && (!coupon.currency||String(coupon.currency).toLowerCase()==='usd')
      ? Math.max(0,amount-fixed) : amount;
  if(total!==0)throw Object.assign(new Error('This card setup requires a promo covering the entire purchase.'),{status:409});
  const customer=await ensureNativeStripeCustomer({user,employerId:user.id,
    address:normalizeBillingAddress(input.billing_address),
    preferredCustomerId:ent?.stripe_plan_customer_id||null});
  const key='alygnn-zero-card-'+require('crypto').createHash('sha256')
    .update([user.id,product,requestId,priceId,promo.promotion.id,jobId,to].join('|')).digest('hex').slice(0,45);
  const setup=await stripeNativeRequest('POST','setup_intents',{
    customer:customer.id,usage:'off_session','payment_method_types[0]':'card',
    'metadata[employer_id]':user.id,'metadata[product]':product,
    'metadata[payment_flow]':'alygnn_zero_card_setup',
    'metadata[checkout_request_id]':requestId,
    'metadata[promotion_code_id]':promo.promotion.id,
    'metadata[price_id]':priceId,
    'metadata[job_id]':jobId,'metadata[days]':String(days),
    'metadata[from_plan]':from,'metadata[to_plan]':to,
    'metadata[billing]':billing,'metadata[subscription_id]':subscriptionId
  },{'Idempotency-Key':key});
  if(!setup?.client_secret||!setup?.id)throw new Error('Stripe could not prepare the card form.');
  return {ok:true,setup_payment_sheet:true,setup_intent_id:setup.id,
    setup_intent_client_secret:setup.client_secret,
    publishable_key:process.env.STRIPE_PUBLISHABLE_KEY,amount_total_cents:0};
}
async function verifyIosZeroCardSetup({user,input,product}){
  if(input.source!=='capacitor_ios_app'||!nativePaymentSheetRequested(input)||
     input.terms_accepted!==true||input.product!==product)
    throw Object.assign(new Error('Invalid purchase confirmation.'),{status:400});
  const setupId=String(input.setup_intent_id||'');
  if(!/^seti_[A-Za-z0-9_]+$/.test(setupId))
    throw Object.assign(new Error('Missing Stripe card setup reference.'),{status:400});
  const setup=await stripeNativeRequest('GET','setup_intents/'+encodeURIComponent(setupId));
  const meta=setup.metadata||{};
  const promo=await resolvePromotionCode(input.promotion_code);
  if(setup.status!=='succeeded'||!setup.payment_method||!setup.customer||
     meta.payment_flow!=='alygnn_zero_card_setup'||
     meta.employer_id!==user.id||meta.product!==product||
     meta.checkout_request_id!==String(input.checkout_request_id||'')||
     !promo?.promotion?.id||meta.promotion_code_id!==promo.promotion.id)
    throw Object.assign(new Error('Stripe has not confirmed this card setup and promo.'),{status:409});
  if(product==='job_boost'){
    if(meta.job_id!==String(input.job_id||'')||meta.days!==String(input.days)||
       meta.price_id!==PRICE_IDS.job_boost_day)
      throw Object.assign(new Error('Boost details changed after card setup.'),{status:409});
  }else{
    if(meta.to_plan!==String(input.target_plan||'').toLowerCase()||
       meta.billing!==String(input.billing||'').toLowerCase()||
       meta.price_id!==fixedUpgradePrice(meta.from_plan,meta.to_plan,meta.billing)?.priceId)
      throw Object.assign(new Error('The plan upgrade changed after card setup.'),{status:409});
    const ent=await getEntitlement(user.id);
    const sub=ent?.test_mode===true?null:await resolveSubscription(user.id,ent);
    if(meta.from_plan!==subscriptionPlan(ent,sub)||
       meta.billing!==subscriptionBilling(ent,sub)||meta.subscription_id!==(sub?.id||''))
      throw Object.assign(new Error('The current plan has changed. Restart the checkout.'),{status:409});
  }
  return {setup,promo};
}

// Public browser return: a signed, short-lived capability tied to this Stripe session.
// Returns payment status only; does not fulfill a purchase or expose account data.
const returnCrypto = require('crypto');
function paymentReturnSignature(payload) {
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) throw new Error('Payment verification unavailable.');
  return returnCrypto.createHmac('sha256', secret).update('alygnn-ios-return-v1:' + payload).digest('hex');
}
function createPaymentReturnToken() {
  const payload = String(Math.floor(Date.now()/1000)) + '.' + returnCrypto.randomBytes(24).toString('hex');
  return payload + '.' + paymentReturnSignature(payload);
}
function validPaymentReturnToken(token) {
  if (!/^\d{10}\.[a-f0-9]{48}\.[a-f0-9]{64}$/.test(token)) return false;
  const [time, nonce, signature] = token.split('.');
  const age = Math.floor(Date.now()/1000) - Number(time);
  if (age < -60 || age > 48*3600) return false;
  const expected = paymentReturnSignature(time + '.' + nonce);
  return returnCrypto.timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(expected,'hex'));
}
function configureIosUpgradeReturn(params){
  const token=createPaymentReturnToken();
  params.success_url='https://alygnn.com/payment-success.html?session_id={CHECKOUT_SESSION_ID}&return_token='+encodeURIComponent(token);
  params.cancel_url='https://alygnn.com/payment-success.html?cancelled=1';
  params['metadata[source]']='ios_external_browser';
  params['metadata[payment_flow]']='checkout';
  params['metadata[ios_return_token]']=token;
}
async function publicIosPaymentReturn(req,res,input) {
  res.setHeader('Cache-Control','no-store');
  const id = String(input.session_id || '');
  const token = String(input.return_token || '');
  if (id.length > 250 || !/^cs_(?:live|test)_[A-Za-z0-9]+$/.test(id) || !validPaymentReturnToken(token))
    return send(res,400,{status:'unverified'});
  try {
    const checkout = await manageStripe('GET','checkout/sessions/'+encodeURIComponent(id));
    const meta = checkout.metadata || {};
    if (meta.source !== 'ios_external_browser' || meta.payment_flow !== 'checkout' || meta.ios_return_token !== token)
      return send(res,404,{status:'unverified'});
    const confirmed = checkout.status === 'complete' && ['paid','no_payment_required'].includes(checkout.payment_status);
    return send(res,200,{status:confirmed?'confirmed':checkout.status==='expired'?'expired':'pending'});
  } catch (_) {
    return send(res,503,{status:'unverified'});
  }
}

// Cancel only an authenticated employer's unpaid external iOS Checkout.
// Stripe's expiration operation is the authority: never replace a completed
// or ambiguous session, including when it completes during the expiration race.
async function expireIosCheckout(user,sessionId){
  const id=String(sessionId||'').trim();
  const fail=(message,status=409)=>Object.assign(new Error(message),{status});
  if(!/^cs_(?:live|test)_[A-Za-z0-9]+$/.test(id)||id.length>250)
    throw fail('A valid checkout session is required.',400);
  const path='checkout/sessions/'+encodeURIComponent(id);
  const check=(checkout)=>{
    const meta=checkout?.metadata||{};
    if(String(meta.employer_id||'')!==String(user.id)||meta.source!=='ios_external_browser')
      throw fail('This checkout cannot be canceled by this account.',403);
    if(checkout.payment_status!=='unpaid'||!['open','expired'].includes(checkout.status))
      throw fail('The previous checkout may have completed. Check Billing before starting another purchase.');
    return checkout.status;
  };
  let checkout=await manageStripe('GET',path);
  if(check(checkout)==='expired')return {status:'expired'};
  try{checkout=await manageStripe('POST',path+'/expire',{});}
  catch(error){
    // A second read resolves concurrent expiration or payment; fail closed.
    checkout=await manageStripe('GET',path);
  }
  if(check(checkout)!=='expired')throw fail('The previous checkout could not be canceled. Please try again later.');
  return {status:'expired'};
}

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });

  try {
    const returnInput = parseBody(req);
    if (returnInput.action === 'verify_ios_payment_return') return await publicIosPaymentReturn(req,res,returnInput);
    const token = bearer(req);
    if (!token) return send(res, 401, { error: 'Authentication required.' });

    const user = await supabaseUser(token);
    let input = parseBody(req);

    // Billing & plan management shares this existing Vercel function so the
    // Hobby deployment stays below the Serverless Function limit.
    const billingAction = String(input.action || '').toLowerCase();

    if(billingAction==='expire_ios_checkout'){
      res.setHeader('Cache-Control','no-store');
      return send(res,200,await expireIosCheckout(user,input.checkout_session_id));
    }

    if(billingAction==='prepare_ios_subscription_zero_setup'){
      const result=await prepareIosZeroSubscriptionSetup({user,input});
      return send(res,200,result);
    }
    if(billingAction==='finalize_ios_subscription_zero_setup'){
      // Verify the already-completed SetupIntent on the normal subscription path.
      // Never create access merely because the app claims a setup succeeded.
      input={...input,action:'',verified_setup_intent_id:input.setup_intent_id};
    }
    if(billingAction==='prepare_ios_boost_zero_setup'){
      const result=await prepareIosZeroCardSetup({user,input,token,product:'job_boost'});
      return send(res,200,result);
    }
    if(billingAction==='finalize_ios_boost_zero_setup'){
      const {setup,promo}=await verifyIosZeroCardSetup({user,input,product:'job_boost'});
      await verifyOwnedActiveJob(token,user.id,String(input.job_id||''));
      const days=Number(input.days);
      const result=await createIosDiscountedInvoice({
        user,input:{...input,__authToken:token,
          expected_setup_customer_id:typeof setup.customer==='string'?setup.customer:setup.customer.id},
        product:'job_boost',priceId:PRICE_IDS.job_boost_day,quantity:days,
        cents:days*1500,name:`Alygnn Job Boost — ${days} days`,
        jobId:String(input.job_id),days,promotionCodeId:promo.promotion.id
      });
      if(result.verified_payment!==true||result.boost_activated!==true||
         Number(result.amount_total_cents)!==0)
        throw Object.assign(new Error('Stripe did not confirm this $0 Boost invoice.'),{status:409});
      return send(res,200,result);
    }
    if(billingAction==='prepare_ios_plan_zero_setup'){
      const result=await prepareIosZeroCardSetup({user,input,token,product:'plan_upgrade'});
      return send(res,200,result);
    }
    if(billingAction==='finalize_ios_plan_zero_setup'){
      await verifyIosZeroCardSetup({user,input,product:'plan_upgrade'});
      return await runManageAction(res,user,{...input,__authToken:token,action:'change_plan',
        verified_setup_intent_id:input.setup_intent_id});
    }
    if(billingAction==='prepare_ios_weekly_zero_setup'){
      const result=await prepareIosWeeklyZeroPaymentMethod({user,input,token});
      return send(res,200,result);
    }
    if(billingAction==='finalize_ios_weekly_zero_setup'){
      const result=await finalizeIosWeeklyZeroPaymentMethod({user,input});
      return send(res,200,result);
    }

    if (billingAction==='sync_second_slot_checkout' || billingAction==='reconcile_second_slot_checkout') {
      const result=await reconcileVerifiedSecondSlot(
        user,
        billingAction==='sync_second_slot_checkout' ? input.checkout_session_id : null
      );
      return send(res,200,result);
    }

    if (billingAction==='sync_team_seat_checkout') {
      const result=await syncCompletedTeamSeatCheckout(user,input.checkout_session_id);
      return send(res,200,{ok:true,...result});
    }

    if (billingAction==='sync_weekly_slot_checkout') {
      const result=await syncCompletedWeeklySlotCheckout({user,checkoutSessionId:input.checkout_session_id});
      return send(res,200,result);
    }
    if(billingAction==='sync_weekly_slot_payment'){
      const intentId=String(input.payment_intent_id||'').trim();
      if(!/^pi_(?:[A-Za-z0-9_]+)$/.test(intentId))return send(res,400,{error:'Invalid payment reference.'});
      const intent=await manageStripe('GET','payment_intents/'+encodeURIComponent(intentId));
      if(String(intent.metadata?.employer_id||'')!==String(user.id)||
         String(intent.metadata?.product||'')!=='weekly_slot')return send(res,403,{error:'Not your Weekly Job Slot payment.'});
      if(intent.status!=='succeeded')return send(res,409,{error:'Stripe has not confirmed the payment.'});
      const result=await recordVerifiedWeeklySlotPurchase({
        employerId:user.id,reference:intent.id,amount:Number(intent.amount_received||intent.amount||0)
      });
      return send(res,200,{ok:true,synced:true,...result});
    }

    if(billingAction==='sync_ios_boost_payment'){
      const result=await syncIosBoostPayment({...user,access_token:token},input.payment_intent_id);
      return send(res,200,result);
    }
    if(billingAction==='sync_ios_discounted_invoice'){
      const result=await syncIosDiscountedInvoice(user,input.invoice_id);
      return send(res,200,result);
    }
    if(billingAction==='complete_ios_zero_boost'){
      if(input.terms_accepted!==true||input.source!=='capacitor_ios_app'||
         input.product!=='job_boost')return send(res,400,{error:'Invalid iOS Boost checkout request.'});
      const jobId=String(input.job_id||'');
      const days=Number(input.days);
      if(!jobId||!Number.isInteger(days)||days<1||days>30)return send(res,400,{error:'Invalid Boost job or duration.'});
      await verifyOwnedActiveJob(token,user.id,jobId);
      const promo=await resolvePromotionCode(input.promotion_code);
      if(!promo?.promotion?.id||Number(promo?.coupon?.percent_off)!==100){
        return send(res,400,{error:'A verified 100%-off Boost promotion is required.'});
      }
      const result=await createIosDiscountedInvoice({
        user,input:{...input,__authToken:token},product:'job_boost',
        priceId:PRICE_IDS.job_boost_day,quantity:days,cents:days*1500,
        name:`Alygnn Job Boost — ${days} day${days===1?'':'s'}`,jobId,days,
        promotionCodeId:promo.promotion.id
      });
      if(result.verified_payment!==true||result.boost_activated!==true){
        throw Object.assign(new Error('Stripe did not confirm the free Boost.'),{status:409});
      }
      return send(res,200,result);
    }

    if(billingAction==='validate_promo'){
      const resolved=await resolvePromotionCode(input.promotion_code);

      if(!resolved){
        return send(res,400,{
          error:'This promotion code is invalid, expired, or inactive.'
        });
      }

      return send(res,200,{
        ok:true,
        ...promotionSummary(resolved)
      });
    }
    if ([
      'summary',
      'change_plan',
      'preview_plan_change',
      'cancel_scheduled_change',
      'cancel_plan',
      'resume_plan',
      'cancel_second_slot',
      'resume_second_slot',
      'billing_portal'
    ].includes(billingAction)) {
      return await runManageAction(res, user, {...input,__authToken:token});
    }

    if (billingAction === 'sync_boost_checkout') {
      const result = await syncCompletedBoostCheckout({
        user,
        checkoutSessionId: input.checkout_session_id
      });
      return send(res, 200, result);
    }

    if (billingAction === 'sync_checkout_session') {
      const result=await syncCompletedPlanCheckout({user,checkoutSessionId:input.checkout_session_id});
      return send(res,200,result);
    }

    if (billingAction === 'sync_plan_upgrade_checkout') {
      const result=await syncCompletedPlanUpgradeCheckout({
        user,checkoutSessionId:input.checkout_session_id
      });
      return send(res,200,result);
    }

    if (billingAction === 'sync_plan_upgrade_payment') {
      const result = await syncPlanUpgradePayment({
        user,
        paymentIntentId: input.payment_intent_id
      });
      return send(res, 200, result);
    }

    if (input.terms_accepted !== true) return send(res, 400, { error: 'Terms must be accepted before checkout.' });

    const successUrl = allowedReturnUrl(
      input.success_url,
      'https://alygnn.com/employer-dashboard.html?payment=success'
    );
    const cancelUrl = allowedReturnUrl(
      input.cancel_url,
      'https://alygnn.com/employer-dashboard.html?payment=cancelled'
    );

    let product = String(input.product || '').toLowerCase();
    let plan = String(input.plan || '').toLowerCase();
    let billing = String(input.billing || '').toLowerCase();
    let name = '';
    let cents = 0;
    let mode = 'payment';
    let slots = 0;
    let days = 0;
    let jobId = '';
    let priceId = '';
    let quantity = 1;

    // Backward compatibility: the former $150 "single_job" product is now
    // the standalone $150/month Second Job Slot.
    if (!product && (billing === 'weekly' || plan === 'weekly_slot')) product = 'weekly_slot';
    if (!product && plan && plan !== 'single_job') product = 'job_plan';
    if (!product && plan === 'single_job') product = 'additional_slot';
    if (product === 'single_job') product = 'additional_slot';

    // This add-on is displayed in the app, but no Stripe Price exists in
    // this checkout catalogue yet. Never substitute a Launch/Growth/Scale
    // charge when the employer selected Urgently Hiring.
    if(product==='urgently_hiring_addon'){
      return send(res,400,{
        error:'Urgently Hiring checkout is not configured with a Stripe Price yet. No charge was created.'
      });
    }

    if (product === 'additional_slot') {
      const access = await getEmployerPostingAccess(token);

      if (!additionalSlotEligible(access)) {
        const message = access?.active_paid_plan === true
          ? 'The $150/month Second Job Slot is only for Free employers. Use a $99 Weekly Job Slot or upgrade your plan.'
          : 'Your Second Job Slot is already active.';
        return send(res, 400, { error: message });
      }

      plan = 'second_job_slot';
      billing = 'monthly';
      name = 'Alygnn Second Job Slot';
      cents = 15000;
      slots = 1;
      mode = 'subscription';
      priceId = PRICE_IDS.second_job_slot_monthly;

    } else if (product === 'job_boost') {
      jobId = String(input.job_id || '');
      days = Math.max(1, Math.min(30, Number.parseInt(input.days || Math.ceil(Number(input.duration_hours || 24) / 24), 10) || 1));
      if (!jobId) return send(res, 400, { error: 'Job ID is required for Job Boost.' });
      await verifyOwnedActiveJob(token, user.id, jobId);
      name = `Alygnn Job Boost — ${days} day${days === 1 ? '' : 's'}`;
      cents = 1500 * days;
      billing = 'one_time';
      mode = 'payment';
      priceId = PRICE_IDS.job_boost_day;
      quantity = days;

    } else if (product === 'team_seat') {
      const teamAccess = await getMyTeamAccess(token);
      const currentPlan = String(teamAccess?.plan || '').toLowerCase();
      const seat = teamSeatPrice(currentPlan);

      if (teamAccess?.is_owner !== true) {
        return send(res, 403, { error: 'Only the company owner can purchase an additional team seat.' });
      }
      if (teamAccess?.can_purchase_seat !== true || !seat) {
        return send(res, 400, { error: 'An additional team seat is not available for this company right now.' });
      }

      plan = currentPlan;
      billing = 'monthly';
      name = `Alygnn ${currentPlan.charAt(0).toUpperCase()+currentPlan.slice(1)} Extra Team Seat`;
      cents = seat.cents;
      slots = 1;
      mode = 'subscription';
      priceId = seat.priceId;

    } else if (product === 'weekly_slot' || billing === 'weekly' || plan === 'weekly_slot') {
      product = 'weekly_slot';
      billing = 'weekly';
      plan = 'weekly_slot';

      const access = await getEmployerPostingAccess(token);
      if (access?.candidate_access_locked === true) {
        return send(res, 402, {
          error: 'Update your payment method before adding another Weekly Job Slot.',
          payment_issue: true
        });
      }
      // Universal $99/7-day price. Server selects the Stripe Price;
      // never trust a client-supplied amount. Works for Free and paid plans.
      const item = CHECKOUT_CATALOG.weekly.weekly_slot;
      name = item.name;
      cents = item.cents;
      slots = item.slots;
      mode = item.mode;
      priceId = item.priceId;


    } else {
      product = 'job_plan';
      const item = CHECKOUT_CATALOG[billing]?.[plan];
      if (!item) return send(res, 400, { error: 'Unknown Alygnn plan or billing period.' });

      // Do not create a second paid plan while an employer already has one active.
      // Existing recurring subscribers change plans through Billing & plan so
      // every plan or billing-cadence change is scheduled for the next renewal.
      if (billing === 'monthly' || billing === 'quarterly') {
        const access = await getEmployerPostingAccess(token);
        const currentPlan = String(access?.plan || '').toLowerCase();
        const currentBilling = String(access?.billing_period || '').toLowerCase();
        // A canceled subscription can leave stale paid-plan access in Supabase.
        // Verify the actual Stripe subscription before refusing a new purchase.
        // Stripe lookup errors must fail closed, not silently allow duplicates.
        let hasLiveRecurringPlan = access?.active_paid_plan === true;
        const currentEnt = await getEntitlement(user.id);
        if (shouldResolveSubscription(currentEnt)) {
          const liveSubscription = await resolveSubscription(user.id, currentEnt);
          hasLiveRecurringPlan = subscriptionIsActive(liveSubscription);
        }
        if (
          hasLiveRecurringPlan &&
          ['monthly','quarterly'].includes(currentBilling) &&
          ['launch','growth','scale','business','enterprise'].includes(currentPlan)
        ) {
          return send(res, 409, {
            error: 'You already have an active paid plan. Change it from Pricing or Settings → Billing & plan; the selected plan will take effect at your next renewal and nothing is charged today.',
            manage_plan: true
          });
        }
      }

      name = item.name;
      cents = item.cents;
      slots = item.slots;
      mode = item.mode;
      priceId = item.priceId;
    }

    if (!priceId) {
      return send(res, 500, { error: 'Stripe Price ID is not configured for this Alygnn product.' });
    }

    const requestedPromotionCode=
      String(input.promotion_code||'').trim().toUpperCase();

    const resolvedPromotion=
      requestedPromotionCode
        ?await resolvePromotionCode(requestedPromotionCode)
        :null;

    if(requestedPromotionCode&&!resolvedPromotion){
      return send(res,400,{
        error:'This promotion code is invalid, expired, or inactive.'
      });
    }

    const promotionCodeId=
      resolvedPromotion?.promotion?.id||'';

    const metadata = {
      employer_id: user.id,
      employer_email: user.email || '',
      product,
      plan,
      billing,
      slots: slots || '',
      job_id: jobId,
      days: days || '',
      unit_amount_cents: product === 'job_boost' ? '1500' : cents,
      stripe_price_id: priceId,
      source: String(input.source || 'website'),
      terms_version: String(input.terms_version || ''),
      promotion_code: requestedPromotionCode || ''
    };

    // Opt-in exclusively from the iOS app's verified 100%-off weekly flow.
    // Website, Android, ordinary coupons and all other products use the
    // unchanged Stripe checkout code immediately below this branch.
    if(input.native_zero_checkout===true){
      if(product!=='weekly_slot'||String(input.source||'')!=='capacitor_app'||
         !nativePaymentSheetRequested(input)||!promotionCodeId||
         Number(resolvedPromotion?.coupon?.percent_off)!==100){
        return send(res,400,{error:'A valid 100% Weekly Job Slot promotion is required for iOS in-app checkout.'});
      }
      const result=await confirmIosZeroWeeklyInvoice({
        user,input,promotionCodeId,priceId,cents,name
      });
      return send(res,200,result);
    }

    // iOS-only: apply partial/100%-off one-time promotions on Stripe invoices,
    // then present the resulting native PaymentSheet (or fulfill a verified $0 invoice).
    // Android and website remain on their existing Stripe Checkout flows.
    if(input.ios_native_invoice_checkout===true){
      if(String(input.source||'')!=='capacitor_ios_app'||!nativePaymentSheetRequested(input)||
         !['weekly_slot','job_boost'].includes(product)||!promotionCodeId){
        return send(res,400,{error:'This iOS promotional checkout is unavailable.'});
      }
      const result=await createIosDiscountedInvoice({
        user,input:{...input,__authToken:token},product,priceId,quantity,cents,name,
        jobId,days,promotionCodeId
      });
      return send(res,200,result);
    }

    if(String(input.source||'')==='capacitor_ios_app'&&
       nativePaymentSheetRequested(input)&&mode==='subscription'&&promotionCodeId){
      const coupon=resolvedPromotion?.coupon||{};
      const remaining=coupon.percent_off!=null
        ?Math.max(0,Math.round(cents*(1-Number(coupon.percent_off)/100)))
        :coupon.amount_off!=null&&(!coupon.currency||String(coupon.currency).toLowerCase()==='usd')
        ?Math.max(0,cents-Number(coupon.amount_off)):cents;
      if(remaining===0){
        await verifyIosZeroSubscriptionSetup({user,input,product,priceId,promotionId:promotionCodeId});
      }
    }

    const useNativePaymentSheet=
      nativePaymentSheetRequested(input) &&
      !(promotionCodeId && mode==='payment');
    if(nativePaymentSheetRequested(input)&&promotionCodeId&&mode==='payment'&&
       ['capacitor_ios_app','capacitor_app'].includes(String(input.source||''))){
      return send(res,409,{error:'Discounted in-app purchases must use the verified Stripe invoice payment sheet. Update your checkout app.'});
    }

    // Avoid double-granting weekly slots: hosted Checkout emits both the
    // PaymentIntent and Checkout events; only one of those should fulfill.
    metadata.payment_flow = useNativePaymentSheet ? 'native' : 'checkout';

    if (useNativePaymentSheet) {
      let preferredCustomerId=null;

      // Reuse the plan customer whenever one already exists. This keeps saved
      // billing details and recurring purchases on the same Stripe Customer.
      try{
        const ent=await getEntitlement(user.id);
        let sub=null;
        if(shouldResolveSubscription(ent)){
          try{sub=await resolveSubscription(user.id,ent);}catch(_error){}
        }
        preferredCustomerId=stripeCustomerId(sub,ent);
      }catch(_error){}

      const native=await createNativePaymentSheetCheckout({
        user,
        employerId:user.id,
        input,
        mode,
        priceId,
        quantity,
        cents,
        name,
        metadata,
        preferredCustomerId,
        promotionCodeId
      });

      return send(res,200,native);
    }

    // Only external iOS Checkout requests get the new browser return page.
    // Existing website and Android URLs are preserved exactly.
    const iosBrowserReturn = metadata.source === 'ios_external_browser';
    const returnToken = iosBrowserReturn ? createPaymentReturnToken() : '';
    if (iosBrowserReturn) metadata.ios_return_token = returnToken;
    const params = {
      mode,
      success_url: iosBrowserReturn
        ? 'https://alygnn.com/payment-success.html?session_id={CHECKOUT_SESSION_ID}&return_token='+encodeURIComponent(returnToken)
        : successUrl,
      cancel_url: iosBrowserReturn
        ? 'https://alygnn.com/payment-success.html?cancelled=1'
        : cancelUrl,
      customer_email: user.email || undefined,
      'line_items[0][quantity]': quantity,
      'automatic_tax[enabled]': 'true',
      billing_address_collection: 'auto'
    };
    params['line_items[0][price]']=priceId;
    if(mode==='payment' && input.save_payment_method===true){
      params.customer_creation='always';
      params['payment_intent_data[setup_future_usage]']='off_session';
    }

    if(promotionCodeId){
      params['discounts[0][promotion_code]']=promotionCodeId;
    }else{
      params.allow_promotion_codes='true';
    }

    Object.entries(metadata).forEach(([key, value]) => {
      params[`metadata[${key}]`] = value;
      if (key === 'ios_return_token') return;
      if (mode === 'subscription') params[`subscription_data[metadata][${key}]`] = value;
      else params[`payment_intent_data[metadata][${key}]`] = value;
    });

    const session = await stripeCreateCheckout(params);
    return send(res, 200, { url: session.url, id: session.id });
  } catch (error) {
    console.error('Alygnn billing/checkout error:', error);
    return send(res, error.status&&error.status>=400&&error.status<500?error.status:500, { error: error?.message || 'Could not complete billing request.' });
  }
};
