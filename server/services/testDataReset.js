/**
 * Test-data reset decisions, kept out of the CLI so they can be tested without
 * a database.
 *
 * The reset keeps the `users` collection, zeroes the numbers that make a demo
 * account look established, and seeds a handful of listings and trends owned by
 * the users that remain.
 */

const USERS_COLLECTION = 'users';
const DEMO_LISTING_COUNT = 6;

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

/**
 * Pick owners for the demo listings. Sellers with a usable ship-from address
 * come first (labels and checkout work immediately); ordinary users without one
 * are the fallback so a fresh database still gets a populated catalogue.
 */
const pickSeedSellers = (users = [], count = 3) => {
  const eligible = users.filter(isSeedableSeller);
  if (!eligible.length) {
    throw new Error('The database has no users to own the demo data; create an account first.');
  }
  const withAddress = eligible.filter(hasShipFromAddress);
  const ordered = [...withAddress, ...eligible.filter((u) => !hasShipFromAddress(u))];
  return ordered.slice(0, Math.max(1, count));
};

const DEMO_LISTINGS = [
  {
    title: 'Vintage Denim Jacket',
    description: 'Classic 90s oversized denim jacket, pre-worn and freshly cleaned.',
    price: 89.99,
    originalPrice: 149.99,
    category: 'Men',
    condition: 'Good',
    size: 'M',
    brand: "Levi's",
    color: 'Blue',
  },
  {
    title: 'Silk Evening Dress',
    description: 'Emerald silk dress with a bias cut, worn once for a wedding.',
    price: 129,
    originalPrice: 259,
    category: 'Women',
    condition: 'New with tags',
    size: 'S',
    brand: 'Reformation',
    color: 'Green',
  },
  {
    title: 'Handmade Leather Tote',
    description: 'Full-grain leather tote with a cotton lining, made in small batches.',
    price: 164.5,
    category: 'Accessories',
    condition: 'New without tags',
    size: 'One size',
    color: 'Tan',
  },
  {
    title: 'Retro Film Camera',
    description: '35mm point-and-shoot, tested with a fresh battery and roll.',
    price: 210,
    originalPrice: 265,
    category: 'Electronics',
    condition: 'Good',
    color: 'Black',
  },
  {
    title: 'Ceramic Pour-Over Set',
    description: 'Matte stoneware dripper and carafe, dishwasher safe.',
    price: 48,
    category: 'Home',
    condition: 'New with tags',
    color: 'Cream',
  },
  {
    title: 'Cashmere Crewneck',
    description: 'Soft grey cashmere sweater, light pilling under the arms.',
    price: 95,
    originalPrice: 180,
    category: 'Clothing',
    condition: 'Fair',
    size: 'L',
    color: 'Grey',
  },
];

/** Active, purchasable demo listings spread across the kept sellers. */
const buildDemoListings = (sellers = [], now = new Date()) => {
  if (!sellers.length) throw new Error('At least one seller is required to seed listings.');
  return DEMO_LISTINGS.slice(0, DEMO_LISTING_COUNT).map((listing, index) => ({
    ...listing,
    seller: sellers[index % sellers.length]._id,
    currency: 'USD',
    shipsFrom: 'US',
    images: ['/img/placeholders/listing.svg'],
    status: 'active',
    available: true,
    sold: false,
    quantity: 1,
    quantitySold: 0,
    reserved: 0,
    views: 0,
    likes: [],
    likesCount: 0,
    createdAt: new Date(now.getTime() - index * 6 * 60 * 60 * 1000),
  }));
};

const DEMO_TRENDS = [
  {
    postId: 'demo-trend-1',
    text: 'Everyone is hunting oversized denim this week. Layer it over a hoodie and keep the rest simple.',
    author: 'TrendDrop demo',
    hashtags: ['#denim', '#streetstyle'],
    likes: 182,
    reposts: 24,
    views: 4100,
  },
  {
    postId: 'demo-trend-2',
    text: 'Silk slip dresses are back for party season, especially in jewel tones.',
    author: 'TrendDrop demo',
    hashtags: ['#silk', '#partywear'],
    likes: 96,
    reposts: 11,
    views: 2300,
  },
  {
    postId: 'demo-trend-3',
    text: 'Film cameras keep selling out. Point-and-shoots with a built-in flash are the ones to watch.',
    author: 'TrendDrop demo',
    hashtags: ['#filmcamera', '#vintage'],
    likes: 143,
    reposts: 19,
    views: 3800,
  },
];

const buildDemoTrends = (now = new Date()) => DEMO_TRENDS.map((trend, index) => ({
  ...trend,
  timestamp: new Date(now.getTime() - index * 12 * 60 * 60 * 1000),
  fetchedAt: now,
  isViral: false,
}));

module.exports = {
  USERS_COLLECTION,
  DEMO_LISTING_COUNT,
  buildMetricReset,
  planWipe,
  pickSeedSellers,
  buildDemoListings,
  buildDemoTrends,
};
