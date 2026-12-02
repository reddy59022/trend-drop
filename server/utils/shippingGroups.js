/**
 * Checkout shipping groups.
 *
 * A parcel is defined by the seller's ship-from origin, not by the number of
 * listing lines. Every line from the same seller at the same origin shares one
 * combined-weight quote and one carrier label; each line still keeps its own
 * Transaction for fees, payouts and returns.
 */

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const { calculateShipping } = require('../config/shipping');
const { toUsdAmount, convertPrice } = require('../config/currencies');

const normalizeOrigin = (line) => {
  const raw = line.shipFrom ?? line.sellerCountry ?? 'US';
  return String(raw || 'US').trim().toUpperCase() || 'US';
};

const lineSellerId = (line) => String(
  line.sellerId || line.seller?._id || line.seller || '',
);

/**
 * Group quote inputs in first-seen order.
 * Each line supplies:
 *   sellerId, shipFrom (country), toCountry, currency, weightKg,
 *   itemSubtotal, freeShipping, ref
 */
const buildShippingGroups = (lines = []) => {
  const groups = new Map();
  for (const line of lines) {
    const sellerId = lineSellerId(line);
    const shipFrom = normalizeOrigin(line);
    const key = `${sellerId}::${shipFrom}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        sellerId,
        shipFrom,
        toCountry: line.toCountry || 'US',
        currency: line.currency || 'USD',
        weightKg: 0,
        itemSubtotal: 0,
        freeShipping: true,
        exchangeRate: Number(line.exchangeRate) || 1,
        insuranceValue: 0,
        itemSubtotalUsd: 0,
        insuranceValueUsd: 0,
        currencies: new Set(),
        lines: [],
      });
    }
    const group = groups.get(key);
    const currency = line.currency || 'USD';
    const insuranceValue = Number(line.insuranceValue ?? line.unitPrice) || 0;
    group.weightKg = Math.round((group.weightKg + (Number(line.weightKg) || 0)) * 1000) / 1000;
    group.itemSubtotal = round2(group.itemSubtotal + (Number(line.itemSubtotal) || 0));
    group.insuranceValue = round2(group.insuranceValue + insuranceValue);
    group.itemSubtotalUsd = round2(group.itemSubtotalUsd + toUsdAmount(Number(line.itemSubtotal) || 0, currency));
    group.insuranceValueUsd = round2(group.insuranceValueUsd + toUsdAmount(insuranceValue, currency));
    group.currencies.add(currency);
    group.freeShipping = group.freeShipping && Boolean(line.freeShipping);
    group.lines.push(line);
  }
  return [...groups.values()];
};

/**
 * Apply one group quote to every line and put the charge on exactly one line.
 * The holder is deterministic (first line in the group), so authorization and
 * capture produce identical cents no matter how the request is ordered.
 */
const applyGroupShipping = (group, shippingCost) => {
  const charge = Math.max(0, round2(shippingCost));
  group.lines.forEach((line, index) => {
    const target = line.ref || line;
    const protectionTotal = Number(
      target.protectionTotal ?? target.breakdown?.buyer?.buyerProtectionFee ?? 0,
    );
    target.shippingGroupKey = group.key;
    target.shippingGroupWeightKg = group.weightKg;
    target.shippingGroupItemSubtotal = group.itemSubtotal;
    target.shippingGroupShippingCost = charge;
    target.shippingGroupQuote = group.quote ? { ...group.quote, amount: charge } : null;
    target.isShippingGroupLead = index === 0;
    target.shippingCostTotal = index === 0 ? charge : 0;
    target.totalPaidTotal = round2(
      (Number(target.itemSubtotal) || 0) + target.shippingCostTotal + protectionTotal,
    );
    if (target.breakdown?.buyer) {
      target.breakdown.buyer.shippingCost = target.shippingCostTotal;
      target.breakdown.buyer.totalPaid = round2(
        (Number(target.breakdown.buyer.itemPrice) || 0)
          + target.shippingCostTotal
          + (Number(target.breakdown.buyer.buyerProtectionFee) || 0),
      );
    }
    if (target.breakdown?.platform) {
      target.breakdown.platform.shippingRevenue = target.shippingCostTotal;
    }
  });
  group.shippingCost = charge;
  return group;
};

/**
 * Quote a group through the same breakdown calculator used by checkout.
 * The caller supplies the calculator to keep this module free of payment
 * configuration imports.
 */
const quoteShippingGroup = (group) => {
  if (group.freeShipping) return 0;
  const mixedCurrency = group.currencies.size > 1;
  // A single-currency group keeps the existing local-currency quote. A mixed
  // group cannot sum 92 EUR and 15,000 JPY at face value: price the parcel in
  // USD, then express the one charge in the lead line's currency so the
  // authorization and the receipt convert back to the same USD amount.
  const subtotal = mixedCurrency ? group.itemSubtotalUsd : group.itemSubtotal;
  const base = calculateShipping(group.shipFrom, group.toCountry, group.weightKg, subtotal);
  if (base.freeShipping) return 0;
  const groupInsurance = round2(subtotal * 0.02);
  const lineInsurance = groupLineInsurance(group);
  const cost = round2(Math.max(0, base.cost - groupInsurance) + lineInsurance);
  if (!mixedCurrency) return cost;
  return convertPrice(cost, group.lines[0]?.currency || 'USD');
};

/** The group subtotal used for free-shipping thresholds and carrier quotes. */
const groupQuoteSubtotal = (group) => (
  group.currencies.size > 1 ? group.itemSubtotalUsd : group.itemSubtotal
);

/**
 * Existing insurance rule: 2% of each line's declared/unit value. This stays
 * per line even when one carrier label covers the whole parcel, so combining
 * items never doubles the insurance a buyer pays for quantity.
 */
const groupLineInsurance = (group) => {
  if (group.currencies.size > 1) return round2(group.insuranceValueUsd * 0.02);
  return group.lines.reduce((sum, line) => (
    sum + round2((Number(line.insuranceValue ?? line.unitPrice) || 0) * 0.02)
  ), 0);
};

module.exports = {
  buildShippingGroups,
  applyGroupShipping,
  quoteShippingGroup,
  groupQuoteSubtotal,
  groupLineInsurance,
  normalizeOrigin,
  round2,
};
