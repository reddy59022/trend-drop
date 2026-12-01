// Requirements for scripts/reset-test-data.js.
//
// The destructive path is deliberately thin and the decisions live in
// server/services/testDataReset.js so they can be tested without a database:
//  - only the `users` collection survives the wipe,
//  - user metrics are zeroed without touching identity, roles or credentials,
//  - demo listings/trends are valid for the real models and owned by kept users.

const fs = require('fs');
const path = require('path');

const {
  USERS_COLLECTION,
  buildMetricReset,
  planWipe,
  pickSeedSellers,
  buildDemoListings,
  buildDemoTrends,
  buildSellerProfile,
  looksLikeRealSellerName,
  planSeedSellers,
  buildDemoClosetAccount,
  DEMO_CLOSET,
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

describe('credible sellers', () => {
  test('tells a shopper name apart from a harness account', () => {
    for (const name of ['Jordan Patel', 'Alex Rivera', 'Mara Whitfield']) {
      expect(looksLikeRealSellerName(name)).toBe(true);
    }
    for (const name of ['TestUser', 'SearchUser', 'Sandbox Seller', 'QA Browser Tester',
      'Live Test Seller', 'Existing User', 'E2E Seller', 'U', 'SellerFS', '', null]) {
      expect(looksLikeRealSellerName(name)).toBe(false);
    }
  });

  test('prefers a shopper account over a harness account with an address', () => {
    const users = [
      { _id: 'junk', role: 'user', name: 'TestUser', shippingAddress: { street1: '1 A St' } },
      { _id: 'human', role: 'user', name: 'Jordan Patel', shippingAddress: { street1: '2 B St' } },
    ];
    expect(pickSeedSellers(users, 1).map((u) => u._id)).toEqual(['human']);
  });

  test('asks for the demo closet when every kept account is harness junk', () => {
    const users = [
      { _id: 'junk', role: 'user', name: 'TestUser', shippingAddress: { street1: '1 A St' } },
      { _id: 'junk2', role: 'user', name: 'Sandbox Seller' },
    ];
    expect(planSeedSellers(users, 3)).toEqual({ sellers: [], needsDemoCloset: true });
  });

  test('uses the shoppers it found when they exist', () => {
    const users = [
      { _id: 'junk', role: 'user', name: 'TestUser', shippingAddress: { street1: '1 A St' } },
      { _id: 'human', role: 'user', name: 'Jordan Patel', shippingAddress: { street1: '2 B St' } },
    ];
    const plan = planSeedSellers(users, 2);
    expect(plan.needsDemoCloset).toBe(false);
    expect(plan.sellers.map((u) => u._id)).toEqual(['human']);
  });

  test('the demo closet is a ready-to-use shopfront document', () => {
    const account = buildDemoClosetAccount('random-password-value');
    expect(account.name).toBe('Maison Vela');
    expect(account.email).toBe(DEMO_CLOSET.email);
    expect(account.role).toBe('user');
    expect(account.emailVerified).toBe(true);
    expect(account.closetName).toBe('Maison Vela');
    expect(account.bio.length).toBeGreaterThanOrEqual(80);
    expect(account.location).toBe('Portland, OR');
    expect(account.store.tagline.length).toBeGreaterThan(10);
    expect(account.shippingAddress.street1).toBeTruthy();
    expect(account.shippingAddress.city).toBe('Portland');
    expect(account.onboarding.completed).toBe(true);
    expect(account.password).toBe('random-password-value');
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
      // The curated closet resells pieces sourced in several markets, so the
      // origin is an ISO country code rather than always the US.
      expect(listing.shipsFrom).toMatch(/^[A-Z]{2}$/);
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

// ---------------------------------------------------------------------------
// A reset database is what a demo, a screenshot and a QA pass all show to a
// human. Six rows pointing at a placeholder SVG read as a test fixture, so the
// reset seeds the curated closet instead: real product photos, real brands,
// seller-written copy, plausible prices and staggered listing dates.
// ---------------------------------------------------------------------------
describe('realistic demo catalogue', () => {
  const sellers = [{ _id: 'seller-1' }, { _id: 'seller-2' }, { _id: 'seller-3' }];
  const listings = buildDemoListings(sellers, NOW);
  const publicDir = path.join(__dirname, '..', '..', 'client', 'public');

  test('seeds the curated closet rather than a handful of placeholder rows', () => {
    expect(listings.length).toBeGreaterThanOrEqual(30);
  });

  test('every listing carries a real product photo that exists on disk', () => {
    for (const listing of listings) {
      expect(listing.images.length).toBe(1);
      expect(listing.images[0]).toMatch(/^\/img\/demo\/[a-z0-9-]+\.jpg$/);
      expect(fs.existsSync(path.join(publicDir, listing.images[0].replace(/^\//, '')))).toBe(true);
    }
    // Not one row may fall back to the grey placeholder artwork.
    expect(listings.some((listing) => listing.images[0].includes('placeholder'))).toBe(false);
  });

  test('the copy reads like a seller wrote it', () => {
    for (const listing of listings) {
      expect(listing.brand).toBeTruthy();
      expect(listing.color).toBeTruthy();
      expect(listing.size).toBeTruthy();
      expect(listing.description.length).toBeGreaterThanOrEqual(80);
      // Standalone fixture words only: "fastest" and "PAT-tested" are real copy.
      expect(listing.title).not.toMatch(/\b(?:test|demo|sample|placeholder)\b|e2e|lorem/i);
      expect(listing.description).not.toMatch(/\b(?:test|demo|sample|placeholder)\b|e2e|lorem/i);
    }
    expect(new Set(listings.map((listing) => listing.title)).size).toBe(listings.length);
  });

  test('prices, shipping and the payment breakdown agree with each other', () => {
    for (const listing of listings) {
      expect(listing.price).toBeGreaterThan(5);
      expect(listing.originalPrice).toBeGreaterThanOrEqual(listing.price);
      expect(listing.condition).toMatch(/^(New with tags|New without tags|Good|Fair|Poor)$/);
      expect(listing.weight).toBeGreaterThanOrEqual(0.1);
      expect(listing.shipping.freeShipping).toBe(listing.price >= 75);
      expect(listing.shipping.shippingCost).toBe(listing.shipping.freeShipping ? 0 : 6.5);
      expect(listing.paymentBreakdown.shippingCost).toBe(listing.shipping.shippingCost);
      expect(listing.paymentBreakdown.buyerTotal)
        .toBeCloseTo(listing.price + listing.shipping.shippingCost, 2);
    }
  });

  test('ships every listing from the seller\'s own country', () => {
    // The catalog is domestic-only per market: a Portland closet listing an item
    // that ships from GB is invisible to the US visitor who owns it.
    const mixed = [
      { _id: 'us-seller', country: 'US', shippingAddress: { city: 'Portland', country: 'US' } },
      { _id: 'gb-seller', country: 'GB' },
      { _id: 'no-country-seller', shippingAddress: { city: 'Austin' } },
    ];
    const rows = buildDemoListings(mixed, NOW);

    for (const row of rows) {
      const seller = mixed.find((s) => s._id === row.seller);
      const expected = (seller.shippingAddress && seller.shippingAddress.country)
        || seller.country
        || 'US';
      if (row.shipsFrom !== expected) {
        throw new Error(`${row.title} ships from ${row.shipsFrom}, but its seller is in ${expected}`);
      }
      expect(row.shipsFrom).toBe(expected);
    }
  });

  test('covers the catalogue categories and dates the listings apart', () => {
    expect(new Set(listings.map((listing) => listing.category)).size).toBeGreaterThanOrEqual(6);

    const agesInDays = listings.map((listing) => (NOW - listing.createdAt) / 86_400_000);
    expect(Math.min(...agesInDays)).toBeGreaterThan(0);
    expect(Math.max(...agesInDays)).toBeGreaterThanOrEqual(14);
    expect(new Set(agesInDays.map((days) => Math.round(days))).size).toBeGreaterThan(10);

    for (const listing of listings) {
      expect(listing.createdAt.getTime()).toBeLessThan(NOW.getTime());
      expect(listing.expiresAt.getTime()).toBeGreaterThan(NOW.getTime());
    }
  });
});

describe('realistic trend feed', () => {
  const trends = buildDemoTrends(NOW);

  test('reads like a fashion feed, not a fixture set', () => {
    expect(trends.length).toBeGreaterThanOrEqual(5);
    for (const trend of trends) {
      expect(trend.author).not.toMatch(/\b(?:demo|test|placeholder)\b/i);
      expect(trend.text).not.toMatch(/\b(?:demo|test|placeholder)\b/i);
      expect(trend.text.length).toBeGreaterThanOrEqual(60);
      expect(trend.hashtags.length).toBeGreaterThan(0);
      expect(trend.views).toBeGreaterThan(trend.likes);
    }
    expect(trends.filter((trend) => trend.isViral).length).toBeLessThan(trends.length);
  });
});

describe('demo seller profile', () => {
  const seller = {
    name: 'Jordan Patel',
    shippingAddress: { street1: '2200 Mission St', city: 'San Francisco', state: 'CA' },
  };

  test('fills an empty closet with a believable shopfront', () => {
    const profile = buildSellerProfile(seller);
    expect(profile.closetName).toBe("Jordan's Closet");
    expect(profile.location).toBe('San Francisco, CA');
    expect(profile.bio.length).toBeGreaterThanOrEqual(80);
    expect(profile.bio).not.toMatch(/demo|test|placeholder|e2e|lorem/i);
    expect(profile.store.tagline.length).toBeGreaterThan(10);
    expect(profile.store.returnPolicy.length).toBeGreaterThan(20);
  });

  test('never rewrites identity, money or moderation state', () => {
    const keys = Object.keys(buildSellerProfile(seller));
    for (const forbidden of ['email', 'password', 'role', 'stats', 'balance', 'followers', 'moderation']) {
      expect(keys).not.toContain(forbidden);
    }
  });

  test('keeps a shopfront the seller already wrote', () => {
    const profile = buildSellerProfile({
      name: 'Jordan Patel',
      closetName: 'Patel Vintage',
      bio: 'Ten years of buying and selling Japanese denim.',
      location: 'Oakland, CA',
      store: { tagline: 'Denim only', returnPolicy: 'No returns on vintage.' },
    });
    expect(profile.closetName).toBe('Patel Vintage');
    expect(profile.bio).toBe('Ten years of buying and selling Japanese denim.');
    expect(profile.location).toBe('Oakland, CA');
    expect(profile.store.tagline).toBe('Denim only');
    expect(profile.store.returnPolicy).toBe('No returns on vintage.');
  });
});
