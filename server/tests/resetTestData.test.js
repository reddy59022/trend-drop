// Requirements for scripts/reset-test-data.js.
//
// The destructive path is deliberately thin and the decisions live in
// server/services/testDataReset.js so they can be tested without a database:
//  - only the `users` collection survives the wipe,
//  - user metrics are zeroed without touching identity, roles or credentials,
//  - demo listings/trends are valid for the real models and owned by kept users.

const {
  USERS_COLLECTION,
  buildMetricReset,
  planWipe,
  pickSeedSellers,
  buildDemoListings,
  buildDemoTrends,
} = require('../services/testDataReset');

const NOW = new Date('2026-12-01T00:00:00Z');

describe('user metric reset', () => {
  const reset = buildMetricReset();

  test('zeroes the stats block but keeps its schema defaults', () => {
    expect(reset.stats).toEqual({
      totalSales: 0,
      totalPurchases: 0,
      totalListings: 0,
      avgRating: 0,
      ratingCount: 0,
      responseRate: 100,
      shipTime: 3,
      strikes: 0,
    });
  });

  test('zeroes every money field and the settlement ledgers', () => {
    expect(reset.balance).toEqual({
      available: 0,
      pending: 0,
      totalEarned: 0,
      reserve: 0,
      reserveReleaseDate: [],
      totalPaidOut: 0,
      settledTransactions: [],
      chargebackSettlements: [],
      currency: 'USD',
    });
  });

  test('empties followers/following and moderation counters', () => {
    expect(reset.followers).toEqual([]);
    expect(reset.following).toEqual([]);
    expect(reset['moderation.invalidShipFromAttempts']).toBe(0);
    expect(reset['moderation.review.orderNumber']).toBe(0);
    expect(reset['moderation.issueEvidence']).toEqual([]);
  });

  test('never touches identity, credentials, roles or moderation status', () => {
    const keys = Object.keys(reset);
    expect(keys).not.toContain('email');
    expect(keys).not.toContain('password');
    expect(keys).not.toContain('role');
    expect(keys).not.toContain('moderation.status');
  });
});

describe('collection wipe plan', () => {
  test('keeps only users, ignores system collections and indexes', () => {
    expect(planWipe(['users', 'listings', 'transactions', 'system.views']))
      .toEqual(['listings', 'transactions']);
    expect(USERS_COLLECTION).toBe('users');
  });

  test('an already-clean database has nothing to wipe', () => {
    expect(planWipe(['users'])).toEqual([]);
  });
});

describe('demo seed selection', () => {
  const users = [
    { _id: 'u1', role: 'admin', email: 'admin@example.test', shippingAddress: { street1: '1 A St' } },
    { _id: 'u2', role: 'user', email: 'seller@example.test', shippingAddress: { street1: '2 B St', city: 'Austin' } },
    { _id: 'u3', role: 'user', email: 'noship@example.test' },
    { _id: 'u4', role: 'user', email: 'second@example.test', shippingAddress: { street1: '4 D St' } },
  ];

  test('prefers ordinary sellers with a usable ship-from address', () => {
    const picked = pickSeedSellers(users, 2);
    expect(picked.map((u) => u._id)).toEqual(['u2', 'u4']);
  });

  test('never seeds into admin accounts', () => {
    expect(pickSeedSellers(users, 4).map((u) => u._id)).not.toContain('u1');
  });

  test('falls back to any kept user when nobody has an address', () => {
    const picked = pickSeedSellers([{ _id: 'only', role: 'user', email: 'x@example.test' }], 2);
    expect(picked.map((u) => u._id)).toEqual(['only']);
  });

  test('fails loudly when the database has no users to own the demo data', () => {
    expect(() => pickSeedSellers([], 2)).toThrow(/no users/i);
  });
});

describe('demo fixtures', () => {
  const sellers = [{ _id: 'seller-1' }, { _id: 'seller-2' }];

  test('builds active, purchasable listings for the real schema', () => {
    const listings = buildDemoListings(sellers, NOW);
    expect(listings.length).toBeGreaterThanOrEqual(4);

    for (const listing of listings) {
      expect(sellers.map((s) => s._id)).toContain(listing.seller);
      expect(listing.title.length).toBeGreaterThan(0);
      expect(listing.description.length).toBeGreaterThan(0);
      expect(listing.price).toBeGreaterThan(0);
      expect(listing.category).toMatch(/^(Women|Men|Kids|Electronics|Home|Beauty|Accessories|Clothing)$/);
      expect(listing.condition).toMatch(/^(New with tags|New without tags|Good|Fair|Poor)$/);
      expect(listing.status).toBe('active');
      expect(listing.available).toBe(true);
      expect(listing.sold).toBe(false);
      expect(listing.images.length).toBeGreaterThan(0);
      expect(listing.shipsFrom).toBe('US');
    }
  });

  test('spreads listings across the kept sellers', () => {
    const listings = buildDemoListings(sellers, NOW);
    expect(new Set(listings.map((l) => l.seller)).size).toBe(sellers.length);
  });

  test('builds a few valid trend posts', () => {
    const trends = buildDemoTrends(NOW);
    expect(trends.length).toBeGreaterThan(0);
    for (const trend of trends) {
      expect(trend.postId).toMatch(/^demo-/);
      expect(trend.text.length).toBeGreaterThan(0);
      expect(trend.author.length).toBeGreaterThan(0);
      expect(trend.timestamp instanceof Date).toBe(true);
    }
  });
});
