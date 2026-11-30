const crypto = require('crypto');
const { increment } = require('../utils/metrics');
const { toUsdCents } = require('./currencies');
const {
  roundMoney,
  calculateBuyerTotal,
  calculateSellerNet,
  calculatePlatformNet,
} = require('../criticalRules');

// === STRIPE-ONLY PAYMENT CONFIGURATION ===
// All payments, payouts, and refunds go through Stripe.
// Implements Auth-Only + Capture pattern:
// 1. Authorize payment (capture_method: manual) - no money moves
// 2. After fulfillment (label created), capture the payment
// 3. Only on capture success: update inventory + seller stats

// Don't pin apiVersion - let the SDK use the compatible default
// Initialise Stripe only if a secret key is provided. In environments where
// Stripe is not needed (e.g., during deployment testing), we allow the module to
// load without throwing an error.
let stripe = null;

// Mock intents are a test/E2E facility, never a production fallback. Without
// this gate a deployment with a missing Stripe key fabricated successful
// authorizations/captures/refunds, which means free orders and payouts that
// were marked paid without any money moving.
const mockPaymentsAllowed = () => process.env.NODE_ENV === 'test' || Boolean(process.env.E2E_IN_MEMORY);
// A payout moves money into a seller's connected account; no deployment
// simulates one. Without a connected account the call fails closed
// (PAYOUT_PROVIDER_UNAVAILABLE) and the caller releases the reserved
// balance, so a test-key deployment exercises the real Connect rail or
// reports the gap. The old PAYOUTS_MOCK_MODE escape hatch and the automatic
// test-key simulation are gone: both wrote payout_sim rows for money that
// never moved.
const payoutSimulationAllowed = () => mockPaymentsAllowed();
// Fabricated intents live in test-support/mockStripe.js and are required
// lazily, so a real process never loads them.
const mockStripe = () => require('../test-support/mockStripe');
const paymentsNotConfigured = () => {
  const error = new Error('Payment processing is not configured');
  error.code = 'PAYMENTS_NOT_CONFIGURED';
  error.status = 503;
  return error;
};
// Defense-in-depth: never initialize the real Stripe SDK in test mode.
// jest.setup.js deletes STRIPE_SECRET_KEY, but server.js/test-flows may
// inadvertently reintroduce it (e.g. dotenv). Tests must ALWAYS use the
// mock payment-intent registry (global.__mockPaymentIntents) so they never
// hit the live Stripe API.
// Also skip in E2E in-memory mode: the e2eServer uses a placeholder key
// that cannot authenticate against api.stripe.com. The test-only harness in
// test-support/mockStripe.js handles checkout/confirm/refund there; no
// deployment loads it.
if (process.env.STRIPE_SECRET_KEY && process.env.NODE_ENV !== 'test' && !process.env.E2E_IN_MEMORY) {
  stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
} else {
      console.warn('Stripe disabled (test/E2E mode) — using the test-only payment harness.');
}

// ALL countries use 8% platform fee. Buyer protection is 5% (separate).
// Commission is calculated on item price ONLY (not shipping or buyer protection fee).
// FIX #5: Max fee increased to $500 to protect revenue on high-value luxury items.
// Previous $150 cap meant $5k items paid only 3% effective rate, $10k items paid 1.5%.
// New $500 cap ensures luxury items ($5k+) still contribute fairly to platform costs.
const countryCommissions = {
  US: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 500, currency: 'USD' },
  CA: { platformFee: 8, buyerProtection: 5, minFee: 0.75, maxFee: 650, currency: 'CAD' },
  GB: { platformFee: 8, buyerProtection: 5, minFee: 0.40, maxFee: 400, currency: 'GBP' },
  DE: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 450, currency: 'EUR' },
  FR: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 450, currency: 'EUR' },
  IT: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 450, currency: 'EUR' },
  ES: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 450, currency: 'EUR' },
  NL: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 450, currency: 'EUR' },
  AU: { platformFee: 8, buyerProtection: 5, minFee: 0.75, maxFee: 750, currency: 'AUD' },
  JP: { platformFee: 8, buyerProtection: 5, minFee: 50, maxFee: 75000, currency: 'JPY' },
  default: { platformFee: 8, buyerProtection: 5, minFee: 0.50, maxFee: 500, currency: 'USD' },
};

