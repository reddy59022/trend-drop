const {
  isValidMoneyInput,
  isPositiveIntegerQuantity,
  isValidInventoryQuantity,
  isValidAutoReorderPatch,
  isSuspendedRole,
  allocateLineLedger,
} = require('../criticalRules');

describe('critical payment, inventory, and authorization rules', () => {
  describe('payment money validation', () => {
    test.each([
      ['string', '10'],
      ['object', {}],
      ['array', []],
      ['nan', NaN],
      ['infinity', Infinity],
      ['negative', -0.01],
      ['above maximum', 101],
    ])('rejects %s', (_label, value) => {
      expect(isValidMoneyInput(value, 100)).toBe(false);
    });

    test.each([0, 0.01, 100])('accepts finite non-negative value %s within max', (value) => {
      expect(isValidMoneyInput(value, 100)).toBe(true);
    });
  });

  describe('payment quantity validation', () => {
    test.each([undefined, null, '1', {}, [], true, NaN, Infinity, 0, -1, 1.5])(
      'rejects invalid quantity %j',
      (value) => expect(isPositiveIntegerQuantity(value)).toBe(false),
    );

    test.each([1, 2, 1000000])('accepts positive integer quantity %s', (value) => {
      expect(isPositiveIntegerQuantity(value)).toBe(true);
    });
  });

  describe('inventory quantity validation', () => {
    test.each([NaN, Infinity, -1, 1000001, '4', null, undefined])(
      'rejects invalid inventory quantity %j',
      (value) => expect(isValidInventoryQuantity(value)).toBe(false),
    );

    test.each([0, 1, 1000000])('accepts bounded inventory quantity %s', (value) => {
      expect(isValidInventoryQuantity(value)).toBe(true);
    });
  });

  describe('inventory auto-reorder patch validation', () => {
    test.each([
      { enabled: 'yes' },
      { enabled: 1 },
      { quantity: 'five' },
      { quantity: NaN },
      { quantity: Infinity },
      { supplier: 123 },
      { supplier: {} },
    ])('rejects %j', (patch) => {
      expect(isValidAutoReorderPatch(patch)).toBe(false);
    });

    test.each([
      {},
      { enabled: true },
      { enabled: false, quantity: 0, supplier: null },
      { quantity: 5, supplier: 'Acme' },
    ])('accepts %j', (patch) => {
      expect(isValidAutoReorderPatch(patch)).toBe(true);
    });
  });

  describe('authorization role validation', () => {
    test('only suspended role is blocked', () => {
      expect(isSuspendedRole('suspended')).toBe(true);
      expect(isSuspendedRole('user')).toBe(false);
      expect(isSuspendedRole('admin')).toBe(false);
      expect(isSuspendedRole(undefined)).toBe(false);
      expect(isSuspendedRole(null)).toBe(false);
    });
  });

  describe('per-line ledger allocation', () => {
    test('splits the subtotal into fee, boost and seller credit', () => {
      expect(allocateLineLedger({ discountedSubtotal: 10, platformFee: 0.8, boostFee: 0 }))
        .toEqual({ platformFee: 0.8, boostFee: 0, sellerEarnings: 9.2 });
      expect(allocateLineLedger({ discountedSubtotal: 10, platformFee: 0.8, boostFee: 1.5 }))
        .toEqual({ platformFee: 0.8, boostFee: 1.5, sellerEarnings: 7.7 });
      expect(allocateLineLedger({ discountedSubtotal: 123.45, platformFee: 9.88, boostFee: 2.47 }))
        .toEqual({ platformFee: 9.88, boostFee: 2.47, sellerEarnings: 111.1 });
    });

    test('caps the fee at the line and the boost at what the fee leaves', () => {
      expect(allocateLineLedger({ discountedSubtotal: 1, platformFee: 0.5, boostFee: 0.9 }))
        .toEqual({ platformFee: 0.5, boostFee: 0.5, sellerEarnings: 0 });
      expect(allocateLineLedger({ discountedSubtotal: 0.5, platformFee: 5, boostFee: 5 }))
        .toEqual({ platformFee: 0.5, boostFee: 0, sellerEarnings: 0 });
      expect(allocateLineLedger({ discountedSubtotal: 0.4, platformFee: 0.5 }))
        .toEqual({ platformFee: 0.4, boostFee: 0, sellerEarnings: 0 });
    });

    test('never produces a negative leg', () => {
      expect(allocateLineLedger({ discountedSubtotal: 10, platformFee: -1, boostFee: -1 }))
        .toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 10 });
      expect(allocateLineLedger({ discountedSubtotal: -10, platformFee: 1, boostFee: 1 }))
        .toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0 });
    });

    test('treats missing and non-numeric input as zero', () => {
      expect(allocateLineLedger({})).toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0 });
      expect(allocateLineLedger({ discountedSubtotal: NaN, platformFee: NaN, boostFee: NaN }))
        .toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0 });
      expect(allocateLineLedger({ discountedSubtotal: 'abc', platformFee: 'abc', boostFee: 'abc' }))
        .toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0 });
    });

    test('accepts numeric strings and keeps every leg on the cent grid', () => {
      expect(allocateLineLedger({ discountedSubtotal: '10', platformFee: '0.8', boostFee: '1.5' }))
        .toEqual({ platformFee: 0.8, boostFee: 1.5, sellerEarnings: 7.7 });
      const legs = allocateLineLedger({ discountedSubtotal: 0.1 + 0.2, platformFee: 0 });
      expect(legs).toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0.3 });
      expect(Math.round((legs.sellerEarnings + legs.platformFee + legs.boostFee) * 100)).toBe(30);
    });
  });
});
