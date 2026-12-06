/**
 * Defect batch 12 — client utility helpers.
 *
 * Both tests were written first and failed: the payload guard did not exist
 * and the buyer line kept binary float noise. The fixes are in
 * utils/payload.js and services/revenueRules.js.
 */

import { listFrom } from './utils/payload';
import { calculateBuyerLine } from './services/revenueRules';

describe('D12.1 a list payload is only trusted when it is really a list', () => {
  test('a bare array is used as-is', () => {
    // Defect: pages wrote `res.data.x || []`, which keeps a truthy object and
    // crashes the next `.map`. Every collection now goes through listFrom.
    expect(listFrom([1, 2])).toEqual([1, 2]);
  });

  test('a documented wrapper key is unwrapped', () => {
    expect(listFrom({ trends: [1] }, ['trends'])).toEqual([1]);
    expect(listFrom({ items: [2] }, ['items', 'trends'])).toEqual([2]);
  });

  test('a malformed body yields an empty list instead of an object', () => {
    expect(listFrom(undefined)).toEqual([]);
    expect(listFrom(null)).toEqual([]);
    expect(listFrom({ listings: {} }, ['listings'])).toEqual([]);
    expect(listFrom('not-a-list')).toEqual([]);
    expect(listFrom({ total: 0 })).toEqual([]);
  });
});

describe('D12.2 a buyer line rounds each money field onto the cent grid', () => {
  test('0.10 x 3 is 0.30, not 0.30000000000000004', () => {
    // Defect: itemPrice and protectionFee were multiplied without rounding, so
    // the per-line values handed to the cart summary carried binary float
    // noise while `total` (rounded) did not — the rows stopped adding up to
    // the total they were displayed under.
    const line = calculateBuyerLine(
      { buyer: { itemPrice: 0.1, shippingCost: 0, buyerProtectionFee: 0.1 } },
      3,
    );
    expect(line.itemPrice).toBe(0.3);
    expect(line.protectionFee).toBe(0.3);
    expect(line.total).toBe(0.6);
  });
});