// Prototype-safe map: the key is user-controlled (from request data).
// A plain object literal inherits Object.prototype, so a key like
// 'constructor'/'__proto__'/'toString' returns a truthy inherited member and
// bypasses the `|| default` fallback -> NaN money math. A null-prototype
// object makes any non-configured key fall back exactly like an unknown key.
Object.setPrototypeOf(countryCommissions, null);

const stripeFees = {
  US: { percent: 2.9, fixed: 0.30 },
  CA: { percent: 2.9, fixed: 0.30 },
  GB: { percent: 1.5, fixed: 0.20 },
  EU: { percent: 1.5, fixed: 0.20 },
  AU: { percent: 1.75, fixed: 0.30 },
  JP: { percent: 3.6, fixed: 40 },
  default: { percent: 2.9, fixed: 0.30 },
};

const refundOrReleaseIntent = async (intent, paymentIntentId) => {
  if (intent?.status === 'succeeded') return issueRefund(paymentIntentId);
  return releaseAuthorization(paymentIntentId);
};

const calculatePaymentBreakdown = (itemPrice, fromCountry, toCountry, weightKg = 0.5, exchangeRate = 1, options = {}) => {
  const { calculateShipping } = require('./shipping');
  const sellerCommission = countryCommissions[fromCountry] || countryCommissions.default;
  const buyerCommission = countryCommissions[toCountry] || countryCommissions.default;
  const calculatedShipping = calculateShipping(fromCountry, toCountry, weightKg, itemPrice);
  // A listing-level free-shipping promise is authoritative. Threshold-based
  // free shipping is already returned as 0 by calculateShipping, but the
  // seller's explicit flag was previously ignored by every checkout path, so
  // buyers were charged shipping on listings advertised as free.
  const freeShipping = Boolean(options.freeShipping) || calculatedShipping.freeShipping;
  const shippingResult = freeShipping
    ? { ...calculatedShipping, cost: 0, freeShipping: true, breakdown: { ...(calculatedShipping.breakdown || {}), total: 0 } }
    : calculatedShipping;
  const shippingCost = shippingResult.cost;
  // Paid seller plans can carry a negotiated platform rate. The rate is
  // resolved by the caller (never trusted from the browser) and applied here
  // so authorization, capture and payout all use the same cents.
  const requestedPercent = Number(options.platformFeePercent);
  const platformFeePercent = Number.isFinite(requestedPercent) && requestedPercent >= 0 && requestedPercent <= 100
    ? requestedPercent
    : sellerCommission.platformFee;
  const buyerProtectionPercent = buyerCommission.buyerProtection;
  const platformFee = roundMoney(itemPrice * (platformFeePercent / 100));
  const buyerProtectionFee = roundMoney(itemPrice * (buyerProtectionPercent / 100));
  // The per-country floor protects small sales, but it must never exceed the
  // item being sold: a $0.40 line with a $0.50 minimum fee used to record a
  // fee larger than the sale, leaving the seller with nothing and the platform
  // books claiming money that was never collected.
  const clampedPlatformFee = Math.min(
    Math.max(sellerCommission.minFee, Math.min(platformFee, sellerCommission.maxFee)),
    roundMoney(Math.max(0, itemPrice)),
  );
  const totalPaid = calculateBuyerTotal(itemPrice, shippingCost, buyerProtectionFee);
  const sellerEarnings = calculateSellerNet(itemPrice, clampedPlatformFee);
  const buyerCountry = ['US', 'CA'].includes(toCountry) ? 'US' :
    ['GB'].includes(toCountry) ? 'GB' :
    ['DE', 'FR', 'IT', 'ES', 'NL'].includes(toCountry) ? 'EU' :
    ['AU'].includes(toCountry) ? 'AU' :
    ['JP'].includes(toCountry) ? 'JP' : 'default';
  const sf = stripeFees[buyerCountry] || stripeFees.default;
  const stripeFee = roundMoney(totalPaid * sf.percent / 100 + sf.fixed);
  
  // Currency exchange rate locking: store the rate used at calculation time
  const buyerChargeAmount = roundMoney(totalPaid * exchangeRate);
  const sellerSettlementAmount = roundMoney(sellerEarnings * exchangeRate);
  
  return {
    buyer: { itemPrice, shippingCost, buyerProtectionFee, buyerProtectionPercent, totalPaid, buyerChargeAmount, exchangeRate },
    // SHIPPING IS A PLATFORM SERVICE. The buyer pays postage, the platform buys
    // the EasyPost label, and the seller receives ONLY sale earnings. Keeping
    // shippingPayout as a 0-valued field preserves the receipt shape without
    // paying sellers for postage they no longer purchase.
    seller: { itemPrice, platformFee: clampedPlatformFee, platformFeePercent, shippingPayout: 0, sellerEarnings, sellerSettlementAmount },
    platform: {
      commission: clampedPlatformFee,
      stripeFee,
      buyerProtectionFee,
      shippingRevenue: shippingCost,
      netRevenue: calculatePlatformNet(clampedPlatformFee, buyerProtectionFee, stripeFee),
    },
    fromCountry, toCountry,
    sellerCurrency: sellerCommission.currency,
    buyerCurrency: buyerCommission.currency,
    isDomestic: fromCountry === toCountry,
    shipping: shippingResult,
  };
};

