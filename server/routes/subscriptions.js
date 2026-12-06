const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Subscription = require('../models/Subscription');
const SubscriptionPayment = require('../models/SubscriptionPayment');
const { PLATFORM_FEE_PERCENT } = require('../services/subscriptionEntitlements');
const {
  authorizePaymentIntent,
  capturePaymentIntent,
  findPaymentIntent,
  verifyIntentAmount,
} = require('../config/payments');

// GET /api/subscriptions/plans - Get available subscription plans
const MONTHLY_PRICES = { basic: 9.99, pro: 29.99, enterprise: 99.99 };
const annualPriceFor = (tier) => Math.round(MONTHLY_PRICES[tier] * 12 * 0.8 * 100) / 100;
const priceFor = (tier, billingCycle) => billingCycle === 'annual' ? annualPriceFor(tier) : MONTHLY_PRICES[tier];
const PAID_TIERS = ['basic', 'pro', 'enterprise'];
const BILLING_CYCLES = ['monthly', 'annual'];

router.get('/plans', async (req, res) => {
  try {
    res.json([
      { id: 'free', name: 'Free', price: 0, annualPrice: 0, platformFeePercent: PLATFORM_FEE_PERCENT.free, features: { reducedFees: false } },
      { id: 'basic', name: 'Basic', price: MONTHLY_PRICES.basic, annualPrice: annualPriceFor('basic'), platformFeePercent: PLATFORM_FEE_PERCENT.basic, features: { reducedFees: true } },
      { id: 'pro', name: 'Pro', price: MONTHLY_PRICES.pro, annualPrice: annualPriceFor('pro'), platformFeePercent: PLATFORM_FEE_PERCENT.pro, features: { reducedFees: true } },
      { id: 'enterprise', name: 'Enterprise', price: MONTHLY_PRICES.enterprise, annualPrice: annualPriceFor('enterprise'), platformFeePercent: PLATFORM_FEE_PERCENT.enterprise, features: { reducedFees: true } },
    ]);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch plans' });
  }
});

function getFeatures(tier) {
  return {
    reducedFees: tier !== 'free',
    // Only advertise benefits the checkout/payout code actually enforces.
    prioritySupport: false,
    enhancedPromotions: false,
    analyticsAccess: false,
    customDomain: false,
  };
}

function freeSubscription(seller) {
  return {
    seller,
    tier: 'free',
    status: 'active',
    billingCycle: 'monthly',
    price: 0,
    paymentIntentId: null,
    cancelAtPeriodEnd: false,
    features: getFeatures('free'),
  };
}

/**
 * The one active subscription for a seller.
 *
 * A paid period ends at endDate even if no cancellation arrived. Expired paid
 * records are closed and a free plan is returned, so stale rows can never keep
 * granting paid features forever.
 */
async function currentSubscription(sellerId) {
  let subscription = await Subscription.findOne({ seller: sellerId, status: 'active' })
    .sort({ updatedAt: -1 });

  if (subscription && subscription.tier !== 'free' && subscription.endDate
      && new Date(subscription.endDate).getTime() <= Date.now()) {
    // ATOMIC CLOSE: saving the document here threw VersionError (500) on any
    // concurrent write, so the account page failed to load entirely. The
    // transition is one guarded update and never blocks the read.
    await Subscription.updateOne(
      { _id: subscription._id, status: 'active' },
      { $set: { status: 'expired' } },
    );
    subscription = null;
  }

  if (!subscription) {
    // GET /api/subscriptions materialises the free plan on read, so the app's
    // two concurrent reads (header + dashboard) both inserted a row before the
    // unique index existed. Upsert on the active row and retry the read when
    // another writer won the insert.
    try {
      subscription = await Subscription.findOneAndUpdate(
        { seller: sellerId, status: 'active' },
        { $setOnInsert: freeSubscription(sellerId) },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      );
    } catch (error) {
      if (error?.code !== 11000) throw error;
      subscription = await Subscription.findOne({ seller: sellerId, status: 'active' })
        .sort({ updatedAt: -1 });
    }
    if (!subscription) throw new Error('Could not materialise the free subscription');
  }

  return subscription;
}

