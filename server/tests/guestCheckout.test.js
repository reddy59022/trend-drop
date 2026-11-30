/**
 * Guest Checkout Tests
 * Tests the ability for non-registered users to purchase items
 */
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const authorizedPaymentIntent = require('./helpers/authorizedPayment');
const User = require('../models/User');
const { sellerReadyFields } = require('./support/sellerReady');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';

let sellerToken, sellerId;
let guestListing;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }

  // Create seller
  const seller = await User.create({
    ...sellerReadyFields(),
    name: 'Guest Seller',
    email: `guest_seller_${Date.now()}@test.com`,
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: {
      fullName: 'Guest Seller',
      street1: '123 St',
      city: 'City',
      state: 'CA',
      postalCode: '90210',
      country: 'US',
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
  });
  sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '30d' });
  sellerId = seller._id;

  // Create listing for guest purchase
  const listingRes = await request(app)
    .post('/api/listings')
    .set('Authorization', `Bearer ${sellerToken}`)
    .field('title', 'Guest Checkout Item')
    .field('description', 'Can be purchased by guest')
    .field('price', '100')
    .field('category', 'Men')
    .field('condition', 'New with tags')
    .field('brand', 'Test')
    .field('size', 'M')
    .field('color', 'Black')
    .field('weight', 0.5)
    .field('quantity', 5);
  
  expect(listingRes.status).toBe(201);
  guestListing = listingRes.body.listing;
});

afterAll(async () => {
  await User.deleteMany({ email: /guest_seller_/ });
  await Listing.deleteMany({ seller: sellerId });
  await Transaction.deleteMany({});
  await mongoose.connection.close();
});