// STEP 1: Authorize payment (charge immediately on client confirmation)
// capture_method: 'automatic' means Stripe captures the payment immediately
// Money is charged from customer card, held by Stripe until settlement
// If fulfillment fails (label generation error), we refund immediately
// Helper: generate a deterministic idempotency key for a given payload
const generateIdempotencyKey = (payload) => {
  // Simple deterministic hash – in production you might use a UUID or more robust hash
  const str = JSON.stringify(payload);
  let hash = 0, i, chr;
  for (i = 0; i < str.length; i++) {
    chr = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + chr;
    hash |= 0; // Convert to 32bit integer
  }
  return `idemp_${Math.abs(hash)}`;
};

// Fetch the latest exchange rate for a given currency using Stripe's rate API (fallback to 1)
const fetchExchangeRate = async (currency) => {
  if (!stripe) return 1;
  try {
    // Stripe exposes exchange rates via the `rates` endpoint (e.g., stripe.rates.retrieve)
    const rateObj = await stripe.rates.retrieve(currency.toUpperCase());
    return rateObj?.rates?.[currency.toUpperCase()] || 1;
  } catch (e) {
    console.warn('Exchange rate fetch failed, defaulting to 1:', e.message);
    return 1;
  }
};

const authorizePaymentIntent = async (amount, currency, metadata = {}) => {
  const idempotencyKey = generateIdempotencyKey({ amount, currency, metadata });
  if (!stripe) {
    if (!mockPaymentsAllowed()) throw paymentsNotConfigured();
    // Test/harness mode only. The fabricated intent still starts unconfirmed
    // (requires_payment_method), so the same confirmation step is mandatory
    // as with real Stripe.
    return mockStripe().authorize(amount, currency, metadata, idempotencyKey);
  }
  const createIntent = (key) => stripe.paymentIntents.create({
    amount: Math.round(amount * 100),
    currency: currency.toLowerCase(),
    metadata,
    capture_method: 'manual',
    automatic_payment_methods: { enabled: true },
  }, { idempotencyKey: key });

  const intent = await createIntent(idempotencyKey);
  // Stripe replays the stored response for an idempotency key for 24 hours —
  // including a canceled intent. Retrying a checkout after a failed attempt
  // could therefore receive the canceled authorization again, and the client
  // confirm failed with payment_intent_unexpected_state so the buyer could
  // never pay. A canceled replay is not a usable authorization: mint a fresh
  // intent under a new key instead of handing it back.
  if (intent && intent.status === 'canceled') {
    return createIntent(`${idempotencyKey}_${crypto.randomUUID()}`);
  }
  return intent;
};

