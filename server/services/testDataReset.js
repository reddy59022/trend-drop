/**
 * Test-data reset decisions, kept out of the CLI so they can be tested without
 * a database.
 *
 * The reset keeps the `users` collection, zeroes the numbers that make a demo
 * account look established, and seeds a catalogue a shopper would recognise:
 * the curated demo closet from scripts/seed-demo-catalog.js (real product
 * photos in client/public/img/demo, real brands, seller-written copy) instead
 * of a handful of rows pointing at placeholder artwork.
 *
 * Deliberate limit: engagement is never invented. Likes, views and sales stay
 * at zero; the catalogue is the part of the data that must look real.
 */

// Single source of truth for the demo closet. The seeding script owns the
// entries and the document shape; a reset must produce exactly the same
// listings an operator gets from `npm run catalog:seed:apply`.
const { CATALOG, catalogDoc } = require('../scripts/seed-demo-catalog');

const USERS_COLLECTION = 'users';
const DEMO_LISTING_COUNT = CATALOG.length;
// One listing roughly every 30 hours, so the newest is a day old and the oldest
// is about seven weeks old: recency sorting, "new this week" and date filters
// all have something to work with.
const LISTING_GAP_HOURS = 30;
const LISTING_LIFETIME_DAYS = 180;

/** Metric fields to zero on every kept user. Identity/role/credentials stay. */
const buildMetricReset = () => ({
  stats: {
    totalSales: 0,
    totalPurchases: 0,
    totalListings: 0,
    avgRating: 0,
    ratingCount: 0,
    responseRate: 100,
    shipTime: 3,
    strikes: 0,
  },
  balance: {
    available: 0,
    pending: 0,
    totalEarned: 0,
    reserve: 0,
    reserveReleaseDate: [],
    totalPaidOut: 0,
    settledTransactions: [],
    chargebackSettlements: [],
    currency: 'USD',
  },
  followers: [],
  following: [],
  // The reset empties every collection except users, so each notification a
  // kept account still holds points at a transaction, listing or offer that
  // the same reset removed: the inbox rendered dead links and the daily
  // orphan-notification audit alerted about the database it had just reset.
  notifications: [],
  'moderation.invalidShipFromAttempts': 0,
  'moderation.review.orderNumber': 0,
  'moderation.issueEvidence': [],
});

/** Collections to empty: everything except users and MongoDB system views. */
const planWipe = (collectionNames = []) => collectionNames
  .filter((name) => name !== USERS_COLLECTION && !name.startsWith('system.'));

const hasShipFromAddress = (user) => Boolean(
  user && user.shippingAddress
  && (user.shippingAddress.street1 || user.shippingAddress.street),
);

const isSeedableSeller = (user) => user && user.role === 'user';

/** Account names only a test harness produces; never a shopfront owner. */
const JUNK_NAME_TOKENS = new Set([
  'test', 'tests', 'qa', 'sandbox', 'search', 'buyer', 'seller', 'admin', 'user',
  'users', 'existing', 'apple', 'facebook', 'google', 'live', 'browser', 'e2e',
  'demo', 'load', 'bot', 'guest', 'sample', 'dummy', 'fake',
]);

/**
 * A shopper's name, as opposed to a harness account: at least two alphabetic
 * words, none of which is a test-suite word. "TestUser", "Sandbox Seller" and
 * "QA Browser Tester" are rejected, "Jordan Patel" is accepted.
 */
const looksLikeRealSellerName = (name) => {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value) return false;
  const tokens = value.split(/\s+/);
  if (tokens.length < 2) return false;
  return tokens.every((token) => /^[A-Za-z][A-Za-z'\u2019-]+$/.test(token)
    && !JUNK_NAME_TOKENS.has(token.toLowerCase()));
};

/**
 * Pick owners for the demo listings. Shopper accounts win over harness accounts,
 * then a usable ship-from address comes first (labels and checkout work
 * immediately), and accounts without one are the fallback so a fresh database
 * still gets a populated catalogue.
 */
const pickSeedSellers = (users = [], count = 3) => {
  const eligible = users.filter(isSeedableSeller);
  if (!eligible.length) {
    throw new Error('The database has no users to own the demo data; create an account first.');
  }
  const credible = eligible.filter((user) => looksLikeRealSellerName(user.name));
  const pool = credible.length ? credible : eligible;
  const withAddress = pool.filter(hasShipFromAddress);
  const ordered = [...withAddress, ...pool.filter((u) => !hasShipFromAddress(u))];
  return ordered.slice(0, Math.max(1, count));
};

