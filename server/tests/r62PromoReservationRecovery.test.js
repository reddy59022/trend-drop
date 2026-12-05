/**
 * R62 — a promo reservation is recoverable, and a failed bind cannot wedge it.
 *
 * Creation owns a code through a reservation document. Two ways that could
 * still lose a code forever:
 *
 *   1. the creator dies between reserving and inserting (deploy restart, OOM
 *      kill). The reservation carries a token nobody will ever clear, so the
 *      code would be refused to every seller — including its own — for the life
 *      of the database. A reservation older than the abandonment window must be
 *      takeable, exactly like an abandoned transaction claim.
 *   2. the promo is created but binding it to the reservation fails. Leaving the
 *      unbound reservation behind makes the code look like an abandoned create
 *      (its token is set), so a later takeover could race the promo that already
 *      owns it.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const Promo = require('../models/Promo');
const PromoCodeClaim = require('../models/PromoCodeClaim');
const { reservePromoCode, RESERVATION_STALE_MS } = require('../utils/promoCodeRegistry');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const stamp = () => `${Date.now()}${Math.floor(Math.random() * 100000)}`;

const mkUser = (name, email) => User.create({
  name, email, password: 'password123', emailVerified: true, country: 'US',
  currency: 'USD', authProvider: 'email',
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

const createPromo = (seller, body) => request(app).post('/api/promos')
  .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
  .send(body);

const body = (code) => ({ code, discountType: 'percentage', discountValue: 10 });

// What a crashed create leaves behind: a claimed code whose token belongs to a
// worker that will never come back.
const crashedReservation = (code, sellerId, ageMs) => PromoCodeClaim.create({
  _id: code,
  seller: sellerId,
  token: new mongoose.Types.ObjectId(),
  promo: null,
  reservedAt: new Date(Date.now() - ageMs),
});

let sellerA;
let sellerB;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const tag = stamp();
  sellerA = await mkUser('R62 Seller A', `r62_a_${tag}@test.com`);
  sellerB = await mkUser('R62 Seller B', `r62_b_${tag}@test.com`);
});

afterAll(async () => {
  const ids = [sellerA?._id, sellerB?._id].filter(Boolean);
  await Promo.deleteMany({ seller: { $in: ids } });
  await PromoCodeClaim.deleteMany({ seller: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
});

describe('R62 — an abandoned reservation is recoverable', () => {
  test('R62.1 a stale reservation can be taken over; a live one cannot', async () => {
    await crashedReservation('R62STALEUNIT', sellerA._id, RESERVATION_STALE_MS + 60 * 1000);
    const takeover = await reservePromoCode('R62STALEUNIT', sellerB._id);
    expect(takeover.ok).toBe(true);

    const claim = await PromoCodeClaim.findById('R62STALEUNIT').lean();
    expect(String(claim.seller)).toBe(String(sellerB._id));
    expect(String(claim.token)).toBe(String(takeover.token));

    // A reservation inside the window still belongs to its creator.
    await crashedReservation('R62FRESHUNIT', sellerA._id, 0);
    const refused = await reservePromoCode('R62FRESHUNIT', sellerB._id);
    expect(refused).toEqual({ ok: false, code: 'R62FRESHUNIT', reason: 'taken' });
    const untouched = await PromoCodeClaim.findById('R62FRESHUNIT').lean();
    expect(String(untouched.seller)).toBe(String(sellerA._id));
  });

  test('R62.2 a crashed create does not hold the code forever', async () => {
    // The create died: claim exists, no promo, token set.
    await crashedReservation('R62CRASHED', sellerA._id, RESERVATION_STALE_MS + 60 * 1000);

    const recovered = await createPromo(sellerB, body('R62CRASHED'));
    expect(recovered.status).toBe(201);
    expect(String(recovered.body.seller)).toBe(String(sellerB._id));

    const rows = await Promo.find({ code: 'R62CRASHED' }).lean();
    expect(rows).toHaveLength(1);
    const claim = await PromoCodeClaim.findById('R62CRASHED').lean();
    expect(String(claim.seller)).toBe(String(sellerB._id));
    expect(String(claim.promo)).toBe(String(rows[0]._id));
    expect(claim.token).toBeNull();
  });
});

describe('R62 — a failed bind frees the reservation and keeps the code owned', () => {
  test('R62.3 the promo is created, the claim is freed, and the code stays taken', async () => {
    const bindFails = jest.spyOn(PromoCodeClaim, 'updateOne')
      .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0, acknowledged: true });

    let created;
    try {
      created = await createPromo(sellerA, body('R62BIND'));
    } finally {
      bindFails.mockRestore();
    }

    // The promo really exists, so the caller is not told the create failed.
    expect(created.status).toBe(201);
    expect(await Promo.countDocuments({ code: 'R62BIND' })).toBe(1);
    // ...but no unbound reservation is left looking like an abandoned create.
    expect(await PromoCodeClaim.findById('R62BIND')).toBeNull();

    const competitor = await createPromo(sellerB, body('R62BIND'));
    expect(competitor.status).toBe(400);
    expect(competitor.body.message).toMatch(/already exists/i);

    const retry = await createPromo(sellerA, body('R62BIND'));
    expect(retry.status).toBe(400);
    expect(await Promo.countDocuments({ code: 'R62BIND' })).toBe(1);
  });

  test('R62.4 a takeover after a failed bind never produces a duplicate code', async () => {
    const bindFails = jest.spyOn(PromoCodeClaim, 'updateOne')
      .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0, acknowledged: true });
    try {
      expect((await createPromo(sellerA, body('R62BINDRACE'))).status).toBe(201);
    } finally {
      bindFails.mockRestore();
    }

    // Age a phantom reservation as far back as it can go and let another seller
    // try: the promo row still owns the code, so it must be refused.
    await crashedReservation('R62BINDRACE', sellerA._id, RESERVATION_STALE_MS * 10);
    const competitor = await createPromo(sellerB, body('R62BINDRACE'));
    expect(competitor.status).toBe(400);
    expect(await Promo.countDocuments({ code: 'R62BINDRACE' })).toBe(1);
    // The refused attempt releases its own reservation, leaving no stale claim.
    expect(await PromoCodeClaim.findById('R62BINDRACE')).toBeNull();
  });
});