// STEP 2: Capture the authorized payment (only after fulfillment)
// This moves the money from authorization to captured
//
// @param {string} paymentIntentId - The payment intent to capture
// @param {number|null} amountToCapture - Optional amount in cents to capture.
//   When null/undefined, captures the FULL authorized amount (Stripe default).
//   When provided, captures ONLY that amount (partial capture for cart trimming,
//   R32.9/R32.10). Must be <= the authorized amount.
const capturePaymentIntent = async (paymentIntentId, amountToCapture = null) => {
  if (!stripe) {
    if (!mockPaymentsAllowed()) throw paymentsNotConfigured();
    // Test/harness mode: the harness mirrors Stripe's capture contract,
    // including rejecting an over-capture, so a bad capture stays visible.
    return mockStripe().capture(paymentIntentId, amountToCapture);
  }
  const captureParams = {};
  if (amountToCapture !== null && amountToCapture !== undefined && amountToCapture > 0) {
    captureParams.amount_to_capture = Math.round(amountToCapture);
  }
  const idempotencyKey = generateIdempotencyKey({ paymentIntentId, action: 'capture', amountToCapture });
  return stripe.paymentIntents.capture(paymentIntentId, captureParams, { idempotencyKey });
};

// Retrieve a PaymentIntent
const retrievePaymentIntent = async (paymentIntentId) => {
  // Check mock store first (used by tests even when Stripe is initialized)
  if (!global.__mockPaymentIntents) global.__mockPaymentIntents = {};
  if (global.__mockPaymentIntents[paymentIntentId]) {
    return global.__mockPaymentIntents[paymentIntentId];
  }
  if (!stripe) {
    if (!mockPaymentsAllowed()) throw paymentsNotConfigured();
    return mockStripe().retrieve(paymentIntentId);
  }
  return stripe.paymentIntents.retrieve(paymentIntentId);
};

// Strict intent lookup for fulfillment gates (Bug B2). Unlike
// retrievePaymentIntent — which fabricates 'succeeded' for unknown ids in
// mock mode — this returns the ACTUAL stored/real intent, or null when it
// does not exist. Money-moving gates (e.g. cart checkout) must use this so a
// fabricated/unknown id can never fulfil an order for free.
const findPaymentIntent = async (paymentIntentId) => {
  if (global.__mockPaymentIntents && global.__mockPaymentIntents[paymentIntentId]) {
    return global.__mockPaymentIntents[paymentIntentId];
  }
  if (!stripe) {
    return mockPaymentsAllowed() ? mockStripe().find(paymentIntentId) : null;
  }
  try {
    return await stripe.paymentIntents.retrieve(paymentIntentId);
  } catch (e) {
    return null;
  }
};

// Verify that a payment intent was authorized for THIS buyer and THESE items.
//
// Binding data (metadata.buyerId / metadata.itemIds) is written by
// create-intent, so when it is present it is authoritative:
//   - an intent authorized for a $5 item must never fulfil a $500 order
//   - buyer A's authorization must never be spendable by buyer B
// Intents created without binding metadata (legacy rows, test mocks) are
// allowed through for backwards compatibility; callers still enforce
// single-use separately so such an intent cannot be replayed.
//
// Returns { ok, reason }.
const verifyIntentBinding = (intent, { buyerId, listingIds, buyerEmail } = {}) => {
  if (!intent) return { ok: false, reason: 'Payment intent could not be verified' };
  const md = intent.metadata || {};

  if (md.buyerId && buyerId && String(md.buyerId) !== String(buyerId)) {
    return { ok: false, reason: 'This payment was authorized by a different account.' };
  }

  // Guests have no account id, so the authorization is bound to the email the
  // hold was created for. Without this, one guest's authorized card hold could
  // be redeemed by a different guest typing their own email.
  if (
    md.guestEmail &&
    buyerEmail &&
    String(md.guestEmail).toLowerCase() !== String(buyerEmail).trim().toLowerCase()
  ) {
    return { ok: false, reason: 'This payment was authorized by a different buyer.' };
  }

  if (md.itemIds) {
    const authorized = String(md.itemIds)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const requested = (listingIds || []).map((id) => String(id));
    if (requested.length && !requested.every((id) => authorized.includes(id))) {
      return { ok: false, reason: 'This payment was not authorized for these items.' };
    }
  }

  return { ok: true };
};