// GET /api/subscriptions - Get user's subscription
router.get('/', auth, async (req, res) => {
  try {
    res.json(await currentSubscription(req.user._id));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch subscription' });
  }
});

// POST /api/subscriptions/subscribe - Legacy self-activation is closed.
// A paid tier may only be activated by a settled payment in /confirm.
router.post('/subscribe', auth, async (req, res) => {
  return res.status(402).json({
    message: 'Payment is required. Start checkout with /api/subscriptions/checkout.',
  });
});

// POST /api/subscriptions/checkout - Authorize one prepaid billing period.
router.post('/checkout', auth, async (req, res) => {
  try {
    const { tier, billingCycle = 'monthly' } = req.body || {};

    if (!PAID_TIERS.includes(tier)) {
      return res.status(400).json({ message: 'Invalid tier' });
    }
    if (!BILLING_CYCLES.includes(billingCycle)) {
      return res.status(400).json({ message: 'billingCycle must be monthly or annual' });
    }

    const active = await currentSubscription(req.user._id);
    // A plan already scheduled to end is NOT "already active": refusing here
    // made cancellation irreversible until the paid period ran out.
    if (active.tier === tier && active.paymentIntentId && active.endDate
        && !active.cancelAtPeriodEnd
        && new Date(active.endDate).getTime() > Date.now()) {
      return res.status(400).json({ message: 'This plan is already active' });
    }

    const amount = priceFor(tier, billingCycle);
    const intent = await authorizePaymentIntent(amount, 'USD', {
      type: 'subscription',
      sellerId: String(req.user._id),
      tier,
      billingCycle,
      amount: String(amount),
    });

    return res.json({
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      amount,
      currency: 'USD',
      tier,
      billingCycle,
    });
  } catch (error) {
    if (error.code === 'PAYMENTS_NOT_CONFIGURED') {
      return res.status(503).json({ message: 'Payment processing is not configured' });
    }
    res.status(500).json({ message: 'Failed to start subscription checkout' });
  }
});

