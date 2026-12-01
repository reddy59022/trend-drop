#!/usr/bin/env node
/**
 * TrendDrop — credible demo catalog (idempotent, non-destructive).
 *
 * The marketplace catalog is used for demos, screenshots and QA, but it was
 * filled with E2E harness output ("PROD-E2E …", "RELEASE party#…",
 * "S26 signoff#…") instead of anything a shopper would recognise. This script
 * gives the catalog a real-looking closet and gets the harness rows out of the
 * public listing query.
 *
 * Contract (read before running):
 *  - DRY RUN BY DEFAULT. Nothing is written without --apply.
 *  - Idempotent. Every demo listing is upserted on (seller, title), so running
 *    it twice leaves exactly one copy of each listing and no duplicate closet.
 *  - Never deletes anything. "Retiring" a fixture only moves it to
 *    status=draft / available=false, which the public catalog excludes. The
 *    document, its order history and its transactions stay intact.
 *  - Fixture detection is anchored on titles that only a test harness can
 *    produce, plus the harness brand names. A real seller's listing is never
 *    matched.
 *  - Writes only to the demo seller's own listings (plus the fixture flag).
 *
 * Usage:
 *   node scripts/seed-demo-catalog.js                       # dry run
 *   node scripts/seed-demo-catalog.js --apply               # seed demo closet
 *   node scripts/seed-demo-catalog.js --apply --retire-fixtures
 *   node scripts/seed-demo-catalog.js --apply --unretire-fixtures
 *   node scripts/seed-demo-catalog.js --apply --database=trend-drop
 *
 * MONGO_URI comes from server/.env; the URI is never printed.
 */

if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') {
  require('dotenv').config();
}

const crypto = require('crypto');
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const RETIRE = args.includes('--retire-fixtures');
const UNRETIRE = args.includes('--unretire-fixtures');
const DB_FLAG = args.find((a) => a.startsWith('--database='));
const TARGET_DB = DB_FLAG ? DB_FLAG.split('=')[1] : null;