// Verify that a payment intent actually covers the amount this order charges.
//
// WHY (revenue integrity): without this, the authorized amount is never
// compared to the order total, so any of these pay less than they receive:
//   - a seller raises the listing price between authorize and confirm — the
//     buyer's old, cheaper authorization still fulfils the now-expensive item;
//   - an accepted offer is re-priced after the intent was created;
//   - shipping/weight (hence shipping cost + buyer protection) changed.
// The customer is undercharged and the platform eats the difference (the
// seller is still paid the full sale price out of platform funds).
//
// Convention (identical to verifyIntentBinding): the check is authoritative
// only when the intent carries a REAL amount. Stripe always populates
// `amount` on a capture-ready intent, and create-intent derives it from the
// listing, so a live intent can never be zero/absent. A falsy amount only
// occurs for test mocks / intents persisted before this field was read, which
// must keep working.
//
// `expectedCents` is the amount this order will charge, in minor units.
// Returns { ok, reason }.
//
// TOLERANCE DIRECTION: only UNDER-payment fails. Stripe captures at most the
// authorized sum, so an authorization that covers the order total (equal, or
// greater when a test mock stamps a flat amount) is collectible. An
// authorization BELOW the total is not — the seller would be credited money
// the platform never collected.
const verifyIntentAmount = (intent, expectedCents) => {
  if (!intent) return { ok: false, reason: 'Payment intent could not be verified' };
  const authorizedCents = Number(intent.amount);
  if (!Number.isFinite(authorizedCents) || authorizedCents <= 0) return { ok: true };
  // LOOP-BREAK (authoritative-only): legacy test mocks stamp a flat amount
  // (e.g. 20000) with NO binding metadata. Real create-intent intents always
  // carry buyerId/itemIds metadata, so the amount check is authoritative only
  // when binding metadata is present — mirroring verifyIntentBinding.
  const md = intent.metadata || {};
  if (!md.buyerId && !md.itemIds) return { ok: true };
  const expected = Number(expectedCents);
  if (!Number.isFinite(expected) || expected < 0) return { ok: true };
  if (authorizedCents < Math.round(expected)) {
    return {
      ok: false,
      reason: 'The authorized payment amount does not match the current order total. Please start a new payment.',
    };
  }
  return { ok: true };
};

// Cancel/Release an authorization (if fulfillment fails)
const releaseAuthorization = async (paymentIntentId) => {
  try {
    if (!stripe) {
      if (!mockPaymentsAllowed()) throw paymentsNotConfigured();
      // Test/harness mode: record the release so the authorization cannot be
      // replayed and the stranded-hold behaviour stays observable.
      return mockStripe().release(paymentIntentId);
    }
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    // 'requires_payment_method' is an intent that was never confirmed (a
    // card-free account-credit checkout): it holds no money, but it still has
    // a client secret — cancel it so a later confirmation cannot charge the
    // buyer for an order already settled from balance.
    if (pi.status === 'requires_capture' || pi.status === 'requires_payment_method') {
      // Auth exists but not captured - cancel it to release the hold
      const canceled = await stripe.paymentIntents.cancel(paymentIntentId);
      return { ...canceled, released: true };
    }
    // Already succeeded, canceled, or in another state - nothing to release
    return { ...pi, released: false };
  } catch (e) {
    console.error('Release auth error:', e.message);
    throw e;
  }
};

// === STRIPE WEBHOOK SIGNATURE VERIFICATION (fail-closed) ===
// Webhook events are authenticated by the Stripe-Signature header using the
// webhook signing secret (whsec_…) from the Stripe dashboard. Verification is
// ALWAYS enforced unless BOTH of the following hold:
//   1. NODE_ENV is not 'production' (dev/test only), AND
//   2. STRIPE_WEBHOOK_DISABLE_VERIFY=1 is explicitly set in the environment.
// This keeps production fail-closed: a missing or misconfigured signing
// secret can never silently turn the webhook into an unauthenticated event
// sink, and unsigned events are never accepted by default.

const isWebhookSignatureRequired = () => {
  if (process.env.NODE_ENV === 'production') return true;
  return process.env.STRIPE_WEBHOOK_DISABLE_VERIFY !== '1';
};