describe('Guest Checkout', () => {
  test('GC.1 Guest can purchase without authentication', async () => {
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: 'guestbuyer@example.com',
        buyerName: 'Guest Buyer',
        buyerPhone: '+1234567890',
        shippingAddress: {
          fullName: 'Guest Buyer',
          street1: '456 Guest St',
          city: 'New York',
          state: 'NY',
          postalCode: '10001',
          country: 'US',
          phone: '+1234567890',
        },
        buyerCountry: 'US',
      });

    expect(res.status).toBe(201);
    expect(res.body._id).toBeDefined();
    expect(res.body.buyer).toBeDefined();
    expect(res.body.buyer.email).toBe('guestbuyer@example.com');
    expect(res.body.buyer.authProvider).toBe('guest');
    expect(res.body.status).toBe('paid');
  });

  test('GC.2 Guest checkout creates transaction record', async () => {
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: 'guest2@example.com',
        buyerName: 'Guest Two',
        buyerPhone: '+1987654320',
        shippingAddress: {
          fullName: 'Guest Two',
          street1: '789 Ave',
          city: 'LA',
          state: 'CA',
          postalCode: '90001',
          country: 'US',
          phone: '+1987654320',
        },
        buyerCountry: 'US',
      });

    expect(res.status).toBe(201);
    const txn = await Transaction.findById(res.body._id);
    expect(txn).toBeDefined();
    expect(txn.buyer).toBeDefined();
    expect(txn.listing.toString()).toBe(guestListing._id.toString());
    expect(txn.status).toBe('paid');
  });

  test('GC.3 Guest checkout requires valid email', async () => {
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: 'invalid-email',
        buyerName: 'Guest',
        shippingAddress: {
          fullName: 'Guest',
          street1: '123 St',
          city: 'City',
          state: 'ST',
          postalCode: '12345',
          country: 'US',
        },
        buyerCountry: 'US',
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('email');
  });

  test('GC.4 Guest checkout requires shipping address', async () => {
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: 'guest@example.com',
        buyerName: 'Guest',
        buyerCountry: 'US',
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('shipping');
  });

  test('GC.5 Guest purchase updates inventory', async () => {
    const listingBefore = await Listing.findById(guestListing._id);
    const qtyBefore = listingBefore.quantity;

    await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: `guest_inv_${Date.now()}@example.com`,
        buyerName: 'Inventory Guest',
        shippingAddress: {
          fullName: 'Inventory Guest',
          street1: '123 St',
          city: 'City',
          state: 'ST',
          postalCode: '12345',
          country: 'US',
        },
        buyerCountry: 'US',
      });

    const listingAfter = await Listing.findById(guestListing._id);
    expect(listingAfter.quantity).toBe(qtyBefore - 1);
  });

  test('GC.6 Guest checkout calculates payment breakdown correctly', async () => {
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: `guest_breakdown_${Date.now()}@example.com`,
        buyerName: 'Breakdown Guest',
        shippingAddress: {
          fullName: 'Breakdown Guest',
          street1: '123 St',
          city: 'City',
          state: 'ST',
          postalCode: '12345',
          country: 'US',
        },
        buyerCountry: 'US',
      });

    expect(res.status).toBe(201);
    expect(res.body.paymentBreakdown).toBeDefined();
    expect(res.body.paymentBreakdown.subtotal).toBeGreaterThan(0);
    expect(res.body.paymentBreakdown.platformFee).toBeGreaterThan(0);
    expect(res.body.paymentBreakdown.sellerEarnings).toBeGreaterThan(0);
    expect(res.body.paymentBreakdown.totalPaid).toBeGreaterThan(0);
  });

  test('GC.7 Multiple guests can purchase same listing (until stock runs out)', async () => {
    const email1 = `guest_multi_1_${Date.now()}@example.com`;
    const email2 = `guest_multi_2_${Date.now()}@example.com`;
    
    const res1 = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: email1,
        buyerName: 'Multi Guest 1',
        shippingAddress: {
          fullName: 'Multi 1',
          street1: '123 St',
          city: 'City',
          state: 'ST',
          postalCode: '12345',
          country: 'US',
        },
        buyerCountry: 'US',
      });

    expect(res1.status).toBe(201);
    expect(res1.body._id).toBeDefined();

    // Second guest may succeed (if stock remains) or fail (if stock exhausted)
    const res2 = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: guestListing._id,
        buyerEmail: email2,
        buyerName: 'Multi Guest 2',
        shippingAddress: {
          fullName: 'Multi 2',
          street1: '123 St',
          city: 'City',
          state: 'ST',
          postalCode: '12345',
          country: 'US',
        },
        buyerCountry: 'US',
      });

    // Either 201 (stock was available) or 400 (out of stock) is acceptable
    expect([201, 400]).toContain(res2.status);
    if (res2.status === 201) {
      expect(res2.body._id).toBeDefined();
      expect(res2.body._id).not.toBe(res1.body._id);
    }
  });

  test('GC.7b concurrent last-unit claims cannot create an orphan successful purchase', async () => {
    const singleListing = await Listing.create({
      title: 'Single Unit Guest Item',
      description: 'Only one unit exists',
      price: 100,
      category: 'Men',
      condition: 'New with tags',
      seller: sellerId,
      available: true,
      sold: false,
      quantity: 1,
      quantitySold: 0,
      shipsFrom: 'US',
      weight: 0.5,
    });
    const address = {
      fullName: 'Concurrent Guest',
      street1: '123 St',
      city: 'City',
      state: 'ST',
      postalCode: '12345',
      country: 'US',
    };
    const [first, second] = await Promise.all([
      request(app).post('/api/transactions/guest').send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: singleListing._id,
        buyerEmail: `guest_race_1_${Date.now()}@example.com`,
        buyerName: 'Race Guest 1',
        shippingAddress: address,
        buyerCountry: 'US',
      }),
      request(app).post('/api/transactions/guest').send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: singleListing._id,
        buyerEmail: `guest_race_2_${Date.now()}@example.com`,
        buyerName: 'Race Guest 2',
        shippingAddress: address,
        buyerCountry: 'US',
      }),
    ]);

    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const storedListing = await Listing.findById(singleListing._id);
    expect(storedListing.quantity).toBe(0);
    expect(storedListing.sold).toBe(true);
    expect(storedListing.available).toBe(false);
    expect(await Transaction.countDocuments({ listing: singleListing._id })).toBe(1);
  });

  test('GC.8 Guest buyer record is created and can be retrieved', async () => {
    // Create a fresh listing to avoid stock depletion from earlier tests
    const freshListingRes = await request(app)
      .post('/api/listings')
      .set('Authorization', `Bearer ${sellerToken}`)
      .field('title', 'Fresh Guest Listing')
      .field('description', 'Fresh for GC.8')
      .field('price', '100')
      .field('category', 'Men')
      .field('condition', 'New with tags')
      .field('brand', 'Test')
      .field('size', 'M')
      .field('color', 'Black')
      .field('weight', 0.5)
      .field('quantity', 5);
    expect(freshListingRes.status).toBe(201);
    const freshListing = freshListingRes.body.listing;

    const guestEmail = `guest_retrieve_${Date.now()}@example.com`;
    
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        paymentIntentId: authorizedPaymentIntent(),
        listingId: freshListing._id,
        buyerEmail: guestEmail,
        buyerName: 'Retrieve Guest',
        shippingAddress: {
          fullName: 'Retrieve',
          street1: '123 St',
          city: 'City',
          state: 'ST',
          postalCode: '12345',
          country: 'US',
        },
        buyerCountry: 'US',
      });

    expect(res.status).toBe(201);
    expect(res.body.buyer).toBeDefined();
    expect(res.body.buyer.email).toBe(guestEmail);
    expect(res.body.buyer.authProvider).toBe('guest');
  });
});

