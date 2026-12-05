/**
 * Settle a won auction: buy the label, capture the bidder's card hold and open
 * the paid order.
 *
 * The winner authorized the full total before bidding (item + shipping +
 * buyer protection), so settlement captures that exact hold. The seller is
 * credited the winning bid minus the 8% platform fee; shipping belongs to the
 * platform, which bought the label.
 *
 * Shared by the winner's manual retry endpoint and by automatic settlement at
 * close, so both paths move the same money and cannot drift.
 */
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const User = require('../models/User');
const Listing = require('../models/Listing');
const {
  capturePaymentIntent,
  findPaymentIntent,
  verifyIntentBinding,
  verifyIntentAmount,
  releaseAuthorization,
} = require('../config/payments');
const Payout = require('../models/Payout');
const { toUsdCents, toUsdAmount } = require('../config/currencies');
const { formatMoney } = require('../utils/money');
const { createShippingLabel, refundShippingLabel, shippingLabelPayload } = require('./easypostService');

const round2 = (value) => Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;

/**
 * Open the paid order for a won auction (idempotent per transaction).
 *
 * Shared by the capture path and by the "already paid" repair below so the two
 * can never describe the same sale differently.
 */
const openOrder = async ({ auction, paid, listing, currency, labelPayload, paymentIntentId }) => {
  const existing = await Order.findOne({ 'items.transaction': paid._id });
  if (existing) return existing;
  return Order.create({
    auction: auction._id,
    buyer: paid.buyer,
    sellers: [paid.seller],
    currency,
    items: [{
      listing: listing._id,
      transaction: paid._id,
      seller: paid.seller,
      title: listing.title || '',
      price: paid.itemPrice,
      quantity: 1,
      currency,
      image: (listing.images && listing.images[0]) || '',
      condition: listing.condition || '',
      size: listing.size || '',
      brand: listing.brand || '',
    }],
    shipments: [{
      seller: paid.seller,
      items: [paid._id],
      shippingCost: paid.paymentBreakdown?.shippingCost || 0,
      currency,
      labelStatus: 'created',
      status: 'pending',
      carrier: labelPayload?.carrier || '',
      trackingNumber: labelPayload?.trackingNumber || '',
      trackingUrl: labelPayload?.trackingUrl || '',
      labelUrl: labelPayload?.labelUrl || '',
    }],
    totals: {
      subtotal: paid.paymentBreakdown?.subtotal || paid.itemPrice || 0,
      shipping: paid.paymentBreakdown?.shippingCost || 0,
      protectionFees: paid.paymentBreakdown?.buyerProtectionFee || 0,
      discounts: 0,
      total: paid.paymentBreakdown?.totalPaid || 0,
    },
    payment: {
      paymentIntentId,
      status: 'captured',
      // `payment` describes the CARD CHARGE, not the order: the bidder's hold was
      // authorized in the platform charge currency (USD) and this intent is the
      // one every later refund/reconciliation dereferences. Parities the normal
      // checkout order (routes/payments.js).
      currency: 'USD',
      totalHeld: round2(toUsdAmount(paid.paymentBreakdown?.totalPaid || 0, currency)),
    },
    shippingAddress: paid.shippingAddress,
  });
};

const alreadyPaid = async ({ auction, transaction }) => {
  let order = await Order.findOne({ 'items.transaction': transaction._id });
  // A capture that succeeded but whose Order write failed left a charged buyer
  // with no order at all: every retry returned "already paid" with nothing to
  // ship, no tracking to show and no row for support to inspect. Repair it from
  // the stored transaction instead of accepting the gap forever.
  if (!order && transaction.status === 'paid') {
    const listing = await Listing.findById(transaction.listing);
    if (listing) {
      const currency = (transaction.currency || auction?.currency || 'USD').toUpperCase();
      order = await openOrder({
        auction: auction || { _id: transaction.auction },
        paid: transaction,
        listing,
        currency,
        labelPayload: transaction.shipping?.label || transaction.shipping || {},
        paymentIntentId: transaction.paymentBreakdown?.paymentIntentId || '',
      });
      console.warn(`[AUCTION] Rebuilt the missing order for paid transaction ${transaction._id}`);
    }
  }
  return { alreadyPaid: true, transaction, order };
};