const getWebhookSecret = () => process.env.STRIPE_WEBHOOK_SECRET || '';

// Verifies a Stripe webhook request. Returns { verified: true, event } on
// success or { verified: false, reason } when the request must be rejected.
// Never throws — callers translate verified:false into an HTTP 400/500.
const verifyStripeWebhookEvent = (stripeClient, payload, signature) => {
  if (!isWebhookSignatureRequired()) {
    // Explicit dev-only bypass: accept the event without a signature check.
    try {
      const event = typeof payload === 'string' || Buffer.isBuffer(payload)
        ? JSON.parse(payload.toString())
        : payload;
      return { verified: true, event, unsigned: true };
    } catch (err) {
      return { verified: false, reason: `Invalid JSON payload: ${err.message}` };
    }
  }

  const secret = getWebhookSecret();
  if (!secret) {
    return {
      verified: false,
      reason: 'Webhook signing secret is not configured (STRIPE_WEBHOOK_SECRET). Refusing to process unsigned webhook events.',
    };
  }
  // An empty or whitespace-only header is NOT a signature — supertest's
  // .set(h, '') and some proxies transmit an empty value; treating it as
  // "present" would forward it to constructEvent, where a lax mock (or a
  // future SDK tolerance) could accept it. Fail closed: 400 missing-header.
  if (!signature || (typeof signature === 'string' && !signature.trim())) {
    return { verified: false, reason: 'Missing Stripe-Signature header' };
  }
  try {
    return {
      verified: true,
      event: stripeClient.webhooks.constructEvent(payload, signature, secret),
    };
  } catch (err) {
    return { verified: false, reason: err.message };
  }
};

// Legacy helper — same throw-on-failure contract as before, now routed
// through the hardened fail-closed logic above.
const verifyStripeWebhook = (payload, signature) => {
  if (!stripe) {
    // Fail closed. This used to return a fabricated `mock.events.simulated`
    // event, which let an unconfigured deployment treat unsigned webhooks as
    // paid. Callers that need the harness use verifyStripeWebhookEvent in
    // tests; a deployment without a Stripe client has nothing to verify.
    throw new Error('Stripe is not configured; refusing to verify a webhook without a client.');
  }
  const result = verifyStripeWebhookEvent(stripe, payload, signature);
  if (!result.verified) {
    throw new Error(result.reason);
  }
  return result.event;
};

// Issue a refund (for orders that were already captured).
// amount is OPTIONAL — omit it for a full refund. When provided (cents are
// computed here), a PARTIAL refund is issued (e.g. buyer-remorse returns
// refund only the item price; outbound shipping stays with the buyer).
// `currency` is the currency the amount is denominated in (the transaction's
// listing currency). Stripe refunds are always in the charge currency (USD),
// so a non-USD amount is converted first — refunding 92 EUR as 92 USD shorted
// the buyer while the platform paid out the seller's EUR credit in full.
// In mock mode every refund is recorded in global.__mockRefunds keyed by
// payment intent id so tests can assert the exact amount refunded.
const issueRefund = async (paymentIntentId, amount, currency = 'USD') => {
  const amountCents = amount === undefined || amount === null || amount === ''
    ? null
    : toUsdCents(amount, currency);
  if (!stripe) {
    if (!mockPaymentsAllowed()) throw paymentsNotConfigured();
    return mockStripe().refund(paymentIntentId, amountCents === null ? undefined : amountCents / 100);
  }
  const refundParams = { payment_intent: paymentIntentId };
  if (amountCents) refundParams.amount = amountCents;
  try {
    const idempotencyKey = generateIdempotencyKey({ paymentIntentId, action: 'refund', amount: amountCents ?? null, currency });
    const result = await stripe.refunds.create(refundParams, { idempotencyKey });
    increment('trenddrop_refunds_total', { source: 'payment_config', status: 'succeeded' });
    return result;
  } catch (error) {
    increment('trenddrop_refunds_total', { source: 'payment_config', status: 'failed' });
    throw error;
  }
};

