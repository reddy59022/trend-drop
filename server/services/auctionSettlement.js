/**
 * Finalize an ended auction: pick the winner, claim the listing, create the
 * winner's order and charge the card hold that made the winning bid binding.
 *
 * Used by the seller/admin close endpoint and by the settlement cron, so an
 * auction that ends without anyone pressing "close" is still charged and
 * ordered automatically. The short lease keeps concurrent closes exactly-once.
 */
const crypto = require('crypto');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const { releaseAuthorization, calculatePaymentBreakdown } = require('../config/payments');
const { formatMoney } = require('../utils/money');
const { collectAuctionPayment } = require('./auctionPayment');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/**
 * A hold may only settle the win it was authorized for: same bid amount, same
 * currency, and at least the bid in total. Anything else is a hold for another
 * moment of the auction.
 */
const authorizationCoversBid = (authorization, bid, currency) => {
  const authorizedBid = Number(authorization?.bidAmount);
  if (!Number.isFinite(authorizedBid)) return false;
  if (Math.abs(authorizedBid - Number(bid)) > 1e-6) return false;
  if (String(authorization?.currency || '').toUpperCase() !== String(currency || '').toUpperCase()) return false;
  return Number(authorization?.totalAmount || 0) + 1e-6 >= Number(bid);
};

const releaseLosingAuthorizations = async (auctionId, winnerAuthorizationId, winnerId) => {
  const losers = await AuctionBidAuthorization.find({
    auction: auctionId,
    status: 'authorized',
    ...(winnerAuthorizationId ? { _id: { $ne: winnerAuthorizationId } } : {}),
    // The winner's own holds are never "losing" holds. Excluding only the one
    // row the lookup found meant a stale intent id on the winning bid released
    // the winner's real, binding authorization as if it belonged to a loser:
    // the win then had no hold to charge and could never be collected.
    ...(winnerId ? { bidder: { $ne: winnerId } } : {}),
  });
  for (const authorization of losers) {
    try {
      await releaseAuthorization(authorization.paymentIntentId);
    } catch (error) {
      // The hold was NOT released by the provider, so recording it as released
      // hid a stuck authorization: nothing retried it, the bidder's money
      // stayed held until the bank dropped it, and support saw "released".
      // Leave it authorized so a retry can still free it.
      console.error('Auction losing authorization release failed:', error.message);
      continue;
    }
    try {
      // Update, not save(): one unreadable document must not abort the release
      // of every other bidder's hold in the same auction.
      await AuctionBidAuthorization.updateOne(
        { _id: authorization._id, status: 'authorized' },
        { $set: { status: 'released', releasedAt: new Date() } },
      );
    } catch (error) {
      console.error('Auction losing authorization record failed:', error.message);
    }
  }
};