// ── Demo closet ────────────────────────────────────────────────────────────
const DEMO_SELLER = {
  name: 'Maison Vela',
  email: 'maison.vela@trenddrop.demo',
  closetName: 'Maison Vela',
  bio: 'A small studio closet of well-made secondhand pieces. Everything is measured, photographed and packed by hand in Portland.',
  location: 'Portland, OR',
  country: 'US',
  // Labels need a ship-from address; without one every order from this closet
  // failed at postage purchase. Matches the platform fulfilment origin in
  // services/shippingPurchase.js.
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

// One studio photo per listing, served from client/public/img/demo. Generated
// for the demo closet (no third-party stock licensing involved); each file is
// square, 1024px, and shows the actual item in the listing title.
const PHOTOS = {
  'Silk Bias-Cut Midi Skirt': 'silk-bias-skirt',
  'Wool-Blend Tailored Trousers': 'wool-tailored-trousers',
  'Oversized Denim Jacket': 'oversized-denim-jacket',
  'Cashmere Crewneck Cardigan': 'cashmere-cardigan',
  'Leather Chelsea Boots': 'leather-chelsea-boots',
  'Merino Wool Crewneck Sweater': 'merino-crewneck',
  'Trucker Jacket': 'trucker-jacket',
  'Pleated Chino Trousers': 'pleated-chinos',
  'Suede Chelsea Boots': 'suede-chelsea-boots',
  'Oxford Shirt': 'oxford-shirt',
  'Waterproof Rain Jacket': 'kids-rain-jacket',
  'Knitted Wool Jumper': 'kids-wool-jumper',
  'Denim Overalls': 'denim-overalls',
  'Canvas Sneakers': 'kids-canvas-sneakers',
  'Cotton Pyjama Set': 'kids-pyjamas',
  'Fujifilm X-T30 II Camera Body': 'fujifilm-xt30',
  'WH-1000XM5 Noise-Cancelling Headphones': 'sony-wh1000xm5',
  'Keychron K8 Mechanical Keyboard': 'keychron-k8',
  'Beosound A1 Portable Speaker': 'beosound-a1',
  'Paperwhite 11th Gen E-Reader': 'kindle-paperwhite',
  'Stoneware Dinner Set (4 Piece)': 'stoneware-dinner-set',
  'Washed Linen Bedding Set': 'linen-bedding',
  'Brass Table Lamp': 'brass-table-lamp',
  'Handwoven Wool Rug': 'wool-rug',
  'Amber Glass Vase': 'amber-vase',
  'Philosykos Eau de Parfum 50ml': 'diptyque-philosykos',
  'Parsley Seed Anti-Oxidant Serum': 'aesop-serum',
  'Pillow Talk Eyeshadow Palette': 'pillow-talk-palette',
  'No.7 Bonding Oil 30ml': 'olaplex-oil',
  'Lip Balm Trio': 'le-labo-balm',
  'Leather Tote Bag': 'leather-tote',
  'Silk Twill Scarf': 'hermes-scarf',
  'Acetate Sunglasses': 'acetate-sunglasses',
  'Merino Rib Beanie': 'merino-beanie',
  'Leather Belt': 'apc-belt',
  'Wool Trench Coat': 'wool-trench',
  'Cashmere Scarf': 'cashmere-scarf',
  'Linen Shirt': 'linen-shirt',
  'Quilted Vest': 'quilted-vest',
  'Double-Breasted Blazer': 'double-breasted-blazer',
};

const CATALOG = [
  // Women
  { title: 'Silk Bias-Cut Midi Skirt', brand: 'Arket', category: 'Women', size: '10', color: 'Ivory', condition: 'Good', price: 48, originalPrice: 89, weight: 0.3, shipsFrom: 'US', description: 'Fluid sandwashed silk skirt with a true bias cut that skims rather than clings. Worn a handful of times; no pulls or marks. Waist 29in, length 32in.' },
  { title: 'Wool-Blend Tailored Trousers', brand: 'COS', category: 'Women', size: '8', color: 'Charcoal', condition: 'New without tags', price: 55, originalPrice: 99, weight: 0.5, shipsFrom: 'GB', description: 'High-waisted straight-leg trousers in a wool blend with a pressed crease. Tried on once indoors, tags removed. Inseam 29in, rise 11in.' },
  { title: 'Oversized Denim Jacket', brand: "Levi's", category: 'Women', size: 'M', color: 'Mid blue', condition: 'Good', price: 42, originalPrice: 78, weight: 0.8, shipsFrom: 'US', description: 'Classic trucker fit sized up for layering, with honest fading at the cuffs and hem. All buttons intact, no repairs.' },
  { title: 'Cashmere Crewneck Cardigan', brand: 'Uniqlo', category: 'Women', size: 'S', color: 'Oatmeal', condition: 'Good', price: 38, originalPrice: 69, weight: 0.3, shipsFrom: 'US', description: 'Soft two-ply cashmere cardigan, light pilling under the arms only. Freshly laundered with cashmere wash and stored flat.' },
  { title: 'Leather Chelsea Boots', brand: 'Vagabond', category: 'Women', size: '39', color: 'Black', condition: 'Good', price: 70, originalPrice: 130, weight: 0.9, shipsFrom: 'DE', description: 'Slim leather Chelsea boots with elastic gussets and a stacked 4cm heel. Soles have light wear; uppers conditioned before listing.' },

  // Men
  { title: 'Merino Wool Crewneck Sweater', brand: 'Everlane', category: 'Men', size: 'M', color: 'Navy', condition: 'New without tags', price: 45, originalPrice: 88, weight: 0.4, shipsFrom: 'US', description: 'Fine-gauge extra-fine merino crewneck, never worn outdoors. Tags were cut out; no pilling, no odour.' },
  { title: 'Trucker Jacket', brand: "Levi's", category: 'Men', size: 'L', color: 'Indigo', condition: 'Good', price: 52, originalPrice: 98, weight: 0.9, shipsFrom: 'US', description: 'Rigid denim trucker with a broken-in hand and a small fade at the left cuff. Pockets are intact.' },
  { title: 'Pleated Chino Trousers', brand: 'Uniqlo', category: 'Men', size: '32x32', color: 'Stone', condition: 'Good', price: 24, originalPrice: 49, weight: 0.5, shipsFrom: 'US', description: 'Relaxed wide-leg chinos with a single front pleat. Hemmed to 32in inseam and pressed before listing.' },
  { title: 'Suede Chelsea Boots', brand: 'Clarks', category: 'Men', size: '10', color: 'Tan', condition: 'Good', price: 65, originalPrice: 140, weight: 1.0, shipsFrom: 'GB', description: 'Tan suede Chelsea boots with rubber soles. Light creasing across the vamp; brushed and protected with suede spray.' },
  { title: 'Oxford Shirt', brand: 'Brooks Brothers', category: 'Men', size: '16', color: 'White', condition: 'Good', price: 28, originalPrice: 79, weight: 0.3, shipsFrom: 'US', description: 'Classic pinpoint oxford with a button-down collar. Collar and cuffs are clean, no yellowing. Small mend inside the left cuff.' },

  // Kids
  { title: 'Waterproof Rain Jacket', brand: 'Hatley', category: 'Kids', size: '4Y', color: 'Yellow', condition: 'Good', price: 22, originalPrice: 48, weight: 0.4, shipsFrom: 'CA', description: 'Fully taped rain jacket with a jersey-lined hood and reflective cuffs. Seams sealed, zipper runs smoothly.' },
  { title: 'Knitted Wool Jumper', brand: 'Zara Kids', category: 'Kids', size: '6Y', color: 'Cream', condition: 'New without tags', price: 18, originalPrice: 36, weight: 0.3, shipsFrom: 'ES', description: 'Chunky wool-blend jumper with a rolled neckline. Bought for a gift that was the wrong size; never worn.' },
  { title: 'Denim Overalls', brand: 'Gap Kids', category: 'Kids', size: '3Y', color: 'Blue', condition: 'Good', price: 15, originalPrice: 34, weight: 0.5, shipsFrom: 'US', description: 'Adjustable-strap denim overalls with reinforced knees. One knee has honest play wear, no holes.' },
  { title: 'Canvas Sneakers', brand: 'Veja', category: 'Kids', size: '32', color: 'White', condition: 'Good', price: 26, originalPrice: 60, weight: 0.4, shipsFrom: 'FR', description: 'Organic-cotton canvas sneakers with a wild-rubber sole. Outer soles show light wear; insoles are clean.' },
  { title: 'Cotton Pyjama Set', brand: 'John Lewis', category: 'Kids', size: '5Y', color: 'Navy', condition: 'New with tags', price: 12, originalPrice: 28, weight: 0.2, shipsFrom: 'GB', description: 'Long-sleeve cotton pyjama top and trousers with a star print. Brand new with tags, never washed.' },

  // Electronics
  { title: 'Fujifilm X-T30 II Camera Body', brand: 'Fujifilm', category: 'Electronics', size: 'One Size', color: 'Silver', condition: 'Good', price: 620, originalPrice: 899, weight: 0.6, shipsFrom: 'US', description: '26MP body with the original battery, charger and strap. 8,900 shutter actuations; sensor is clean and all dials click correctly.' },
  { title: 'WH-1000XM5 Noise-Cancelling Headphones', brand: 'Sony', category: 'Electronics', size: 'One Size', color: 'Black', condition: 'Good', price: 210, originalPrice: 399, weight: 0.4, shipsFrom: 'US', description: 'Over-ear noise cancelling headphones with case and cable. Earpads are unmarked, battery still holds a full day.' },
  { title: 'Keychron K8 Mechanical Keyboard', brand: 'Keychron', category: 'Electronics', size: 'One Size', color: 'Grey', condition: 'New without tags', price: 55, originalPrice: 89, weight: 0.9, shipsFrom: 'NL', description: 'Tenkeyless hot-swappable board with brown switches, Bluetooth and USB-C. Opened to check switches, never typed on.' },
  { title: 'Beosound A1 Portable Speaker', brand: 'Bang & Olufsen', category: 'Electronics', size: 'One Size', color: 'Anthracite', condition: 'Good', price: 140, originalPrice: 299, weight: 0.6, shipsFrom: 'DK', description: 'Aluminium portable speaker with a leather strap. Grille is dent-free, battery healthy, includes the USB-C cable.' },
  { title: 'Paperwhite 11th Gen E-Reader', brand: 'Amazon', category: 'Electronics', size: 'One Size', color: 'Black', condition: 'New with tags', price: 95, originalPrice: 149, weight: 0.3, shipsFrom: 'US', description: '6.8in adjustable-warmth e-reader, 8GB, unopened box with the seal intact. Includes a USB-C cable.' },

  // Home
  { title: 'Stoneware Dinner Set (4 Piece)', brand: 'Muji', category: 'Home', size: 'Set', color: 'Cream', condition: 'New with tags', price: 48, originalPrice: 85, weight: 2.4, shipsFrom: 'JP', description: 'Four-piece stoneware set: dinner plate, side plate, bowl and mug. Matte glaze, no chips, never used.' },
  { title: 'Washed Linen Bedding Set', brand: 'Linenfox', category: 'Home', size: 'Queen', color: 'Sage', condition: 'New without tags', price: 120, originalPrice: 210, weight: 1.8, shipsFrom: 'LT', description: 'Stonewashed European linen duvet cover and two pillowcases. Washed once to soften, never slept in.' },
  { title: 'Brass Table Lamp', brand: 'Ferm Living', category: 'Home', size: 'One Size', color: 'Brass', condition: 'Good', price: 85, originalPrice: 179, weight: 1.6, shipsFrom: 'DK', description: 'Solid brass lamp with a linen shade and in-line switch. Patina has developed evenly; wiring is PAT-tested.' },
  { title: 'Handwoven Wool Rug', brand: 'HAY', category: 'Home', size: '170x240', color: 'Sand', condition: 'Good', price: 180, originalPrice: 340, weight: 6.0, shipsFrom: 'NL', description: 'Flatweave wool rug in an undyed sand palette. Professionally cleaned; one small repaired spot on the reverse.' },
  { title: 'Amber Glass Vase', brand: 'Muji', category: 'Home', size: 'One Size', color: 'Amber', condition: 'New with tags', price: 22, originalPrice: 39, weight: 0.8, shipsFrom: 'JP', description: 'Hand-blown amber glass vase with a narrow neck. Mouth is smooth, no chips; original box included.' },

  // Beauty
  { title: 'Philosykos Eau de Parfum 50ml', brand: 'Diptyque', category: 'Beauty', size: '50ml', color: 'Clear', condition: 'Good', price: 75, originalPrice: 145, weight: 0.3, shipsFrom: 'FR', description: 'Fig-leaf and cedar fragrance, about 85% remaining. Stored in its box away from light; batch code visible on the base.' },
  { title: 'Parsley Seed Anti-Oxidant Serum', brand: 'Aesop', category: 'Beauty', size: '100ml', color: 'Amber', condition: 'New with tags', price: 45, originalPrice: 75, weight: 0.3, shipsFrom: 'AU', description: 'Unopened 100ml serum with the outer carton and seal. Bought in duplicate; expiry is 2027.' },
  { title: 'Pillow Talk Eyeshadow Palette', brand: 'Charlotte Tilbury', category: 'Beauty', size: 'One Size', color: 'Rose', condition: 'Good', price: 28, originalPrice: 53, weight: 0.2, shipsFrom: 'GB', description: 'Twelve-shade rose palette, each pan swatched once with a clean brush. Mirror is intact, no cracks.' },
  { title: 'No.7 Bonding Oil 30ml', brand: 'Olaplex', category: 'Beauty', size: '30ml', color: 'Gold', condition: 'New without tags', price: 18, originalPrice: 30, weight: 0.1, shipsFrom: 'US', description: 'Sealed 30ml bonding oil for dry hair. Dropper untouched; box was opened only to photograph the batch code.' },
  { title: 'Lip Balm Trio', brand: 'Le Labo', category: 'Beauty', size: 'Set', color: 'Assorted', condition: 'New with tags', price: 32, originalPrice: 55, weight: 0.15, shipsFrom: 'US', description: 'Three untinted balms in the original gift box. Unopened and unscented beyond the brand formula.' },

  // Accessories
  { title: 'Leather Tote Bag', brand: 'Cuyana', category: 'Accessories', size: 'One Size', color: 'Tan', condition: 'Good', price: 110, originalPrice: 198, weight: 0.9, shipsFrom: 'US', description: 'Structured Italian leather tote with a suede-lined interior and magnetic closure. Corners are clean; light patina on the handles.' },
  { title: 'Silk Twill Scarf', brand: 'Hermès', category: 'Accessories', size: '90cm', color: 'Multi', condition: 'Good', price: 165, originalPrice: 395, weight: 0.2, shipsFrom: 'FR', description: '90cm silk twill square with hand-rolled edges. No pulls or stains; original orange box and ribbon included.' },
  { title: 'Acetate Sunglasses', brand: 'Ray-Ban', category: 'Accessories', size: 'One Size', color: 'Tortoise', condition: 'Good', price: 65, originalPrice: 155, weight: 0.2, shipsFrom: 'IT', description: 'Tortoiseshell acetate frames with green G-15 lenses. Hinges are tight, lenses free of scratches, case included.' },
  { title: 'Merino Rib Beanie', brand: 'Norse Projects', category: 'Accessories', size: 'One Size', color: 'Charcoal', condition: 'New with tags', price: 25, originalPrice: 50, weight: 0.15, shipsFrom: 'DK', description: 'Ribbed extra-fine merino beanie, unworn with tags. Holds its shape and does not itch.' },
  { title: 'Leather Belt', brand: 'A.P.C.', category: 'Accessories', size: '85cm', color: 'Black', condition: 'Good', price: 40, originalPrice: 95, weight: 0.3, shipsFrom: 'FR', description: 'Vegetable-tanned leather belt with a brushed brass buckle. Shows a single worn notch; leather is supple, no cracking.' },

  // Clothing
  { title: 'Wool Trench Coat', brand: 'Mackage', category: 'Clothing', size: 'M', color: 'Camel', condition: 'Good', price: 220, originalPrice: 590, weight: 1.9, shipsFrom: 'CA', description: 'Double-faced wool trench with a belted waist and storm flap. Dry-cleaned; lining is intact with no underarm wear.' },
  { title: 'Cashmere Scarf', brand: 'Johnstons of Elgin', category: 'Clothing', size: 'One Size', color: 'Grey', condition: 'New without tags', price: 78, originalPrice: 165, weight: 0.3, shipsFrom: 'GB', description: 'Woven two-ply cashmere scarf in a heathered grey. Bought at the mill shop, tags removed but never worn.' },
  { title: 'Linen Shirt', brand: 'Arket', category: 'Clothing', size: 'L', color: 'White', condition: 'Good', price: 32, originalPrice: 69, weight: 0.3, shipsFrom: 'SE', description: 'Relaxed European-linen shirt with a camp collar. Softened with a few washes, no stains; one spare button included.' },
  { title: 'Quilted Vest', brand: 'Barbour', category: 'Clothing', size: 'M', color: 'Olive', condition: 'Good', price: 88, originalPrice: 180, weight: 1.0, shipsFrom: 'GB', description: 'Diamond-quilted gilet with corduroy trims and two deep pockets. All press studs present; waxed finish is even.' },
  { title: 'Double-Breasted Blazer', brand: 'AllSaints', category: 'Clothing', size: '40', color: 'Navy', condition: 'Good', price: 95, originalPrice: 229, weight: 1.1, shipsFrom: 'GB', description: 'Tailored wool blazer with peak lapels and a half lining. Shoulders are clean; two buttons replaced with matching horn.' },
];

// ── Fixture detection (tight, anchored) ────────────────────────────────────
// Only strings a test harness produces: harness prefixes followed by an
// epoch-ish marker, plus the brand names the harness sets. A real listing
// title ("Wool Trench Coat") cannot match any of these.
const FIXTURE_TITLE_PATTERNS = [
  // Harness rows always carry an epoch stamp (or belong to a named family);
  // requiring it keeps a human title such as "PROD-E2E inspired jacket" out.
  /^(?:PROD-)?E2E\s+(?:core|release|signoff)(?:\b.*\d{6,}|\d{6,})/i,
  /^E2E[- _][A-Za-z0-9-]*\d{3,}/i,
  /^E2E (?:Test|Auction)\b/i,
  /^RELEASE (?:party|signoff|core)\d{6,}/i,
  /^S\d{1,3} (?:core|signoff)\d{6,}/i,
  /^QA Test Item\b/i,
  /^TD QA\b/i,
  /^Stripe sandbox verification\b/i,
  /^Batch refund [AB]\b/i,
  /^\$?\d+_\d{8,}/,
];
const FIXTURE_BRANDS = new Set(['e2e', 'e2ebrand', 'releasebrand', 'sandboxbrand']);
const isFixtureListing = (listing) => {
  const title = typeof listing.title === 'string' ? listing.title.trim() : '';
  const brand = typeof listing.brand === 'string' ? listing.brand.trim().toLowerCase() : '';
  if (FIXTURE_TITLE_PATTERNS.some((re) => re.test(title))) return true;
  return FIXTURE_BRANDS.has(brand) && title.length > 0;
};

// ── Helpers ────────────────────────────────────────────────────────────────
const PLATFORM_FEE_PERCENT = 8;

// `shipsFrom` is the item's market origin, not the brand's home country: a
// domestic-only catalog hides anything shipping from another country, so a
// US closet's listing must ship from the US. Callers pass their seller's
// country; the catalog's own value is only a fallback.
const catalogDoc = (entry, shipsFrom = entry.shipsFrom) => {
  const freeShipping = entry.price >= 75;
  const shippingCost = freeShipping ? 0 : 6.5;
  const platformFee = Math.round(entry.price * PLATFORM_FEE_PERCENT) / 100;
  return {
    title: entry.title,
    description: entry.description,
    price: entry.price,
    originalPrice: entry.originalPrice || entry.price,
    currency: 'USD',
    images: PHOTOS[entry.title] ? [`/img/demo/${PHOTOS[entry.title]}.jpg`] : [],
    category: entry.category,
    brand: entry.brand,
    size: entry.size,
    condition: entry.condition,
    color: entry.color,
    weight: entry.weight,
    weightUnit: 'kg',
    shipping: {
      domestic: true,
      international: true,
      freeShipping,
      shippingCost,
      estimatedDays: '3-5',
      carrier: '',
    },
    shipsFrom,
    paymentBreakdown: {
      sellerEarnings: Math.round(entry.price * (100 - PLATFORM_FEE_PERCENT)) / 100,
      platformFee,
      platformFeePercent: PLATFORM_FEE_PERCENT,
      shippingCost,
      buyerTotal: Math.round((entry.price + shippingCost) * 100) / 100,
    },
    status: 'active',
    sold: false,
    available: true,
    quantity: entry.quantity || 1,
    quantitySold: 0,
    reserved: 0,
    // Engagement is left at zero: manufactured likes/views would be fake
    // social proof on a live marketplace.
    likes: [],
    likesCount: 0,
    views: 0,
    featured: false,
    boost: { active: false, tier: '', fee: 0, priorityScore: 0 },
  };
};

// Only written on INSERT. Re-running the seeder must not push every expiry date
// forward, otherwise it is never a no-op.
const expiryForNewListing = () => new Date(Date.now() + 180 * 24 * 60 * 60 * 1000);

const withDatabase = (uri, name) => {
  // Swap the database path of a mongodb URI without touching credentials or
  // query options. The result is never logged.
  const match = uri.match(/^(mongodb(?:\+srv)?:\/\/[^/]+)(\/[^?]*)?(\?.*)?$/);
  if (!match) throw new Error('MONGO_URI is not a mongodb connection string');
  return `${match[1]}/${name}${match[3] || ''}`;
};

const main = async () => {
  let uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI is not set (server/.env or environment). Aborting.');
    process.exit(1);
  }
  if (TARGET_DB) uri = withDatabase(uri, TARGET_DB);

  await mongoose.connect(uri);
  const { host, name } = mongoose.connection;
  console.log(`target database: ${name} @ ${host}`);
  console.log(`mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);
  console.log('');

  const User = require('../models/User');
  const Listing = require('../models/Listing');

  // ── 1. Demo seller ──────────────────────────────────────────────────────
  let seller = await User.findOne({ email: DEMO_SELLER.email });
  if (!seller) {
    if (APPLY) {
      seller = await User.create({
        ...DEMO_SELLER,
        // Nobody logs in as the demo closet: the password is random and never
        // printed, so the account cannot be hijacked or used to buy.
        password: crypto.randomBytes(32).toString('hex'),
        authProvider: 'email',
        emailVerified: true,
        isVerified: true,
        currency: 'USD',
        language: 'en',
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
      console.log(`created demo seller ${DEMO_SELLER.name} <${DEMO_SELLER.email}>`);
    } else {
      console.log(`would create demo seller ${DEMO_SELLER.name} <${DEMO_SELLER.email}>`);
    }
  } else {
    console.log(`demo seller present: ${DEMO_SELLER.name} <${DEMO_SELLER.email}>`);
  }

  // ── 2. Demo listings (upsert on seller + title) ──────────────────────────
  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const entry of CATALOG) {
    const doc = catalogDoc(entry, seller?.country || DEMO_SELLER.country);
    if (!seller) {
      created += 1;
      continue;
    }
    const existing = await Listing.findOne({ seller: seller._id, title: entry.title }).lean();
    if (!existing) {
      created += 1;
      if (APPLY) {
        await Listing.create({ seller: seller._id, ...doc, expiresAt: expiryForNewListing() });
      }
      continue;
    }
    const differs = Object.entries(doc).some(([key, value]) => {
      const before = existing[key];
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Compare only the fields this script owns: the schema adds defaults
        // to sub-documents (boost.source, shipping.carrier …), and comparing
        // whole objects would make every run look like a change.
        return Object.keys(value).some((sub) => {
          const a = before ? before[sub] : undefined;
          const b = value[sub];
          if (b && typeof b === 'object') return JSON.stringify(a || {}) !== JSON.stringify(b);
          return a === undefined ? b !== null && b !== undefined && b !== '' : String(a) !== String(b ?? '');
        });
      }
      if (Array.isArray(value)) return JSON.stringify(before || []) !== JSON.stringify(value);
      return (before === undefined ? null : before) !== value
        && String(before) !== String(value);
    });
    if (differs) {
      updated += 1;
      if (APPLY) {
        await Listing.updateOne(
          { _id: existing._id },
          { $set: doc },
          { runValidators: true },
        );
      }
    } else {
      unchanged += 1;
    }
  }

  console.log(`demo listings: ${CATALOG.length} total — ${created} to create, ${updated} to refresh, ${unchanged} already current`);

  // ── 3. Retire / restore fixture listings ────────────────────────────────
  if (RETIRE || UNRETIRE) {
    const pool = await Listing.find({}).select('title brand status available').lean();
    const fixtures = pool.filter(isFixtureListing);
    if (RETIRE) {
      const live = fixtures.filter((l) => l.status === 'active' || l.available === true);
      console.log('');
      console.log(`fixture listings matched: ${fixtures.length} (${live.length} currently public)`);
      for (const l of live) {
        console.log(`  retire  ${String(l._id)}  "${l.title}"`);
      }
      if (APPLY && live.length) {
        await Listing.updateMany(
          { _id: { $in: live.map((l) => l._id) } },
          { $set: { status: 'draft', available: false, 'boost.active': false, 'boost.priorityScore': 0 } },
        );
      }
    }
    if (UNRETIRE) {
      const retired = fixtures.filter((l) => l.status === 'draft' && l.available === false);
      console.log('');
      console.log(`retired fixtures that can be restored: ${retired.length}`);
      if (APPLY && retired.length) {
        await Listing.updateMany(
          { _id: { $in: retired.map((l) => l._id) } },
          { $set: { status: 'active', available: true } },
        );
      }
    }
    if (!APPLY) console.log('\nDRY RUN — nothing was written.');
  } else if (!APPLY) {
    console.log('\nDRY RUN — nothing was written. Re-run with --apply to write.');
  }

  console.log('');
  console.log('done.');
  await mongoose.disconnect();
};

if (require.main === module) {
  main().catch(async (err) => {
    console.error('seed-demo-catalog failed:', err.message);
    try { await mongoose.disconnect(); } catch (e) { /* ignore */ }
    process.exit(1);
  });
}

// Exported for tests: the fixture detector is destructive-adjacent (it hides
// listings from the public catalog), so its matching rules are pinned.
module.exports = { isFixtureListing, catalogDoc, CATALOG, DEMO_SELLER, FIXTURE_TITLE_PATTERNS, FIXTURE_BRANDS, PHOTOS };