// POST /api/subscriptions/confirm - Capture the payment and activate the plan.
router.post('/confirm', auth, async (req, res) => {
  let paymentRecord = null;
  try {
    const { paymentIntentId } = req.body || {};
    if (typeof paymentIntentId !== 'string' || !paymentIntentId.trim()) {
      return res.status(400).json({ message: 'paymentIntentId is required' });
    }

    const intent = await findPaymentIntent(paymentIntentId);
    if (!intent) {
      return res.status(404).json({ message: 'Payment not found' });
    }
    const metadata = intent.metadata || {};
    if (metadata.type !== 'subscription'
        || String(metadata.sellerId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Payment does not belong to this subscription' });
    }

    const { tier, billingCycle } = metadata;
    if (!PAID_TIERS.includes(tier) || !BILLING_CYCLES.includes(billingCycle)) {
      return res.status(400).json({ message: 'Payment plan is invalid' });
    }

    const expectedCents = Math.round(priceFor(tier, billingCycle) * 100);
    const amountCheck = verifyIntentAmount(intent, expectedCents);
    if (!amountCheck.ok || Math.round(Number(intent.amount)) !== expectedCents) {
      return res.status(400).json({ message: 'Payment amount does not match the selected plan' });
    }

    // Fast, deterministic replay guard. The unique index below it is the
    // concurrency backstop; this check also prevents a second capture attempt
    // on a charge that has already activated a period.
    if (await SubscriptionPayment.exists({ paymentIntentId })) {
      return res.status(409).json({ message: 'This payment was already used for a subscription' });
    }

    if (!['requires_capture', 'succeeded'].includes(intent.status)) {
      return res.status(400).json({ message: 'Payment has not been confirmed' });
    }

    if (intent.status === 'requires_capture') {
      const captured = await capturePaymentIntent(paymentIntentId);
      if (captured?.status !== 'succeeded') {
        return res.status(400).json({ message: 'Payment could not be captured' });
      }
    }

    // Unique paymentIntentId is the replay guard: the same charge can never
    // activate two subscription periods.
    paymentRecord = await SubscriptionPayment.create({
      user: req.user._id,
      paymentIntentId,
      tier,
      billingCycle,
      amount: expectedCents / 100,
      currency: 'USD',
    });

    // Prepaid time is paid for and is never discarded. A seller switching plan
    // (or renewing) mid-period keeps the days already bought: the new period
    // starts when the current one ends, not at `now`.
    let subscription = await Subscription.findOne({ seller: req.user._id, status: 'active' })
      .sort({ updatedAt: -1 });
    const existingPaidEnd = subscription && subscription.tier !== 'free'
      && subscription.paymentIntentId && subscription.endDate
      ? new Date(subscription.endDate).getTime()
      : 0;
    // A period bought while an earlier one is still running starts when that
    // one ends, not today: reporting today made the seller's two paid periods
    // overlap, and the time already paid for looked lost.
    const startDate = new Date(Math.max(Date.now(), existingPaidEnd));
    const endDate = new Date(startDate);
    if (billingCycle === 'annual') endDate.setFullYear(endDate.getFullYear() + 1);
    else endDate.setMonth(endDate.getMonth() + 1);
    const fields = {
      tier,
      billingCycle,
      price: expectedCents / 100,
      features: getFeatures(tier),
      status: 'active',
      paymentIntentId,
      startDate,
      endDate,
      renewalDate: endDate,
      cancelAtPeriodEnd: false,
    };

    if (subscription) {
      Object.assign(subscription, fields);
      await subscription.save();
    } else {
      subscription = await Subscription.create({ seller: req.user._id, ...fields });
    }

    // The card is captured and the plan is already active at this point. A
    // failed write of the back-reference used to throw, delete the payment
    // record and answer 500 — charging the seller for a plan the response said
    // had failed, with no record of which payment paid for it. The link is
    // therefore best effort; the unique paymentIntentId remains the replay
    // guard either way.
    paymentRecord.subscription = subscription._id;
    try {
      await paymentRecord.save();
    } catch (linkError) {
      console.error('Subscription payment link failed:', linkError.message);
      await SubscriptionPayment.updateOne(
        { _id: paymentRecord._id },
        { $set: { subscription: subscription._id } },
      ).catch((updateError) => {
        console.error('Subscription payment relink failed:', updateError.message);
      });
    }

    return res.json({ subscription, payment: {
      paymentIntentId,
      amount: paymentRecord.amount,
      currency: paymentRecord.currency,
      tier,
      billingCycle,
    } });
  } catch (error) {
    if (paymentRecord) {
      await SubscriptionPayment.deleteOne({ _id: paymentRecord._id }).catch(() => {});
    }
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'This payment was already used for a subscription' });
    }
    if (error.code === 'PAYMENTS_NOT_CONFIGURED') {
      return res.status(503).json({ message: 'Payment processing is not configured' });
    }
    res.status(500).json({ message: 'Failed to activate subscription' });
  }
});

// POST /api/subscriptions/cancel - Keep the paid period, stop the next one.
router.post('/cancel', auth, async (req, res) => {
  try {
    const subscription = await Subscription.findOne({ seller: req.user._id, status: 'active' })
      .sort({ updatedAt: -1 });

    if (!subscription || subscription.tier === 'free') {
      return res.status(404).json({ message: 'No active paid subscription found' });
    }

    if (!subscription.endDate || new Date(subscription.endDate).getTime() <= Date.now()) {
      await Subscription.updateOne(
        { _id: subscription._id, status: 'active' },
        { $set: { status: 'expired' } },
      );
      return res.status(400).json({ message: 'Subscription period has already ended' });
    }

    // ATOMIC CANCEL: read-modify-save answered 500 (and silently kept the plan
    // renewing) when the same row was written concurrently — including the
    // read path that closes an expired period.
    const canceled = await Subscription.findOneAndUpdate(
      { _id: subscription._id, status: 'active' },
      { $set: { cancelAtPeriodEnd: true } },
      { new: true },
    );
    if (!canceled) {
      return res.status(409).json({
        message: 'Subscription changed while cancelling. Please retry.',
      });
    }

    res.json({
      message: 'Subscription will end at the close of the current billing period',
      subscription: canceled,
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to cancel subscription' });
  }
});

module.exports = router;
module.exports.currentSubscription = currentSubscription;
module.exports.getFeatures = getFeatures;
