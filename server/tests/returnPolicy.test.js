/**
 * Return policy unit contract.
 *
 * Every surface that lists, creates, approves or settles a return must agree on
 * these answers, so they are pinned here independently of HTTP.
 */
const {
  PLATFORM_WINDOW_DAYS,
  EU_WITHDRAWAL_WINDOW_DAYS,
  responsibilityFor,
  returnWindowDaysFor,
  deliveryFor,
  evaluateReturnItem,
  refundFor,
  returnDeadline,
} = require('../services/returnPolicy');

const DAY = 24 * 60 * 60 * 1000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY);

describe('return policy — reasons', () => {
  test('seller-fault reasons put the return cost on the seller', () => {
    for (const reason of [
      'Item not as described', 'Defective', 'Wrong item received',
      'Item damaged in shipping', 'Late delivery',
    ]) {
      expect(responsibilityFor(reason)).toBe('seller');
    }
  });

  test('buyer remorse and unknown reasons are classified, never left blank', () => {
    expect(responsibilityFor('Changed mind')).toBe('buyer');
    expect(responsibilityFor('Something else entirely')).toBe('seller');
  });
});

describe('return policy — window', () => {
  test('platform policy is 3 days, EU/EEA and UK get the 14-day statutory window', () => {
    expect(PLATFORM_WINDOW_DAYS).toBe(3);
    expect(EU_WITHDRAWAL_WINDOW_DAYS).toBe(14);
    expect(returnWindowDaysFor({ transaction: { shippingAddress: { country: 'US' } } })).toBe(3);
    expect(returnWindowDaysFor({ transaction: { shippingAddress: { country: 'IT' } } })).toBe(14);
    expect(returnWindowDaysFor({ transaction: { shippingAddress: { country: 'gb' } } })).toBe(14);
    // Delivery address on the order wins when the item row has none.
    expect(returnWindowDaysFor({ order: { shippingAddress: { country: 'DE' } } })).toBe(14);
  });
});

describe('return policy — delivery evidence', () => {
  const transaction = { _id: 't1', status: 'delivered', updatedAt: iso(1) };

  test('carrier timestamp, then buyer confirmation, then the parcel, then the status write', () => {
    // One Date per source: two `iso()` calls can differ by a millisecond.
    const carrierAt = iso(2);
    const confirmedAt = iso(3);
    const parcelAt = iso(4);

    expect(deliveryFor({
      transaction: { ...transaction, shipping: { actualDelivery: carrierAt } },
    })).toEqual({ at: carrierAt, basis: 'carrier' });

    expect(deliveryFor({
      transaction: { ...transaction, buyerConfirmed: { confirmedAt } },
    })).toEqual({ at: confirmedAt, basis: 'buyer_confirmation' });

    expect(deliveryFor({
      transaction: { ...transaction, shipping: {} },
      shipment: { status: 'delivered', deliveredAt: parcelAt },
    })).toEqual({ at: parcelAt, basis: 'parcel' });

    const fromStatus = deliveryFor({ transaction });
    // The status basis must be EXACTLY the order's status-write time, not a
    // wall-clock approximation: a timing window here only measured how busy the
    // machine was and failed under parallel test load.
    expect(fromStatus).toEqual({ at: transaction.updatedAt, basis: 'status' });
  });

  test('a purchase date is never treated as a delivery date', () => {
    const undelivered = {
      _id: 't2', status: 'shipped', createdAt: iso(30), updatedAt: iso(20), shipping: {},
    };
    expect(deliveryFor({ transaction: undelivered })).toEqual({ at: null, basis: 'none' });
    const verdict = evaluateReturnItem({ transaction: undelivered });
    expect(verdict.eligible).toBe(false);
    expect(verdict.code).toBe('not_delivered');
  });
});

describe('return policy — item verdict', () => {
  const listing = { condition: 'New with tags' };

  test('a delivered item inside the window is offered with its remaining days', () => {
    const verdict = evaluateReturnItem({
      transaction: { _id: 't1', status: 'delivered', shipping: { actualDelivery: iso(1) } },
      listing,
    });
    expect(verdict.eligible).toBe(true);
    expect(verdict.windowDays).toBe(3);
    expect(verdict.daysRemaining).toBe(2);
    expect(verdict.windowEnds.getTime()).toBe(verdict.deliveredAt.getTime() + 3 * DAY);
  });

  test('the deadline is delivery + the destination window', () => {
    const transaction = { shipping: { actualDelivery: iso(1) }, shippingAddress: { country: 'FR' } };
    const deliveredAt = new Date(transaction.shipping.actualDelivery);
    expect(returnDeadline({ transaction }).getTime()).toBe(deliveredAt.getTime() + 14 * DAY);
  });

  test('already requested, denied and non-returnable items say why', () => {
    const base = {
      transaction: { _id: 't1', status: 'delivered', shipping: { actualDelivery: iso(1) } },
      listing,
    };
    expect(evaluateReturnItem({ ...base, existingReturn: { status: 'pending' } }).code)
      .toBe('already_requested');
    expect(evaluateReturnItem({ ...base, existingReturn: { status: 'denied' } }).code)
      .toBe('return_denied');
    expect(evaluateReturnItem({ ...base, listing: { condition: 'Poor' } }).code)
      .toBe('non_returnable_condition');
  });
});

describe('return policy — money', () => {
  test('seller-fault refunds the whole payment and the seller funds the label', () => {
    expect(refundFor({ responsibility: 'seller', totalPaid: 48.04, itemPrice: 40, labelCost: 8 }))
      .toEqual({
        responsibility: 'seller',
        refundAmount: 48.04,
        paysReturnLabel: 'seller',
        labelDeductedFromRefund: false,
      });
  });

  test('buyer remorse refunds the item price minus the prepaid label', () => {
    expect(refundFor({ responsibility: 'buyer', totalPaid: 48.04, itemPrice: 40, labelCost: 7.25 }))
      .toEqual({
        responsibility: 'buyer',
        refundAmount: 32.75,
        paysReturnLabel: 'buyer',
        labelDeductedFromRefund: true,
      });
    // A label dearer than the item never turns into a negative refund.
    expect(refundFor({ responsibility: 'buyer', itemPrice: 5, labelCost: 9 }).refundAmount).toBe(0);
  });
});