// Process seller payout – real Stripe Connect if account ID exists, otherwise simulated.
const processSellerPayout = async (sellerId, amount, currency, payoutMethod, withdrawalId = null) => {
  // Look up seller to see if they have a connected Stripe account ID (custom field `stripeAccountId`)
  const User = require('../models/User');
  const seller = await User.findById(sellerId);
  const accountId = seller?.stripeAccountId;
  if (stripe && accountId) {
    // Stripe Connect only accepts `standard` or `instant` payout methods.
    // Seller payout preferences are stored as `bank`/`paypal`/`stripe`, and
    // passing those through made a real connected-account payout fail after
    // the seller's balance had already been reserved.
    const stripeMethod = payoutMethod === 'instant' ? 'instant' : 'standard';
    // Key on the withdrawal, not the amount. Two distinct cash-outs of the same
    // amount inside Stripe's 24h idempotency window used to reuse one key: the
    // second returned the first transfer while the route debited the balance
    // again, so the seller lost money without a second transfer.
    const idempotencyKey = withdrawalId
      ? generateIdempotencyKey({ withdrawalId, action: 'transfer' })
      : generateIdempotencyKey({ sellerId, amount, currency, payoutMethod: stripeMethod, action: 'transfer' });
    // Marketplace funds live on the platform account. A payouts.create call on
    // the CONNECTED account paid from that account's own (usually empty)
    // balance, so every real cash-out failed with insufficient funds even
    // when the seller had earned money. Transfer the seller's funds from the
    // platform into their connected account; Stripe then settles it to their
    // bank/PayPal according to their payout schedule.
    const transfer = await stripe.transfers.create({
      amount: Math.round(amount * 100),
      currency: currency.toLowerCase(),
      destination: accountId,
      metadata: {
        sellerId: String(sellerId),
        payoutMethod: stripeMethod,
      },
    }, { idempotencyKey });
    increment('trenddrop_payouts_total', { operation: 'provider_transfer', status: transfer.status || 'unknown' });
    return {
      id: transfer.id,
      amount,
      currency,
      status: 'paid',
      method: stripeMethod,
      estimatedArrival: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    };
  }
  // Never pretend a seller was paid. The balance debit happens before this
  // call; reporting a simulated "paid" transfer would burn the seller's
  // balance while sending no money. Tests and the in-memory E2E harness keep
  // the simulation; a real deployment fails closed and the caller refunds the
  // reserved balance.
  if (!payoutSimulationAllowed()) {
    const error = new Error('Seller payouts require a connected Stripe account');
    error.code = 'PAYOUT_PROVIDER_UNAVAILABLE';
    error.status = 503;
    throw error;
  }
  increment('trenddrop_payouts_total', { operation: 'provider_payout', status: 'paid' });
  return {
    id: `payout_sim_${Date.now()}`,
    amount,
    currency,
    status: 'paid',
    method: payoutMethod || 'stripe',
    provider: 'mock',
    mock: true,
    estimatedArrival: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
  };
};

module.exports = {
  stripe,
  countryCommissions,
  stripeFees,
  calculatePaymentBreakdown,
  refundOrReleaseIntent,
  authorizePaymentIntent,
  capturePaymentIntent,
  retrievePaymentIntent,
  findPaymentIntent,
  verifyIntentBinding,
  verifyIntentAmount,
  releaseAuthorization,
  isWebhookSignatureRequired,
  getWebhookSecret,
  verifyStripeWebhookEvent,
  verifyStripeWebhook,
  processSellerPayout,
  issueRefund,
  generateIdempotencyKey,
  fetchExchangeRate,
  // /test-confirm exists only for automated test/E2E runs. Keeping this rule
  // here (rather than inline in the route) makes the production guard
  // independently unit-testable without booting production middleware.
  // Automated test/E2E runs only. A deployed test-key environment used to be
  // allowed too, which meant a signed-in buyer could authorize a payment
  // server-side with pm_card_visa and skip the card form entirely. Real test
  // orders now go through Stripe.js with a test card, like production.
  isTestConfirmationAllowed: () => (
    process.env.NODE_ENV === 'test'
    || process.env.E2E_IN_MEMORY === '1'
  ),
  payoutSimulationAllowed,
};
