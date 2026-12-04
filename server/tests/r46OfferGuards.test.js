/**
 * R46 — accepted-offer state machine holes.
 *
 * An accepted offer is a binding price for one buyer on one item. These cases
 * pin the window and the uniqueness of that claim.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeUser = async (name) => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    shippingAddress: { fullName: name, street1: '1 Test St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => Listing.create({
  title: `R46 listing ${Date.now()}`,
  description: 'r46',
  price: 100, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'US', status: 'active',
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

test('R46.1 accepting a newer offer leaves exactly one binding price on the listing', async () => {
  const seller = await makeUser('R46 seller');
  const buyer = await makeUser('R46 buyer');
  const listing = await makeListing(seller.user);

  const first = await request(app).post('/api/offers')
    .set('Authorization', `Bearer ${buyer.token}`)
    .send({ listingId: String(listing._id), amount: 50 });
  expect(first.status).toBe(201);

  const accepted = await request(app).patch(`/api/offers/${first.body._id || first.body.offer?._id}/accept`)
    .set('Authorization', `Bearer ${seller.token}`)
    .send({});
  expect(accepted.status).toBe(200);

  // A renegotiated deal is allowed, but it must not leave TWO live accepted
  // prices on one item — that is what the accept paths now supersede.
  const second = await request(app).post('/api/offers')
    .set('Authorization', `Bearer ${buyer.token}`)
    .send({ listingId: String(listing._id), amount: 40 });
  expect(second.status).toBe(201);

  const secondAccept = await request(app).patch(`/api/offers/${second.body._id}/accept`)
    .set('Authorization', `Bearer ${seller.token}`)
    .send({});
  expect(secondAccept.status).toBe(200);

  const acceptedOffers = await Offer.find({ listing: listing._id, status: 'accepted' }).lean();
  expect(acceptedOffers).toHaveLength(1);
  expect(acceptedOffers[0].acceptedPrice).toBe(40);
  const superseded = await Offer.findById(first.body._id).lean();
  expect(superseded.status).toBe('expired');
});

test('R46.2 a malformed listing id answers 400, never a 500', async () => {
  const buyer = await makeUser('R46 malformed');
  const res = await request(app).get('/api/offers/listing/not-an-object-id/buyer')
    .set('Authorization', `Bearer ${buyer.token}`);
  expect(res.status).toBe(400);
});

test('R46.3 an offer cannot be completed after its purchase window closed', async () => {
  const seller = await makeUser('R46 late seller');
  const buyer = await makeUser('R46 late buyer');
  const listing = await makeListing(seller.user);
  const offer = await Offer.create({
    listing: listing._id,
    buyer: buyer.user._id,
    seller: seller.user._id,
    amount: 60,
    currency: 'USD',
    status: 'accepted',
    acceptedPrice: 60,
    acceptedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    acceptedBy: 'seller',
    acceptedUntil: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
  });

  const res = await request(app).patch(`/api/offers/${offer._id}/complete`)
    .set('Authorization', `Bearer ${buyer.token}`)
    .send({});

  expect([400, 409]).toContain(res.status);
  const after = await Offer.findById(offer._id);
  expect(after.status).toBe('accepted');
});