/**
 * The guest flow used to be unrunnable outside tests: /api/transactions/guest
 * requires a confirmed paymentIntentId, but the only endpoint that minted one
 * needed an account. These cases drive the flow a real guest drives —
 * authorize (no token) → confirm with the card → purchase — and pin the
 * binding that stops one guest spending another guest's authorization.
 */
describe('Guest checkout end to end (no account anywhere in the flow)', () => {
  const CANARY = 'GC-FLOW';

  const makeListing = async (title) => {
    const res = await request(app)
      .post('/api/listings')
      .set('Authorization', `Bearer ${sellerToken}`)
      .field('title', title)
      .field('description', `${CANARY} guest flow listing`)
      .field('price', '100')
      .field('category', 'Men')
      .field('condition', 'New with tags')
      .field('brand', 'Test')
      .field('size', 'M')
      .field('color', 'Black')
      .field('weight', 0.5)
      .field('quantity', 3);
    expect(res.status).toBe(201);
    return res.body.listing;
  };

  const address = (fullName) => ({
    fullName,
    street1: '12 Guest Lane',
    city: 'New York',
    state: 'NY',
    postalCode: '10001',
    country: 'US',
  });

  // The card step (Stripe.js in a browser) is represented by marking the mock
  // intent confirmed, exactly as Stripe does after SCA succeeds.
  const confirmIntent = (paymentIntentId) => {
    global.__mockPaymentIntents[paymentIntentId].status = 'requires_capture';
  };

  const purchase = (paymentIntentId, listingId, buyerEmail, name) => request(app)
    .post('/api/transactions/guest')
    .send({
      paymentIntentId,
      listingId,
      buyerEmail,
      buyerName: name,
      shippingAddress: address(name),
      buyerCountry: 'US',
    });

  test('GC.9 a guest can authorize a payment with no token, priced server side', async () => {
    const listing = await makeListing(`${CANARY} auth`);
    const email = `guest_flow_${Date.now()}@example.com`;

    const res = await request(app)
      .post('/api/payments/guest-intent')
      .send({ listingId: listing._id, buyerEmail: email, shippingAddress: address('Flow Guest') });

    expect(res.status).toBe(200);
    expect(res.body.paymentIntentId).toBeTruthy();
    expect(res.body.amount).toBeGreaterThan(0);
    expect(res.body.currency).toBe('USD');
    // Server pricing: the authorized hold equals the breakdown the guest route
    // will charge, never a client-supplied number.
    expect(res.body.amount).toBeCloseTo(res.body.breakdown.buyer.totalPaid, 2);
    const stored = global.__mockPaymentIntents[res.body.paymentIntentId];
    expect(stored.metadata.guestEmail).toBe(email.toLowerCase());
    expect(stored.metadata.itemIds).toBe(String(listing._id));
    expect(stored.status).toBe('requires_payment_method');
  });

  test('GC.10 guest authorization validates the request', async () => {
    const listing = await makeListing(`${CANARY} validation`);
    const post = (body) => request(app).post('/api/payments/guest-intent').send(body);

    expect((await post({ listingId: listing._id, buyerEmail: 'not-an-email' })).status).toBe(400);
    expect((await post({ listingId: new mongoose.Types.ObjectId(), buyerEmail: 'g@example.com' })).status).toBe(404);
    // A seller cannot start a guest purchase of their own item (matched by the
    // email the guest would type, since a guest has no account id yet).
    const sellerEmail = (await User.findById(sellerId).select('email').lean()).email;
    const own = await post({ listingId: listing._id, buyerEmail: sellerEmail });
    expect(own.status).toBe(400);
    expect(String(own.body.message)).toMatch(/own listing/i);
  });

  test('GC.11 authorize, confirm, purchase: the full guest flow creates the order', async () => {
    const listing = await makeListing(`${CANARY} full`);
    const email = `guest_full_${Date.now()}@example.com`;

    const intent = await request(app)
      .post('/api/payments/guest-intent')
      .send({ listingId: listing._id, buyerEmail: email, shippingAddress: address('Full Flow') });
    expect(intent.status).toBe(200);
    confirmIntent(intent.body.paymentIntentId);

    const res = await purchase(intent.body.paymentIntentId, listing._id, email, 'Full Flow');
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('paid');

    const txn = await Transaction.findById(res.body._id);
    expect(txn.paymentBreakdown.paymentIntentId).toBe(intent.body.paymentIntentId);
    expect(txn.paymentBreakdown.totalPaid).toBeCloseTo(intent.body.amount, 2);

    // Single use: the same authorization cannot fund a second order.
    const replay = await purchase(intent.body.paymentIntentId, listing._id, email, 'Full Flow');
    expect(replay.status).toBe(400);
  });

  test('GC.12 one guest cannot redeem another guests authorization', async () => {
    const listing = await makeListing(`${CANARY} binding`);
    const stamp = Date.now();
    const alice = `guest_alice_${stamp}@example.com`;
    const bob = `guest_bob_${stamp}@example.com`;

    const intent = await request(app)
      .post('/api/payments/guest-intent')
      .send({ listingId: listing._id, buyerEmail: alice, shippingAddress: address('Alice') });
    expect(intent.status).toBe(200);
    confirmIntent(intent.body.paymentIntentId);

    const stolen = await purchase(intent.body.paymentIntentId, listing._id, bob, 'Bob');
    expect(stolen.status).toBe(400);
    expect(String(stolen.body.message)).toMatch(/different buyer/i);

    // The rightful guest can still complete their own purchase.
    const own = await purchase(intent.body.paymentIntentId, listing._id, alice, 'Alice');
    expect(own.status).toBe(201);
  });

  test('GC.14 the test-card confirm only accepts the account that owns the guest email', async () => {
    const listing = await makeListing(`${CANARY} owner`);
    const stamp = Date.now();
    const guestEmail = `guest_owner_${stamp}@example.com`;
    const intent = await request(app)
      .post('/api/payments/guest-intent')
      .send({ listingId: listing._id, buyerEmail: guestEmail, shippingAddress: address('Owner') });
    expect(intent.status).toBe(200);

    const stranger = await User.create({
    ...sellerReadyFields(),
      name: 'Stranger', email: `stranger_${stamp}@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email', ageConfirmed: true,
    });
    const strangerToken = jwt.sign({ id: stranger._id }, JWT_SECRET, { expiresIn: '1h' });
    const denied = await request(app)
      .post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${strangerToken}`)
      .send({ paymentIntentId: intent.body.paymentIntentId });
    expect(denied.status).toBe(403);

    const owner = await User.create({
    ...sellerReadyFields(),
      name: 'Owner', email: guestEmail, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email', ageConfirmed: true,
    });
    const ownerToken = jwt.sign({ id: owner._id }, JWT_SECRET, { expiresIn: '1h' });
    const confirmed = await request(app)
      .post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ paymentIntentId: intent.body.paymentIntentId });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.status).toBe('requires_capture');

    await User.deleteMany({ _id: { $in: [stranger._id, owner._id] } });
  });

  test('GC.15 guest authorization rejects malformed ids, unavailable stock and closed borders', async () => {
    const post = (body) => request(app).post('/api/payments/guest-intent').send(body);
    const email = `guest_rejects_${Date.now()}@example.com`;

    expect((await post({ listingId: 'not-an-id', buyerEmail: email })).status).toBe(400);
    expect((await post({ buyerEmail: email })).status).toBe(400);

    const draft = await makeListing(`${CANARY} draft`);
    await Listing.updateOne({ _id: draft._id }, { status: 'draft' });
    expect((await post({ listingId: draft._id, buyerEmail: email })).status).toBe(400);

    const sold = await makeListing(`${CANARY} sold`);
    await Listing.updateOne({ _id: sold._id }, { sold: true });
    expect((await post({ listingId: sold._id, buyerEmail: email })).status).toBe(400);

    const empty = await makeListing(`${CANARY} empty`);
    await Listing.updateOne({ _id: empty._id }, { quantity: 0 });
    expect((await post({ listingId: empty._id, buyerEmail: email })).status).toBe(400);

    // Domestic-only mode: a US listing cannot be authorized to GB.
    const crossBorder = await makeListing(`${CANARY} border`);
    const previousFlag = process.env.INTERNATIONAL_SHOPPING_ENABLED;
    process.env.INTERNATIONAL_SHOPPING_ENABLED = '';
    try {
      const blocked = await post({
        listingId: crossBorder._id,
        buyerEmail: email,
        shippingAddress: { ...address('Border Guest'), country: 'GB' },
      });
      expect(blocked.status).toBe(400);
      expect(blocked.body.supported).toBe(false);
    } finally {
      process.env.INTERNATIONAL_SHOPPING_ENABLED = previousFlag;
    }

    // Nothing to charge: free item, free shipping, so the total is zero. A
    // zero-dollar authorization is not a payment and must not be minted.
    const free = await makeListing(`${CANARY} free`);
    await Listing.updateOne({ _id: free._id }, { price: 0, 'shipping.freeShipping': true });
    expect((await post({ listingId: free._id, buyerEmail: email, shippingAddress: address('Free') })).status).toBe(400);
  });

  test('GC.16 guest authorization fills defaults and fails closed on a storage error', async () => {
    const post = (body) => request(app).post('/api/payments/guest-intent').send(body);
    const email = `guest_defaults_${Date.now()}@example.com`;

    expect((await post({ listingId: new mongoose.Types.ObjectId(), buyerEmail: undefined })).status).toBe(400);

    // Listing with no weight, currency, images or freeShipping: the endpoint
    // must still price it (0.5kg default, USD) rather than 500.
    const bare = await makeListing(`${CANARY} bare`);
    await Listing.updateOne({ _id: bare._id }, {
      $unset: { weight: '', currency: '', images: '' },
      $set: { shipsFrom: 'US' },
    });
    const noShip = await post({ listingId: bare._id, buyerEmail: email, buyerCountry: 'US' });
    expect(noShip.status).toBe(200);
    expect(noShip.body.amount).toBeGreaterThan(0);

    const based = await makeListing(`${CANARY} based`);
    await Listing.updateOne({ _id: based._id }, { 'shipping.freeShipping': true });
    expect((await post({ listingId: based._id, buyerEmail: email, shippingAddress: address('Based') })).status).toBe(200);

    // A seller with no country falls back to the listing origin.
    const noCountrySeller = await User.findById(sellerId);
    const savedCountry = noCountrySeller.country;
    await User.updateOne({ _id: sellerId }, { $unset: { country: '' } });
    try {
      const fallback = await post({ listingId: based._id, buyerEmail: email, shippingAddress: address('Fallback') });
      expect(fallback.status).toBe(200);
    } finally {
      await User.updateOne({ _id: sellerId }, { country: savedCountry });
    }

    // A database failure must surface as 500, not as a silent free hold.
    const spy = jest.spyOn(Listing, 'findById').mockRejectedValueOnce(new Error('db down'));
    try {
      const failed = await post({ listingId: based._id, buyerEmail: email });
      expect(failed.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });

  test('GC.13 a cheap authorization cannot fund an expensive listing', async () => {
    const cheap = await makeListing(`${CANARY} cheap`);
    const pricey = await makeListing(`${CANARY} pricey`);
    // Raise the second listing after the guest authorized the first.
    await Listing.updateOne({ _id: pricey._id }, { price: 500 });
    const email = `guest_amount_${Date.now()}@example.com`;

    const intent = await request(app)
      .post('/api/payments/guest-intent')
      .send({ listingId: cheap._id, buyerEmail: email, shippingAddress: address('Amount Guest') });
    expect(intent.status).toBe(200);
    confirmIntent(intent.body.paymentIntentId);

    const res = await purchase(intent.body.paymentIntentId, pricey._id, email, 'Amount Guest');
    expect(res.status).toBe(400);
  });
});