/**
 * Decide who owns the seeded catalogue.
 *
 * - shoppers found: seed into their closets (`needsDemoCloset: false`)
 * - only harness accounts: seed into the curated demo closet instead, so the
 *   catalogue never appears under a name like "TestUser"
 */
const planSeedSellers = (users = [], count = 3) => {
  const picked = pickSeedSellers(users, count);
  const credible = picked.filter((user) => looksLikeRealSellerName(user.name));
  return credible.length
    ? { sellers: credible, needsDemoCloset: false }
    : { sellers: [], needsDemoCloset: true };
};

/** The curated demo closet used when a database holds no shopper accounts. */
const DEMO_CLOSET = {
  name: 'Maison Vela',
  email: 'maison.vela@trenddrop.demo',
  closetName: 'Maison Vela',
  location: 'Portland, OR',
  bio: 'A small studio closet of well-made secondhand pieces. Everything is '
    + 'measured, photographed and packed by hand in Portland, and posted the '
    + 'next working day.',
  shippingAddress: {
    fullName: 'Maison Vela',
    street1: '1120 NW Marshall St',
    city: 'Portland',
    state: 'OR',
    postalCode: '97209',
    country: 'US',
  },
  store: {
    tagline: 'Well-made secondhand, measured and packed by hand',
    returnPolicy: '14-day returns on items not as described. Buyer pays return shipping.',
  },
};

/**
 * A ready-to-create user document for the demo closet. The password is supplied
 * by the caller (a random value nobody logs in with), so the account can own a
 * catalogue but cannot be hijacked or used to buy.
 */
const buildDemoClosetAccount = (password) => ({
  name: DEMO_CLOSET.name,
  email: DEMO_CLOSET.email,
  password,
  authProvider: 'email',
  emailVerified: true,
  isVerified: false,
  role: 'user',
  country: 'US',
  currency: 'USD',
  language: 'en',
  closetName: DEMO_CLOSET.closetName,
  bio: DEMO_CLOSET.bio,
  location: DEMO_CLOSET.location,
  store: { ...DEMO_CLOSET.store },
  shippingAddress: { ...DEMO_CLOSET.shippingAddress },
  onboarding: {
    completed: true,
    currentStep: 5,
    completedAt: new Date(),
    steps: Object.fromEntries(
      ['profileSetup', 'firstListing', 'shippingSetup', 'paymentSetup', 'tipsReview']
        .map((step) => [step, { completed: true, completedAt: new Date() }]),
    ),
  },
});

/**
 * Shopfront details for a seeded seller.
 *
 * Only empty fields are filled: a seller who already wrote a closet name, bio,
 * location or store copy keeps every word of it. Identity, credentials, roles,
 * money and moderation state are never part of this object.
 */
const buildSellerProfile = (user = {}) => {
  const firstName = String(user.name || '').trim().split(/\s+/)[0] || '';
  const address = user.shippingAddress || {};
  const place = [address.city, address.state].filter(Boolean).join(', ');
  const store = user.store || {};
  const profile = {};

  const closetName = user.closetName || (firstName ? `${firstName}'s Closet` : '');
  if (closetName) profile.closetName = closetName;

  if (user.location) {
    profile.location = user.location;
  } else if (place) {
    profile.location = place;
  }

  if (user.bio) {
    profile.bio = user.bio;
  } else {
    profile.bio = `${firstName ? `Hi, I'm ${firstName}. ` : ''}`
      + 'I sell pieces from my own wardrobe that I have worn, loved and looked after. '
      + 'Everything is inspected, measured and photographed before it is listed, and '
      + 'packed the same day it sells. Message me if you want more photos or measurements.';
  }

  const tagline = store.tagline || 'Secondhand pieces, measured and packed by hand';
  const returnPolicy = store.returnPolicy
    || '14-day returns on items that arrive not as described. Buyer pays return shipping.';
  profile.store = { tagline, returnPolicy };

  return profile;
};

