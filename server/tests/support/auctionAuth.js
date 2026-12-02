/**
 * Test helper for the binding-bid contract: quote the bid, "confirm" the card
 * in the mock registry, then place the bid with the authorization and consent.
 * Production bidders do the confirmation in Stripe Elements.
 */
const request = require('supertest');
const app = require('../../server');

const ADDRESS = {
  fullName: 'Ada Lovelace',
  street1: '1 Market Street',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
  country: 'US',
  phone: '+14155550123',
};

async function authorizeAuctionBid(token, auctionId, amount, address = ADDRESS) {
  const res = await request(app)
    .post(`/api/auctions/${auctionId}/bid-intent`)
    .set('Authorization', `Bearer ${token}`)
    .send({ amount, shippingAddress: address });
  if (res.statusCode === 200) {
    const stored = global.__mockPaymentIntents?.[res.body.paymentIntentId];
    if (stored) stored.status = 'requires_capture';
  }
  return res;
}

async function bidWithAuthorization(token, auctionId, amount, address = ADDRESS) {
  const auth = await authorizeAuctionBid(token, auctionId, amount, address);
  if (auth.statusCode !== 200) return auth;
  return request(app)
    .post(`/api/auctions/${auctionId}/bids`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      amount,
      paymentIntentId: auth.body.paymentIntentId,
      consent: true,
      shippingAddress: auth.body.shippingAddress,
    });
}

module.exports = { ADDRESS, authorizeAuctionBid, bidWithAuthorization };