const finalizeAuction = async (auctionId) => {
  const now = new Date();
  let closeToken = crypto.randomUUID();

  let auction = await Auction.findById(auctionId).populate('listing').populate('seller');
  if (!auction) throw httpError(404, 'Auction not found');
  if (auction.status === 'cancelled') {
    throw httpError(400, 'Auction was cancelled and cannot be closed');
  }
  if (auction.status === 'closed' && auction.closeFinalized !== false) {
    throw httpError(400, 'Auction already closed');
  }
  if (now <= new Date(auction.endTime)) {
    throw httpError(400, 'Auction has not ended yet');
  }

  const claimed = await Auction.findOneAndUpdate(
    {
      _id: auction._id,
      status: { $in: ['active', 'scheduled', 'closed'] },
      endTime: { $lt: now },
      $and: [
        { $or: [{ status: { $ne: 'closed' } }, { status: 'closed', closeFinalized: false }] },
        { $or: [
          { 'closeLease.token': null },
          { 'closeLease.token': { $exists: false } },
          { 'closeLease.expiresAt': { $lt: now } },
        ] },
      ],
    },
    { $set: { 'closeLease.token': closeToken, 'closeLease.expiresAt': new Date(Date.now() + 2 * 60 * 1000) } },
    { new: true },
  ).populate('listing').populate('seller');
  if (!claimed) throw httpError(409, 'Auction close is already being processed');
  auction = claimed;

  const releaseLease = async () => {
    try {
      await Auction.updateOne(
        { _id: auction._id, 'closeLease.token': closeToken },
        { $unset: { closeLease: '' } },
      );
    } catch (error) {
      console.error('Release auction close lease error:', error.message);
    }
  };

  try {
    const isRecovery = auction.status === 'closed' && auction.closeFinalized === false;
    let winner = null;
    let winningBid = 0;
    let winningCurrency = auction.currency || 'USD';
    let noWinnerReason = 'reserve price not met or no bids';
    let winningBidDoc = null;

    if (isRecovery && auction.winner) {
      winner = auction.winner;
      winningBid = auction.winningBid;
      winningCurrency = auction.winningCurrency || auction.currency || 'USD';
      winningBidDoc = [...auction.bids].reverse().find(
        (bid) => String(bid.bidder) === String(winner._id || winner),
      ) || null;
    } else {
      if (auction.bids.length > 0 && auction.currentBid >= auction.reservePrice) {
        const highestBid = auction.bids.reduce((max, bid) => (bid.amount > max.amount ? bid : max), auction.bids[0]);
        const claimedListing = await Listing.findOneAndUpdate(
          {
            _id: auction.listing._id || auction.listing,
            sold: { $ne: true },
            available: { $ne: false },
            quantity: { $gt: 0 },
          },
          { $set: { sold: true, available: false } },
          { new: true },
        );

        if (claimedListing) {
          winner = highestBid.bidder;
          winningBid = highestBid.amount;
          winningCurrency = highestBid.currency || auction.currency || 'USD';
          winningBidDoc = highestBid;
        } else {
          noWinnerReason = 'the item is no longer available';
        }
      }

      auction.winner = winner;
      auction.winningBid = winningBid;
      auction.winningCurrency = winningCurrency;
      auction.status = 'closed';
      auction.closeFinalized = !winner;
      if (auction.streamInfo) {
        auction.streamInfo.isLive = false;
        auction.streamInfo.endedAt = new Date();
      }
      await auction.save();
    }

    const winnerId = winner ? (winner._id || winner) : null;

    if (!winner) {
      // Nobody won, so no card should stay on hold.
      await releaseLosingAuthorizations(auction._id, null, null);
      // The seller is the party who has to act on this outcome (re-list the
      // item). Without a notification the auction simply vanished from their
      // console with the listing still unsold and nothing explaining why.
      try {
        await User.updateOne(
          { _id: auction.seller?._id || auction.seller },
          {
            $push: {
              notifications: {
                $each: [{
                  type: 'sale',
                  listing: auction.listing?._id || auction.listing,
                  message: `Your auction for "${auction.listing?.title || 'your item'}" ended without a winner (${noWinnerReason}). You can re-list the item.`,
                }],
                $position: 0,
              },
            },
          },
        );
      } catch (notifyError) {
        console.error('Auction no-winner notification failed:', notifyError.message);
      }
      await releaseLease();
      return { auction, transaction: null, noWinnerReason };
    }

    const listing = await Listing.findById(auction.listing._id || auction.listing).populate('seller');
    if (!listing) throw httpError(500, 'Auction listing could not be loaded');

    let winningAuthorization = await AuctionBidAuthorization.findOne({
      auction: auction._id,
      bidder: winnerId,
      status: 'authorized',
      ...(winningBidDoc?.paymentIntentId ? { paymentIntentId: winningBidDoc.paymentIntentId } : {}),
    }).sort({ createdAt: -1 });
    if (!winningAuthorization) {
      // The intent id stored on the bid can be stale (an older, replaced hold),
      // while the bidder's real binding hold is still live. Without this
      // fallback the winner's own hold was released as a loser hold and the win
      // stayed unpayable.
      winningAuthorization = await AuctionBidAuthorization.findOne({
        auction: auction._id,
        bidder: winnerId,
        status: 'authorized',
      }).sort({ createdAt: -1 });
    }
    if (winningAuthorization && !authorizationCoversBid(winningAuthorization, winningBid, winningCurrency)) {
      // A hold authorized for a different amount must never settle this win: it
      // captures the smaller total while the seller is credited the larger bid,
      // and the platform pays the difference. Leave the hold alone (it is the
      // winner's money) and let the winner pay the real total through
      // /payment-intent + /pay.
      console.error(
        `[AUCTION] Winning authorization ${winningAuthorization._id} does not cover the winning bid`
        + ` (authorized ${winningAuthorization.bidAmount} ${winningAuthorization.currency},`
        + ` won ${winningBid} ${winningCurrency}); not captured.`,
      );
      winningAuthorization = null;
    }

    let transaction = await Transaction.findOne({ auction: auction._id });
    const createdTransaction = !transaction;
    if (!transaction) {
      const platformFeePercent = 8;
      const platformFee = Math.round(winningBid * platformFeePercent / 100 * 100) / 100;
      const sellerEarnings = Math.round((winningBid - platformFee) * 100) / 100;

      // Legacy wins (bid before card authorization existed) still must include
      // shipping. Quote the same breakdown the bid flow uses from the winner's
      // saved address; only then is the total not just the bid number.
      let shippingCost = winningAuthorization?.shippingCost;
      let buyerProtectionFee = winningAuthorization?.buyerProtectionFee;
      let totalPaid = winningAuthorization?.totalAmount;
      if (!winningAuthorization) {
        const winnerUser = await User.findById(winner._id || winner)
          .select('country shippingAddress')
          .lean();
        const buyerCountry = winnerUser?.shippingAddress?.country || winnerUser?.country || 'US';
        const fallback = calculatePaymentBreakdown(
          winningBid,
          listing.shipsFrom || listing.seller?.country || 'US',
          buyerCountry,
          listing.weight || 0.5,
          1,
          { platformFeePercent, freeShipping: Boolean(listing.shipping?.freeShipping) },
        );
        shippingCost = fallback.buyer.shippingCost;
        buyerProtectionFee = fallback.buyer.buyerProtectionFee;
        totalPaid = fallback.buyer.totalPaid;
      }
      shippingCost = shippingCost || 0;
      buyerProtectionFee = buyerProtectionFee || 0;
      totalPaid = totalPaid || Math.round((winningBid + shippingCost + buyerProtectionFee) * 100) / 100;

      transaction = await Transaction.create({
        buyer: winner,
        seller: listing.seller._id || listing.seller,
        listing: listing._id,
        auction: auction._id,
        quantity: 1,
        itemPrice: winningBid,
        currency: winningCurrency,
        amount: winningBid,
        platformFee,
        sellerEarnings,
        paymentBreakdown: {
          subtotal: winningBid,
          shippingCost,
          buyerProtectionFee,
          tax: 0,
          totalPaid,
          platformFee,
          platformFeePercent,
          shippingPayout: 0,
          sellerEarnings,
        },
        status: 'pending',
        paymentIntentId: '',
        shippingAddress: winningAuthorization?.shippingAddress || null,
      });
    }

    // The winning hold is captured below; every other hold can be released now.
    await releaseLosingAuthorizations(auction._id, winningAuthorization?._id, winnerId);

    let paymentResult = null;
    let paymentError = null;
    if (winningAuthorization) {
      try {
        paymentResult = await collectAuctionPayment({
          auction,
          transaction,
          paymentIntentId: winningAuthorization.paymentIntentId,
          shippingAddress: winningAuthorization.shippingAddress,
          buyerId: winner._id || winner,
        });
        winningAuthorization.status = 'captured';
        await winningAuthorization.save();
      } catch (error) {
        paymentError = error;
        console.error('Automatic auction charge failed:', error.code || '', error.message);
      }
    }

    if (createdTransaction) {
      // ATOMIC PREPENDS, BEST EFFORT. Reading the account, unshifting and
      // save()ing threw a VersionError whenever anything else wrote the user at
      // the same moment — and by this point the card had already been captured,
      // so the loser saw a 500 for a win that was paid for. Each write is one
      // guarded update and a failure is logged, never fatal.
      try {
        await User.updateOne(
          { _id: winner._id || winner },
          {
            $push: {
              notifications: {
                $each: [{
                  type: 'purchase',
                  listing: listing._id,
                  transaction: transaction._id,
                  message: paymentResult
                    ? `You won "${listing.title}" for ${formatMoney(winningBid, winningCurrency)}. Your card was charged ${formatMoney(transaction.paymentBreakdown.totalPaid, winningCurrency)} including shipping, and your order is confirmed.`
                    : `Congratulations! You won "${listing.title}" with a bid of ${formatMoney(winningBid, winningCurrency)}. ${paymentError ? 'The automatic charge failed — please complete payment.' : 'Please complete payment.'}`,
                }],
                $position: 0,
              },
            },
          },
        );
      } catch (notifyError) {
        console.error('Auction winner notification failed:', notifyError.message);
      }

      try {
        await User.updateOne(
          { _id: listing.seller._id || listing.seller },
          {
            $push: {
              notifications: {
                $each: [{
                  type: 'sale',
                  listing: listing._id,
                  transaction: transaction._id,
                  message: `Your auction for "${listing.title}" ended! Winner bid ${formatMoney(winningBid, winningCurrency)}. You'll earn ${formatMoney(transaction.paymentBreakdown.sellerEarnings, winningCurrency)} after fees.`,
                }],
                $position: 0,
              },
            },
          },
        );
      } catch (notifyError) {
        console.error('Auction seller notification failed:', notifyError.message);
      }
    }

    auction.closeFinalized = true;
    await auction.save();
    await releaseLease();

    const populatedAuction = await Auction.findById(auction._id)
      .populate('listing', 'title price currency images')
      .populate('seller', 'name')
      .populate('winner', 'name')
      .populate('bids.bidder', 'name');

    return {
      auction: populatedAuction,
      transaction: paymentResult?.transaction || transaction,
      paymentError: paymentError ? {
        message: paymentError.message,
        code: paymentError.code || 'AUCTION_CHARGE_FAILED',
      } : null,
    };
  } catch (error) {
    await releaseLease();
    throw error;
  }
};

module.exports = { finalizeAuction, releaseLosingAuthorizations };