/** Flatten a seller profile into $set paths, so an existing store survives. */
const sellerProfileUpdate = (profile = {}) => {
  const update = {};
  for (const [key, value] of Object.entries(profile)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [sub, subValue] of Object.entries(value)) update[`${key}.${sub}`] = subValue;
    } else {
      update[key] = value;
    }
  }
  return update;
};

/** The market a seller actually ships from. */
const sellerCountry = (user = {}) => {
  const address = user.shippingAddress || {};
  const code = String(address.country || user.country || 'US').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : 'US';
};

/**
 * Active, purchasable demo listings spread across the kept sellers.
 *
 * Each document comes from the curated closet (photo, brand, size, colour,
 * condition, weight, shipping and payment breakdown), then gets an owner, a
 * listing date and an expiry.
 */
const buildDemoListings = (sellers = [], now = new Date()) => {
  if (!sellers.length) throw new Error('At least one seller is required to seed listings.');
  return CATALOG.slice(0, DEMO_LISTING_COUNT).map((entry, index) => {
    const owner = sellers[index % sellers.length];
    // The catalog is domestic-only per market, and the card shows the item's
    // origin: a Portland closet cannot list an item that ships from GB, or the
    // shopper browsing the US site would never see its own seller's listing.
    const doc = catalogDoc(entry, sellerCountry(owner));
    return {
      ...doc,
      seller: owner._id,
      images: (doc.images || []).filter(Boolean),
      // Real social proof only: a reset must not invent likes or views.
      views: 0,
      likes: [],
      likesCount: 0,
      featured: false,
      createdAt: new Date(now.getTime() - (index + 1) * LISTING_GAP_HOURS * 60 * 60 * 1000),
      expiresAt: new Date(now.getTime() + LISTING_LIFETIME_DAYS * 24 * 60 * 60 * 1000),
    };
  });
};

const DEMO_TRENDS = [
  {
    postId: 'demo-trend-1',
    text: 'Oversized denim is back on the resale feeds — size up twice, keep the rest of the outfit sharp, and watch how fast trucker jackets move.',
    author: 'The Closet Edit',
    hashtags: ['#denim', '#streetstyle'],
    likes: 1824,
    reposts: 214,
    replies: 96,
    views: 41200,
    isViral: true,
  },
  {
    postId: 'demo-trend-2',
    text: 'Slip dresses in jewel tones are the party-season buy this month. Emerald and oxblood are clearing fastest; black sits for weeks.',
    author: 'Mara Whitfield',
    hashtags: ['#slipdress', '#partywear'],
    likes: 964,
    reposts: 118,
    replies: 41,
    views: 23800,
    isViral: false,
  },
  {
    postId: 'demo-trend-3',
    text: 'Film point-and-shoots with a built-in flash keep selling out. Check the light seals before you list — buyers ask in the first message.',
    author: 'Secondhand Report',
    hashtags: ['#filmcamera', '#vintage'],
    likes: 1438,
    reposts: 187,
    replies: 73,
    views: 38600,
    isViral: false,
  },
  {
    postId: 'demo-trend-4',
    text: 'Quiet luxury is trickling into resale: unbranded cashmere and wool coats with the labels photographed are outselling logo pieces two to one.',
    author: 'Atelier Notes',
    hashtags: ['#quietluxury', '#cashmere'],
    likes: 2110,
    reposts: 305,
    replies: 128,
    views: 57400,
    isViral: true,
  },
  {
    postId: 'demo-trend-5',
    text: 'Homeware is the sleeper category. Stoneware sets and brass lamps sell within a day when the listing shows scale next to a mug.',
    author: 'wear.well',
    hashtags: ['#homeware', '#stoneware'],
    likes: 612,
    reposts: 64,
    replies: 22,
    views: 14700,
    isViral: false,
  },
];

const buildDemoTrends = (now = new Date()) => DEMO_TRENDS.map((trend, index) => ({
  ...trend,
  timestamp: new Date(now.getTime() - (index + 1) * 9 * 60 * 60 * 1000),
  fetchedAt: now,
}));

module.exports = {
  USERS_COLLECTION,
  DEMO_LISTING_COUNT,
  DEMO_CLOSET,
  buildMetricReset,
  planWipe,
  looksLikeRealSellerName,
  pickSeedSellers,
  planSeedSellers,
  buildDemoClosetAccount,
  sellerCountry,
  buildSellerProfile,
  sellerProfileUpdate,
  buildDemoListings,
  buildDemoTrends,
};
