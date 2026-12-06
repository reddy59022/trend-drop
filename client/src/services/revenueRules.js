// Money arrives from forms, JSON and query strings; a single unparseable value
// used to turn every derived total into NaN. Non-finite input is zero here.
const toNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

export const roundMoney = (value) => Math.round(toNumber(value) * 100) / 100;

export const normalizeQuantity = (value) => (
  Number.isInteger(value) && value > 0 ? value : 1
);

export const calculateBuyerLine = (breakdown, quantity = 1) => {
  const qty = normalizeQuantity(quantity);
  const buyer = breakdown?.buyer || {};
  const itemPrice = Number(buyer.itemPrice) || 0;
  const shippingCost = Number(buyer.shippingCost) || 0;
  const protectionFee = Number(buyer.buyerProtectionFee) || 0;
  // Each field is rounded onto the cent grid: `0.1 * 3` is 0.30000000000000004,
  // and the per-line rows then no longer added up to the rounded total shown
  // directly under them.
  return {
    itemPrice: roundMoney(itemPrice * qty),
    shippingCost,
    protectionFee: roundMoney(protectionFee * qty),
    total: roundMoney(itemPrice * qty + shippingCost + protectionFee * qty),
  };
};

export const calculateSellerNet = (itemPrice, platformFee, boostFee = 0) => (
  roundMoney(Math.max(0, toNumber(itemPrice) - toNumber(platformFee) - toNumber(boostFee)))
);

export const calculateBuyerTotal = (itemPrice, shippingCost, protectionFee, discount = 0) => (
  roundMoney(Math.max(0, toNumber(itemPrice) + toNumber(shippingCost) + toNumber(protectionFee) - toNumber(discount)))
);

export const calculatePlatformNet = (platformFee, protectionFee, providerFee) => (
  roundMoney(toNumber(platformFee) + toNumber(protectionFee) - toNumber(providerFee))
);

export const reconcileItemLedger = ({
  itemPrice,
  shippingCost = 0,
  buyerProtectionFee = 0,
  platformFee = 0,
  boostFee = 0,
  providerFee = 0,
  discount = 0,
}) => {
  const discountedItem = roundMoney(Math.max(0, toNumber(itemPrice) - toNumber(discount)));
  const customerCharge = calculateBuyerTotal(discountedItem, shippingCost, buyerProtectionFee);
  const sellerEarnings = calculateSellerNet(discountedItem, platformFee, boostFee);
  const platformGross = roundMoney(toNumber(platformFee) + toNumber(buyerProtectionFee));
  const platformNet = calculatePlatformNet(platformFee, buyerProtectionFee, providerFee);
  return {
    discountedItem,
    customerCharge,
    sellerEarnings,
    platformGross,
    platformNet,
    itemLedger: roundMoney(sellerEarnings + toNumber(platformFee) + toNumber(boostFee)),
  };
};

export const calculateRefundSettlement = ({ totalPaid, sellerEarnings, inventoryQuantity = 1 }) => ({
  buyerRefund: roundMoney(Math.max(0, toNumber(totalPaid))),
  sellerClawback: roundMoney(Math.max(0, toNumber(sellerEarnings))),
  restoredQuantity: Number.isInteger(inventoryQuantity) && inventoryQuantity > 0 ? inventoryQuantity : 1,
});

export const calculateDiscountedSellerNet = (itemPrice, platformFeePercent, discount = 0) => {
  const discountedSubtotal = roundMoney(Math.max(0, toNumber(itemPrice) - toNumber(discount)));
  const platformFee = roundMoney(discountedSubtotal * (toNumber(platformFeePercent) / 100));
  return {
    discountedSubtotal,
    platformFee,
    sellerEarnings: calculateSellerNet(discountedSubtotal, platformFee),
  };
};
