/**
 * TDD — the All / Bought / Sold tabs must be able to show every status.
 *
 * The list endpoint applied a hidden default (`paid,processing` for Sold,
 * four statuses for Bought) whenever the client did not send `status`, so
 * delivered, completed, refunded, cancelled, disputed and pending orders were
 * invisible on those tabs. The client's "All Statuses" choice then sent a
 * hardcoded list that omitted `pending` (the model's default status), and any
 * status value it did not know about was passed straight into `$in` — a typo or
 * a future status produced an empty page instead of the full history.
 *
 * Contract pinned here:
 *   - no `status`      -> every status for the selected role(s)
 *   - `status=all`     -> same (explicit "All Statuses")
 *   - `status=a,b`     -> exactly those
 *   - unknown values   -> ignored; if nothing valid is left, show everything
 *   - the role filter always applies (a buyer never sees a seller-only row)
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `txnfilters_${Date.now()}`;
const ids = { users: [], listings: [] };

let seller;
let buyer;
let sellerToken;
let buyerToken;

const STATUSES = [
  'pending', 'paid', 'processing', 'shipped', 'delivered',
  'completed', 'refunded', 'cancelled_by_buyer', 'returned', 'chargeback_lost',
];

const mkUser = async (label, role) => {
  const user = await User.create({
    name: `Filter ${label}`,
    email: `txn_filter_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  });
  ids.users.push(user._id);
  return user;
};

const mkTxn = async (status, index) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Filter item ${status} ${index} ${RUN}`,
    description: 'filter fixture',
    price: 40,
    currency: 'USD',
    category: 'Women',
    condition: 'Good',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight: 0.5,
  });
  ids.listings.push(listing._id);
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    quantity: 1,
    itemPrice: 40,
    currency: 'USD',
    status,
    paymentBreakdown: { subtotal: 40, totalPaid: 40, sellerEarnings: 36 },
  });
  return txn;
};

const list = (query, token = sellerToken) => request(app)
  .get(`/api/transactions?limit=100&${query}`)
  .set('Authorization', `Bearer ${token}`);

const statusesOf = (res) => res.body.transactions.map((t) => t.status).sort();
const totalOf = (res) => res.body.pagination.total;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await mkUser('seller', 'seller');
  buyer = await mkUser('buyer', 'buyer');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1d' });
  for (let i = 0; i < STATUSES.length; i += 1) await mkTxn(STATUSES[i], i);
});

afterAll(async () => {
  await Transaction.deleteMany({ seller: seller._id });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('transaction role tabs list every status', () => {
  test('Sold without a status filter returns sold orders in every status', async () => {
    const res = await list('type=sold');
    expect(res.status).toBe(200);
    expect(totalOf(res)).toBe(STATUSES.length);
    expect(statusesOf(res)).toEqual([...STATUSES].sort());
    expect(statusesOf(res)).toContain('pending');
    expect(statusesOf(res)).toContain('delivered');
    expect(statusesOf(res)).toContain('refunded');
  });

  test('Bought without a status filter returns purchased orders in every status', async () => {
    const res = await list('type=bought', buyerToken);
    expect(res.status).toBe(200);
    expect(totalOf(res)).toBe(STATUSES.length);
    expect(statusesOf(res)).toEqual([...STATUSES].sort());
  });

  test('All returns both roles across every status', async () => {
    const asSeller = await list('type=all');
    const asBuyer = await list('type=all', buyerToken);
    expect(totalOf(asSeller)).toBe(STATUSES.length);
    expect(totalOf(asBuyer)).toBe(STATUSES.length);

    // A third party who is neither buyer nor seller sees nothing.
    const outsider = await mkUser('outsider', 'outsider');
    const outsiderToken = jwt.sign({ id: outsider._id }, SECRET, { expiresIn: '1d' });
    const none = await list('type=all', outsiderToken);
    expect(totalOf(none)).toBe(0);
  });

  test('status=all is the explicit every-status choice on each tab', async () => {
    for (const query of ['type=sold&status=all', 'type=bought&status=all']) {
      const res = await list(query, query.includes('bought') ? buyerToken : sellerToken);
      expect(res.status).toBe(200);
      expect(totalOf(res)).toBe(STATUSES.length);
    }
    const allTab = await list('type=all&status=all');
    expect(totalOf(allTab)).toBe(STATUSES.length);
  });

  test('a single status filters inside the selected tab only', async () => {
    const sold = await list('type=sold&status=delivered');
    expect(statusesOf(sold)).toEqual(['delivered']);

    const bought = await list('type=bought&status=delivered', buyerToken);
    expect(statusesOf(bought)).toEqual(['delivered']);

    // The same status on "All" still respects the role filter.
    const all = await list('type=all&status=pending');
    expect(statusesOf(all)).toEqual(['pending']);
  });

  test('a comma-separated list filters to exactly those statuses', async () => {
    const res = await list('type=sold&status=delivered,refunded,chargeback_lost');
    expect(statusesOf(res)).toEqual(['chargeback_lost', 'delivered', 'refunded']);
    expect(totalOf(res)).toBe(3);
  });

  test('pending is a first-class filter, not a hidden default', async () => {
    const res = await list('type=bought&status=pending', buyerToken);
    expect(totalOf(res)).toBe(1);
    expect(statusesOf(res)).toEqual(['pending']);
  });

  test('unknown status values are ignored instead of emptying the page', async () => {
    // Both a bogus list and a mixed list keep the known statuses working.
    const bogus = await list('type=sold&status=not_a_status');
    expect(bogus.status).toBe(200);
    expect(totalOf(bogus)).toBe(STATUSES.length);

    // A known value mixed with junk still filters by the known value.
    const mixed = await list('type=sold&status=refunded,not_a_status');
    expect(statusesOf(mixed)).toEqual(['refunded']);
  });

  test('the role filter cannot be bypassed by a status list', async () => {
    const outsider = await mkUser('outsider2', 'outsider');
    const outsiderToken = jwt.sign({ id: outsider._id }, SECRET, { expiresIn: '1d' });
    const res = await list(`type=sold&status=${STATUSES.join(',')}`, outsiderToken);
    expect(res.status).toBe(200);
    expect(totalOf(res)).toBe(0);
  });
});