const collectAuctionPayment = async ({
  auction,
  transaction,
  paymentIntentId,
  shippingAddress,
  buyerId,
}) => {
  if (!transaction) throw Object.assign(new Error('Winner order is still being prepared.'), { status: 409 });
  if (transaction.paymentBreakdown?.paymentIntentId || transaction.status !== 'pending') {
    return alreadyPaid({ auction, transaction });
  }
  if (!paymentIntentId) {
    throw Object.assign(new Error('Payment authorization was not found'), { status: 400 });
  }

  const currency = (transaction.currency || auction.currency || 'USD').toUpperCase();
  const totalPaid = Number(transaction.paymentBreakdown?.totalPaid ?? transaction.itemPrice ?? 0);
  if (!(totalPaid > 0)) {
    throw Object.assign(new Error('Auction amount is invalid'), { status: 400 });
  }

  let intent;
  try {
    intent = await findPaymentIntent(paymentIntentId);
  } catch (intentError) {
    intent = null;
  }
  if (!intent) {
    throw Object.assign(new Error('Payment authorization was not found'), { status: 400 });
  }
  const binding = verifyIntentBinding(intent, {
    buyerId: buyerId || transaction.buyer,
    listingIds: [transaction.listing || auction.listing],
  });
  if (!binding.ok) throw Object.assign(new Error(binding.reason), { status: 400 });
  if (intent.metadata?.auctionId && String(intent.metadata.auctionId) !== String(auction._id)) {
    throw Object.assign(new Error('This payment was authorized for a different auction.'), { status: 400 });
  }
  const amountCheck = verifyIntentAmount(intent, toUsdCents(totalPaid, currency));
  if (!amountCheck.ok) throw Object.assign(new Error(amountCheck.reason), { status: 400 });
  if (!['requires_capture', 'succeeded'].includes(intent.status)) {
    throw Object.assign(new Error('Payment has not been completed'), { status: 400 });
  }

  const seller = await User.findById(transaction.seller);
  const listing = await Listing.findById(transaction.listing);
  if (!seller || !listing) {
    throw Object.assign(new Error('Auction seller or listing is unavailable; payment was not captured.'), { status: 409 });
  }

  const address = shippingAddress || transaction.shippingAddress || {};
  const buyer = await User.findById(transaction.buyer).select('name country shippingAddress');
  const sellerCountry = seller.country || listing.shipsFrom || 'US';
  const sellerAddress = seller.shippingAddress ? {
    fullName: seller.shippingAddress.fullName || seller.name,
    street1: seller.shippingAddress.street1 || seller.shippingAddress.street,
    city: seller.shippingAddress.city,
    state: seller.shippingAddress.state,
    postalCode: seller.shippingAddress.postalCode || seller.shippingAddress.zip,
    country: seller.shippingAddress.country || sellerCountry,
  } : { fullName: seller.name, country: sellerCountry };

  let label;
  try {
    label = await createShippingLabel({
      fromAddress: sellerAddress,
      toAddress: {
        fullName: address.fullName || buyer?.name || '',
        street1: address.street1 || address.street || '',
        street2: address.street2 || '',
        city: address.city || '',
        state: address.state || '',
        postalCode: address.postalCode || address.zip || '',
        country: address.country || buyer?.country || 'US',
        phone: address.phone || '',
      },
      weightKg: listing.weight || 0.5,
      reference: `auction:${auction._id}`,
      // Insurance is a USD contract. Declaring the market-currency number insured
      // a €108 parcel for "108 dollars" (€99): every non-USD win was
      // under-insured and a lost-parcel claim would not cover the item.
      declaredValue: round2(toUsdAmount(totalPaid, currency)),
    });
  } catch (labelError) {
    console.error('Auction shipping label failed:', labelError.code || '', labelError.message);
    try {
      if (intent.status === 'requires_capture') await releaseAuthorization(paymentIntentId);
    } catch (releaseError) {
      console.error('Auction payment release after label failure failed:', releaseError.message);
    }
    throw Object.assign(
      new Error('Shipping label could not be created. Your payment was not captured.'),
      {
        status: 502,
        code: labelError.code || 'SHIPPING_LABEL_FAILED',
        retryable: labelError.retryable !== false,
      },
    );
  }
  const labelPayload = shippingLabelPayload(label);

  if (intent.status === 'requires_capture') {
    try {
      await capturePaymentIntent(paymentIntentId);
    } catch (captureError) {
      // The label for this parcel has already been bought. Leaving it behind
      // made every retry buy ANOTHER label for the same win, so a declined card
      // cost the platform a label per attempt and left a live label nothing
      // referenced. Recover it before surfacing the retryable failure.
      try {
        if (labelPayload.shipmentId) await refundShippingLabel(labelPayload.shipmentId);
      } catch (refundError) {
        console.error('Auction label refund after failed capture failed:', refundError.message);
      }
      throw Object.assign(
        new Error('The card could not be charged. Your payment was not captured; the shipping label was refunded.'),
        {
          status: 502,
          code: captureError.code || 'AUCTION_CAPTURE_FAILED',
          retryable: captureError.retryable !== false,
        },
      );
    }
  }

  const paid = await Transaction.findOneAndUpdate(
    { _id: transaction._id, status: 'pending' },
    {
      $set: {
        status: 'paid',
        'paymentBreakdown.paymentIntentId': paymentIntentId,
        shippingAddress: {
          fullName: address.fullName || buyer?.name || '',
          street1: address.street1 || address.street || '',
          street2: address.street2 || '',
          city: address.city || '',
          state: address.state || '',
          postalCode: address.postalCode || address.zip || '',
          country: address.country || buyer?.country || 'US',
          phone: address.phone || '',
        },
        'payout.status': 'pending',
        'shipping.carrier': labelPayload.carrier,
        'shipping.trackingNumber': labelPayload.trackingNumber,
        'shipping.trackingUrl': labelPayload.trackingUrl,
        'shipping.labelUrl': labelPayload.labelUrl,
        'shipping.label': labelPayload,
        'shipping.weight': listing.weight || 0.5,
      },
    },
    { new: true },
  );
  if (!paid) {
    const current = await Transaction.findById(transaction._id);
    return alreadyPaid(current);
  }

  // The win is collected, so every OTHER hold this bidder left on the auction
  // (an older bid, or a hold created by a paying retry) is dead weight. The
  // release-retry job deliberately skips the winner's holds, so without this
  // the winner's money stayed frozen until their bank dropped the hold.
  try {
    const leftovers = await AuctionBidAuthorization.find({
      auction: auction._id,
      status: 'authorized',
      paymentIntentId: { $ne: paymentIntentId },
    });
    for (const leftover of leftovers) {
      try {
        await releaseAuthorization(leftover.paymentIntentId);
      } catch (releaseError) {
        // Still held at the provider: keep it retryable rather than recording
        // a released hold that is still live.
        console.error('Auction leftover hold release failed:', releaseError.message);
        continue;
      }
      await AuctionBidAuthorization.updateOne(
        { _id: leftover._id, status: 'authorized' },
        { $set: { status: 'released', releasedAt: new Date() } },
      );
    }
  } catch (holdError) {
    console.error('Auction leftover hold lookup failed:', holdError.message);
  }

  const sellerEarnings = Number(paid.paymentBreakdown?.sellerEarnings || 0);
  if (sellerEarnings > 0) {
    await User.updateOne(
      { _id: paid.seller },
      { $inc: { 'balance.pending': sellerEarnings } },
    );
    // A won auction used to leave no payout ledger row: the sale existed only
    // as a transaction and a pending balance credit, invisible to the payout,
    // refund and reporting paths that key off Payout (and to the settlement
    // audit). Mirror the checkout sale's row, idempotent per transaction.
    try {
      await Payout.findOneAndUpdate(
        { transaction: paid._id },
        {
          $setOnInsert: {
            seller: paid.seller,
            transaction: paid._id,
            listing: paid.listing,
            currency,
            salePrice: paid.itemPrice,
            commissionRate: (paid.paymentBreakdown?.platformFeePercent ?? 8) / 100,
            commissionAmount: paid.paymentBreakdown?.platformFee || 0,
            payoutAmount: sellerEarnings,
            status: 'pending',
            paymentIntentId,
          },
        },
        { upsert: true },
      );
    } catch (payoutError) {
      // The seller is already credited; a missing ledger row must be visible but
      // must not fail the paid order.
      console.error('Auction payout ledger write failed:', payoutError.message);
    }
  }

  let order = await Order.findOne({ 'items.transaction': paid._id });
  if (!order) {
    order = await openOrder({ auction, paid, listing, currency, labelPayload, paymentIntentId });
  } else if (order.payment) {
    order.payment.status = 'captured';
    order.payment.paymentIntentId = paymentIntentId;
    // A re-used order must describe the same USD card charge as a new one, or
    // the retry path silently reinterprets the hold in the order currency.
    order.payment.currency = 'USD';
    order.payment.totalHeld = round2(toUsdAmount(paid.paymentBreakdown?.totalPaid || 0, currency));
    await order.save();
  }

  try {
    await User.updateOne(
      { _id: paid.seller },
      {
        $push: {
          notifications: {
            $each: [{
              type: 'sale',
              listing: paid.listing,
              transaction: paid._id,
              message: `Your auction winner paid ${formatMoney(totalPaid, currency)}. You'll earn ${formatMoney(sellerEarnings, currency)} after fees.`,
            }],
            $position: 0,
          },
        },
      },
    );
  } catch (notifyError) {
    console.error('Auction payment notification failed:', notifyError.message);
  }

  return { transaction: paid, order };
};

module.exports = { collectAuctionPayment };
