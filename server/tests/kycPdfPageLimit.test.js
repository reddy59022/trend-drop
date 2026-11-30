/**
 * PDF identity documents above the review limit are rejected at upload.
 *
 * Cloudinary reports the page count; the route must refuse the whole
 * submission instead of silently reviewing only the first ten pages. The
 * storage service is mocked so the test never touches Cloudinary.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

jest.mock('../services/verificationDocuments', () => {
  const actual = jest.requireActual('../services/verificationDocuments');
  return {
    ...actual,
    uploadVerificationDocument: jest.fn(async (file) => ({
      url: '',
      publicId: 'test/kyc/overlong-pdf',
      resourceType: 'image',
      format: file.mimetype === 'application/pdf' ? 'pdf' : 'png',
      mimeType: file.mimetype,
      size: file.size,
      pages: file.mimetype === 'application/pdf' ? 12 : 1,
    })),
    deleteVerificationDocument: jest.fn(async () => true),
  };
});

const app = require('../server');
const User = require('../models/User');
const SellerVerification = require('../models/SellerVerification');
const { deleteVerificationDocument } = require('../services/verificationDocuments');
const { sellerReadyFields } = require('./support/sellerReady');

const RUN = `pdf_limit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');

const tokenFor = (id) => jwt.sign(
  { id },
  process.env.JWT_SECRET || 'fallback_secret_change_me',
  { expiresIn: '1h' },
);

let userId;

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);

  const user = await User.create({
    name: 'PDF Limit Seller',
    email: `pdf-limit-${RUN}@example.test`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    ...sellerReadyFields(),
  });
  userId = user._id;
});

afterAll(async () => {
  await SellerVerification.deleteMany({ seller: userId });
  await User.deleteMany({ _id: userId });
});

it('rejects a 12-page PDF with a clear error and stores nothing', async () => {
  const res = await request(app)
    .post('/api/verification')
    .set('Authorization', `Bearer ${tokenFor(userId)}`)
    .field('legalName', 'PDF Limit Seller')
    .field('dateOfBirth', '1990-04-12')
    .field('documentType', 'passport')
    .field('country', 'US')
    .field('street1', '120 Market Street')
    .field('city', 'Austin')
    .field('state', 'TX')
    .field('postalCode', '78701')
    .field('addressCountry', 'US')
    .attach('government_id', PDF, { filename: 'passport.pdf', contentType: 'application/pdf' })
    .attach('selfie', PNG, { filename: 'selfie.png', contentType: 'image/png' });

  expect(res.status).toBe(400);
  expect(res.body.code).toBe('PDF_TOO_MANY_PAGES');
  expect(res.body.message).toMatch(/at most 10 pages/i);
  expect(res.body.message).toMatch(/12/);

  expect(await SellerVerification.countDocuments({ seller: userId })).toBe(0);
  expect(deleteVerificationDocument).toHaveBeenCalledWith(
    expect.objectContaining({ publicId: 'test/kyc/overlong-pdf', pages: 12 }),
  );
});
