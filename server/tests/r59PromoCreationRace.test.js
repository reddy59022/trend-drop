/**
 * R59 — two sellers can never create the same promo code concurrently.
 *
 * Creation used to be `findOne({ code })` then `create()`. Two sellers posting
 * "SAVE10" at the same moment both found nothing and both inserted, because the
 * index is per (code, seller). The buyer then typed a code that mapped to two
 * sellers, and the checkout either discounted whichever row the database
 * returned first or (after seller-scoping) refused with 409.
 *
 * These tests fire the creates in parallel. Exactly one may succeed; the other
 * has to be told the name is taken, and only one row may exist afterwards.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const Promo = require('../models/Promo');
const PromoCodeClaim = require('../models/PromoCodeClaim');
const { normalizePromoCode } = require('../utils/promoScope');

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

let sellerA;
let sellerB;
let sellerC;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const tag = stamp();
  sellerA = await mkUser('R59 Seller A', `r59_a_${tag}@test.com`);
  sellerB = await mkUser('R59 Seller B', `r59_b_${tag}@test.com`);
  sellerC = await mkUser('R59 Seller C', `r59_c_${tag}@test.com`);
});

afterAll(async () => {
  const ids = [sellerA?._id, sellerB?._id, sellerC?._id].filter(Boolean);
  await Promo.deleteMany({ seller: { $in: ids } });
  await PromoCodeClaim.deleteMany({ seller: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
});

describe('R59 — promo code creation is atomic', () => {
  test('R59.1 parallel creates by two sellers leave exactly one code', async () => {
    // Widen the existence-check window so the two creators are guaranteed to be
    // inside it at the same time. That is the exact shape of the old
    // read-then-write race: both `findOne` calls answer "nothing", both insert.
    // The guard under test (the claim) has to hold regardless of that delay.
    const realFindOne = Promo.findOne.bind(Promo);
    const slowCheck = jest.spyOn(Promo, 'findOne').mockImplementation((...args) => {
      const query = realFindOne(...args);
      const delayed = {
        select(...fields) { query.select(...fields); return delayed; },
        lean() { query.lean(); return delayed; },
        then(resolve, reject) {
          return new Promise((done) => setTimeout(done, 100)).then(() => query).then(resolve, reject);
        },
      };
      return delayed;
    });

    const body = { code: 'R59RACE', discountType: 'percentage', discountValue: 10 };
    let results;
    try {
      results = await Promise.all([
        createPromo(sellerA, body),
        createPromo(sellerB, body),
      ]);
    } finally {
      slowCheck.mockRestore();
    }

    const created = results.filter((res) => res.status === 201);
    const rejected = results.filter((res) => res.status === 400);
    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].body.message).toMatch(/already exists/i);

    const rows = await Promo.find({ code: 'R59RACE' }).lean();
    expect(rows).toHaveLength(1);
    // And the code is owned platform-wide, so the loser cannot retry into it.
    const claim = await PromoCodeClaim.findById(normalizePromoCode('R59RACE')).lean();
    expect(claim).toBeTruthy();
    expect(String(claim.promo)).toBe(String(rows[0]._id));
  });

  test('R59.2 parallel duplicates from the SAME seller are also rejected', async () => {
    const body = { code: 'R59DOUBLE', discountType: 'fixed', discountValue: 5 };
    const results = await Promise.all([
      createPromo(sellerC, body),
      createPromo(sellerC, body),
      createPromo(sellerC, body),
    ]);
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    expect(results.filter((res) => res.status === 400)).toHaveLength(2);
    expect(await Promo.countDocuments({ code: 'R59DOUBLE' })).toBe(1);
  });

  test('R59.3 a code is not permanently locked by a failed create', async () => {
    // The insert itself fails (DB blip). The reservation must be handed back,
    // otherwise the seller owns a name that has no promo behind it.
    const realCreate = Promo.create.bind(Promo);
    const spy = jest.spyOn(Promo, 'create').mockImplementationOnce(() => Promise.reject(new Error('db unavailable')));

    const failed = await createPromo(sellerA, {
      code: 'R59BAD', discountType: 'percentage', discountValue: 10,
    });
    expect(failed.status).toBe(500);
    expect(await PromoCodeClaim.findById('R59BAD')).toBeNull();

    spy.mockRestore();
    const retried = await createPromo(sellerA, {
      code: 'R59BAD', discountType: 'percentage', discountValue: 10,
    });
    expect(retried.status).toBe(201);
    expect(realCreate).toBeTruthy();
  });

  test('R59.4 deleting a code frees the name again', async () => {
    const created = await createPromo(sellerA, {
      code: 'R59REUSE', discountType: 'percentage', discountValue: 10,
    });
    expect(created.status).toBe(201);

    const removed = await request(app).delete(`/api/promos/${created.body._id}`)
      .set('Authorization', `Bearer ${tokenFor(sellerA._id)}`);
    expect(removed.status).toBe(200);
    expect(await PromoCodeClaim.findOne({ promo: created.body._id })).toBeNull();

    const takenOver = await createPromo(sellerB, {
      code: 'R59REUSE', discountType: 'percentage', discountValue: 20,
    });
    expect(takenOver.status).toBe(201);
    expect(String(takenOver.body.seller)).toBe(String(sellerB._id));
  });

  test('R59.5 legacy duplicate rows still block new creates of that code', async () => {
    // Model rows written before codes were platform-owned: two sellers, one code.
    await Promo.create([
      { code: 'R59LEGACY', seller: sellerA._id, discountType: 'percentage', discountValue: 10 },
      { code: 'R59LEGACY', seller: sellerB._id, discountType: 'percentage', discountValue: 20 },
    ]);
    const attempt = await createPromo(sellerC, {
      code: 'R59LEGACY', discountType: 'percentage', discountValue: 50,
    });
    expect(attempt.status).toBe(400);
    expect(attempt.body.message).toMatch(/already exists/i);
    expect(await Promo.countDocuments({ code: 'R59LEGACY' })).toBe(2);
  });

  test('R59.7 a malformed promo id is a client error, never a 500', async () => {
    const token = tokenFor(sellerA._id);
    const bad = 'not-an-object-id';
    const removed = await request(app).delete(`/api/promos/${bad}`).set('Authorization', `Bearer ${token}`);
    expect(removed.status).toBe(400);
    const updated = await request(app).put(`/api/promos/${bad}`).set('Authorization', `Bearer ${token}`)
      .send({ discountValue: 5 });
    expect(updated.status).toBe(400);
    const used = await request(app).post(`/api/promos/${bad}/use`).set('Authorization', `Bearer ${token}`).send({});
    expect(used.status).toBe(400);
  });

  test('R59.6 code and usage-limit input is validated, never coerced', async () => {
    const fractional = await createPromo(sellerA, {
      code: 'R59FRACTION', discountType: 'percentage', discountValue: 10, usageLimit: 2.5,
    });
    expect(fractional.status).toBe(400);
    expect(fractional.body.message).toMatch(/whole number/i);
    expect(await Promo.countDocuments({ code: 'R59FRACTION' })).toBe(0);

    const nan = await createPromo(sellerA, {
      code: 'R59NAN', discountType: 'percentage', discountValue: 10, usageLimit: Number.NaN,
    });
    expect(nan.status).toBe(400);

    const ok = await createPromo(sellerA, {
      code: 'R59INT', discountType: 'percentage', discountValue: 10, usageLimit: 3,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.usageLimit).toBe(3);
  });
});
