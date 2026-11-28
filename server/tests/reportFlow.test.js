/**
 * Contract test for POST /api/reports (the buyer-facing report flow).
 *
 * The report dialog was never mounted anywhere, so its payload was never
 * exercised against the route: it submitted lowercase slugs ('misleading')
 * while the route and the Report model only accept display categories
 * ('Misleading', ...). Every submission failed with "Invalid report reason".
 *
 * These tests pin the categories the dialog offers to the categories the API
 * accepts, and pin the description limit the dialog enforces to the model's.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Report = require('../models/Report');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
// Exactly what client/src/components/ReportModal.js offers.
const DIALOG_REASONS = ['Inappropriate', 'Counterfeit', 'Misleading', 'Prohibited', 'Spam', 'Other'];

let reporter;
let seller;
let listing;
let token;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  const profile = (name, email) => ({
    name, email, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    shippingAddress: { fullName: name, street1: '1 St', city: 'C', state: 'CA', postalCode: '90001', country: 'US' },
  });
  seller = await User.create(profile('Report Seller', `report_seller_${Date.now()}@t.com`));
  reporter = await User.create(profile('Report Buyer', `report_buyer_${Date.now()}@t.com`));
  listing = await Listing.create({
    seller: seller._id,
    title: 'Report flow listing',
    description: 'd',
    price: 25,
    category: 'Women',
    condition: 'Good',
    available: true,
    sold: false,
    quantity: 1,
    shipsFrom: 'US',
    weight: 0.5,
  });
  token = jwt.sign({ id: reporter._id }, JWT_SECRET, { expiresIn: '1h' });
});

afterAll(async () => {
  if (listing) {
    await Report.deleteMany({ listing: listing._id });
    await Listing.findByIdAndDelete(listing._id);
  }
  await User.deleteMany({ _id: { $in: [reporter?._id, seller?._id].filter(Boolean) } });
  await mongoose.connection.close();
});

const post = (body) =>
  request(app).post('/api/reports').set('Authorization', `Bearer ${token}`).send(body);

describe('POST /api/reports', () => {
  test.each(DIALOG_REASONS)('accepts the dialog category %s', async (reason) => {
    const res = await post({ listingId: String(listing._id), reason, description: 'QA' });
    expect(res.status).toBe(201);
    expect(res.body.report.reason).toBe(reason);
  });

  test('accepts the legacy "Wrong category" value already stored on older reports', async () => {
    const res = await post({ listingId: String(listing._id), reason: 'Wrong category' });
    expect(res.status).toBe(201);
  });

  test('rejects a lowercase slug the dialog used to send', async () => {
    const res = await post({ listingId: String(listing._id), reason: 'misleading' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid report reason');
  });

  test('rejects a description longer than the 500 character limit the dialog enforces', async () => {
    const res = await post({ listingId: String(listing._id), reason: 'Spam', description: 'x'.repeat(501) });
    expect(res.status).toBe(400);
  });

  test('requires a signed-in reporter', async () => {
    const res = await request(app).post('/api/reports').send({ listingId: String(listing._id), reason: 'Spam' });
    expect(res.status).toBe(401);
  });
});
