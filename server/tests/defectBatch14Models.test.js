/**
 * Defect batch 14 — schema promises the models did not keep.
 *
 * Every case below fails on the model as it stood before the accompanying fix:
 * the schema accepted a document that the rest of the platform can never handle
 * (negative money, a zero-quantity cart line, a 150% discount, a five-thousand
 * character message, a fractional star rating, an email longer than any address
 * that can exist). These are validated without a database so the assertion is
 * about the schema itself, not about one route's checks.
 */
const mongoose = require('mongoose');

const Payout = require('../models/Payout');
const ShippingInsurance = require('../models/ShippingInsurance');
const Auction = require('../models/Auction');
const Return = require('../models/Return');
const Cart = require('../models/Cart');
const PriceHistory = require('../models/PriceHistory');
const Offer = require('../models/Offer');
const User = require('../models/User');
const Message = require('../models/Message');
const Rating = require('../models/Rating');
const Promo = require('../models/Promo');
const PendingUser = require('../models/PendingUser');

const oid = () => new mongoose.Types.ObjectId();
const errorFor = (doc, path) => doc.validateSync()?.errors?.[path];

describe('money fields cannot be negative', () => {
  test('a payout cannot pay the seller a negative amount', () => {
    const payout = new Payout({
      seller: oid(), transaction: oid(), listing: oid(),
      salePrice: 100, commissionAmount: 8, payoutAmount: -92,
    });

    // A negative payoutAmount debits the seller for a sale they made.
    expect(errorFor(payout, 'payoutAmount')).toBeDefined();
  });

  test('a payout cannot record a negative sale price or commission', () => {
    const salePrice = new Payout({
      seller: oid(), transaction: oid(), listing: oid(),
      salePrice: -100, commissionAmount: 8, payoutAmount: 92,
    });
    const commission = new Payout({
      seller: oid(), transaction: oid(), listing: oid(),
      salePrice: 100, commissionAmount: -8, payoutAmount: 92,
    });

    expect(errorFor(salePrice, 'salePrice')).toBeDefined();
    expect(errorFor(commission, 'commissionAmount')).toBeDefined();
  });

  test('insurance cannot be recorded for a negative item value', () => {
    const policy = new ShippingInsurance({
      transaction: oid(), seller: oid(), itemValue: -50, premium: 1,
    });

    expect(errorFor(policy, 'itemValue')).toBeDefined();
  });

  test('an insurance premium cannot be negative', () => {
    const policy = new ShippingInsurance({
      transaction: oid(), seller: oid(), itemValue: 50, premium: -1,
    });

    expect(errorFor(policy, 'premium')).toBeDefined();
  });

  test('a return cannot refund a negative amount', () => {
    const ret = new Return({
      transaction: oid(), buyer: oid(), seller: oid(), listing: oid(),
      reason: 'Changed mind', refundAmount: -20,
    });

    expect(errorFor(ret, 'refundAmount')).toBeDefined();
  });

  test('a price-history point cannot be a negative price', () => {
    const point = new PriceHistory({ listing: oid(), price: -5, newPrice: -5 });
    const previous = new PriceHistory({ listing: oid(), price: 10, oldPrice: -1 });

    expect(errorFor(point, 'price')).toBeDefined();
    expect(errorFor(previous, 'oldPrice')).toBeDefined();
  });

  test('an offer counter cannot be a negative amount', () => {
    const offer = new Offer({
      listing: oid(), buyer: oid(), seller: oid(), amount: 10, counterAmount: -3,
    });
    const history = new Offer({
      listing: oid(),
      buyer: oid(),
      seller: oid(),
      amount: 10,
      counterHistory: [{ amount: -3, counteredBy: 'seller' }],
    });

    expect(errorFor(offer, 'counterAmount')).toBeDefined();
    expect(errorFor(history, 'counterHistory.0.amount')).toBeDefined();
  });
});

describe('counts and bids stay in their valid range', () => {
  test('a cart line cannot hold zero units', () => {
    const cart = new Cart({ user: oid(), items: [{ listing: oid(), quantity: 0 }] });

    // A zero-quantity line renders as a free item and can never be checked out.
    expect(errorFor(cart, 'items.0.quantity')).toBeDefined();
  });

  test('a cart line cannot hold a negative number of units', () => {
    const cart = new Cart({ user: oid(), items: [{ listing: oid(), quantity: -3 }] });

    expect(errorFor(cart, 'items.0.quantity')).toBeDefined();
  });

  test('an auction cannot hold a negative current bid', () => {
    const auction = new Auction({
      listing: oid(), seller: oid(),
      startTime: new Date(), endTime: new Date(Date.now() + 86400000),
      currentBid: -10,
    });

    expect(errorFor(auction, 'currentBid')).toBeDefined();
  });

});

describe('bounded strings and coherent discounts', () => {
  test('a message cannot exceed the platform message limit', () => {
    const message = new Message({
      listing: oid(),
      messages: [{ text: 'x'.repeat(5001) }],
    });
    const atLimit = new Message({
      listing: oid(),
      messages: [{ text: 'x'.repeat(5000) }],
    });

    // The route caps a message at 5000 characters; any other writer (import,
    // script, future endpoint) could store a body no surface can render.
    expect(errorFor(message, 'messages.0.text')).toBeDefined();
    expect(errorFor(atLimit, 'messages.0.text')).toBeUndefined();
  });

  test('an e-mail address longer than the DNS limit is refused', () => {
    const user = new User({
      name: 'Too Long',
      email: `${'a'.repeat(250)}@example.com`,
      password: 'password123',
    });

    expect(errorFor(user, 'email')).toBeDefined();
  });

  test('a percentage discount cannot exceed the order it discounts', () => {
    const over = new Promo({
      code: 'CAP150', seller: oid(), discountType: 'percentage', discountValue: 150,
    });
    const atCap = new Promo({
      code: 'CAP100', seller: oid(), discountType: 'percentage', discountValue: 100,
    });
    const fixed = new Promo({
      code: 'FIXED150', seller: oid(), discountType: 'fixed', discountValue: 150,
    });

    expect(errorFor(over, 'discountValue')).toBeDefined();
    expect(errorFor(atCap, 'discountValue')).toBeUndefined();
    // A fixed amount has no such ceiling: it is capped by the cart, not by 100.
    expect(errorFor(fixed, 'discountValue')).toBeUndefined();
  });
});

describe('identity fields are normalised at the schema', () => {
  test('a pending registration stores the address the same way a user does', () => {
    const pending = new PendingUser({
      name: 'Ada',
      email: '  Ada@Example.COM ',
      password: 'hash',
      verificationToken: 'tok',
      expiresAt: new Date(Date.now() + 60000),
    });

    // User lowercases and trims its e-mail; PendingUser did neither, so
    // 'Ada@Example.com' and 'ada@example.com' could both sit pending and the
    // second verification died on the User unique index.
    expect(pending.email).toBe('ada@example.com');
  });
});
