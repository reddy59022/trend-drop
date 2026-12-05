// Viewer scoping for consolidated Order payloads.
//
// One Order spans every seller in a single buyer checkout, and each parcel
// belongs to exactly one seller (one seller + ship-from origin). The parcel
// also carries that seller's return-parcel mirror: return status, return
// tracking number, return carrier and the return scan history.
//
// Serving the whole `shipments` array meant a seller received other sellers'
// parcels — their tracking numbers, delivery timestamps and return tracking
// history — even though the client only rendered its own. Scoping here makes
// the guarantee structural instead of a rendering detail: a seller response
// never contains another seller's parcel at all.
//
// Same rule for `items`: an item line names the listing, its price and the
// transaction of the seller who fulfilled it. The buyer owns the whole order,
// so buyer responses keep every line. That is also why the return status stays
// identical for buyer and seller: both see the same mirrored fields, the seller
// only for their own parcels and their own lines.

const ownerIdOf = (value) => {
  if (!value) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
};

/**
 * Line items the viewer is allowed to receive.
 *
 * Each order item carries the listing (title, images, price), the seller that
 * fulfilled it and the embedded transaction of THAT seller's sale. Serving the
 * whole `items` array told one seller what the other seller on the same order
 * sold, at what price, and handed over the other seller's transaction document.
 * Sellers now receive only their own lines; the buyer keeps the whole order.
 *
 * @param {object} order  Order document or plain object (populated or raw)
 * @param {'buyer'|'seller'} role  Viewer role on this order
 * @param {string|object} userId  Viewer id
 * @returns {Array} items visible to the viewer
 */
function scopeOrderItemsForViewer(order, role, userId) {
  const items = (order && order.items) || [];
  if (role !== 'seller') return items;
  const viewerId = String(userId || '');
  if (!viewerId) return [];
  return items.filter((item) => ownerIdOf(item && item.seller) === viewerId);
}

/**
 * Parcels the viewer is allowed to receive.
 *
 * @param {object} order  Order document or plain object (populated or raw)
 * @param {'buyer'|'seller'} role  Viewer role on this order
 * @param {string|object} userId  Viewer id
 * @returns {Array} shipments visible to the viewer
 */
function scopeOrderShipmentsForViewer(order, role, userId) {
  const shipments = (order && order.shipments) || [];
  if (role !== 'seller') return shipments;
  const viewerId = String(userId || '');
  if (!viewerId) return [];
  return shipments.filter((shipment) => ownerIdOf(shipment && shipment.seller) === viewerId);
}

const centsOf = (value) => Math.round((Number(value) || 0) * 100);

/**
 * Split `totalCents` across `weights` into whole cents that add up to exactly
 * `totalCents` (largest-remainder method).
 *
 * Independent per-seller rounding does not conserve money: three equal shares
 * of a $1.00 fee each round to $0.33 and the seller summaries end up a cent
 * short of what the buyer paid. Flooring every share and handing the leftover
 * cents to the largest fractional remainders fixes both directions, and is
 * deterministic, so every viewer sees the same split for the same order.
 */
function allocateCents(totalCents, weights) {
  const total = Math.round(Number(totalCents) || 0);
  const count = weights.length;
  if (count === 0) return [];

  const sumWeights = weights.reduce((sum, weight) => sum + weight, 0);
  if (sumWeights <= 0) {
    // Nothing to weight by (e.g. all-free items): spread evenly, leftover
    // cents going to the first buckets in order.
    const base = Math.floor(total / count);
    const parts = weights.map(() => base);
    let remainder = total - base * count;
    for (let i = 0; remainder > 0; i = (i + 1) % count, remainder -= 1) parts[i] += 1;
    return parts;
  }

  const exact = weights.map((weight) => (total * weight) / sumWeights);
  const parts = exact.map((value) => Math.floor(value));
  let remainder = total - parts.reduce((sum, value) => sum + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value), weight: weights[index] }))
    .sort((a, b) => (b.fraction - a.fraction) || (b.weight - a.weight) || (a.index - b.index));
  for (let i = 0; remainder > 0; i = (i + 1) % byRemainder.length, remainder -= 1) {
    parts[byRemainder[i].index] += 1;
  }
  return parts;
}

/**
 * Price summary the viewer is allowed to receive.
 *
 * `totals` is the buyer's checkout: every seller's lines plus the whole order's
 * shipping, protection and discounts. Once a seller's payload only carries
 * their own items, showing the order-wide totals left one $40 line sitting
 * under the buyer's $126 "Total Paid". For a seller the summary is therefore
 * rebuilt from what they actually sold:
 *
 *   subtotal  → the order subtotal allocated across the item lines
 *   shipping  → the order shipping allocated across the parcels
 *   protection / discounts → the order's amounts allocated across the item lines
 *   total     → subtotal + shipping + protection − discounts
 *
 * Every amount is allocated in whole cents with `allocateCents`, so the seller
 * summaries add up to exactly what the buyer paid however odd the amounts are.
 * The buyer's own totals are returned untouched.
 */
function scopeOrderTotalsForViewer(order, role, userId) {
  const totals = (order && order.totals) || {};
  if (role !== 'seller') return totals;

  const viewerId = String(userId || '');
  const items = (order && order.items) || [];
  const shipments = (order && order.shipments) || [];

  // Line-based amounts follow the item lines; an order with no lines left
  // (all refunded) falls back to the parcels so the money still lands.
  const lineBuckets = items.length ? items : shipments;
  const lineWeights = lineBuckets.map((entity) => (items.length
    ? centsOf((Number(entity.price) || 0) * (Number(entity.quantity) || 1))
    : centsOf(entity && entity.shippingCost)));
  const lineOwners = lineBuckets.map((entity) => ownerIdOf(entity && entity.seller));
  const parcelWeights = shipments.map((shipment) => centsOf(shipment && shipment.shippingCost));
  const parcelOwners = shipments.map((shipment) => ownerIdOf(shipment && shipment.seller));

  // Legacy orders may carry no totals: derive the base from the rows instead.
  const declared = (key, fallback) => (typeof totals[key] === 'number' ? centsOf(totals[key]) : fallback);
  const sumOf = (values) => values.reduce((sum, value) => sum + value, 0);

  const subtotalParts = allocateCents(declared('subtotal', sumOf(lineWeights)), lineWeights);
  const protectionParts = allocateCents(declared('protectionFees', 0), lineWeights);
  const discountParts = allocateCents(declared('discounts', 0), lineWeights);
  const shippingParts = allocateCents(declared('shipping', sumOf(parcelWeights)), parcelWeights);

  const forViewer = (parts, owners) => parts
    .reduce((sum, share, index) => (owners[index] === viewerId ? sum + share : sum), 0);

  const subtotal = forViewer(subtotalParts, lineOwners);
  const shipping = forViewer(shippingParts, parcelOwners);
  const protectionFees = forViewer(protectionParts, lineOwners);
  const discounts = forViewer(discountParts, lineOwners);

  return {
    ...totals,
    subtotal: subtotal / 100,
    shipping: shipping / 100,
    protectionFees: protectionFees / 100,
    discounts: discounts / 100,
    total: (subtotal + shipping + protectionFees - discounts) / 100,
  };
}

/**
 * Payment state the viewer is allowed to receive.
 *
 * `payment.totalHeld` is what the buyer's card was captured for: the WHOLE
 * order, in the card-charge currency (USD). A seller fulfilled part of that
 * order, so they receive their own share of THAT figure — proportional to the
 * market-currency value of their lines — instead of the checkout total. The
 * share is allocated from the held amount itself, so amount and currency always
 * describe the same money even on a legacy order whose payment was recorded in
 * the market currency. The provider's payment-intent reference belongs to the
 * buyer and never reaches a seller payload.
 */
function scopeOrderPaymentForViewer(order, role, userId, scopedTotals) {
  const payment = (order && order.payment) || {};
  if (role !== 'seller') return payment;

  const { paymentIntentId, ...rest } = payment;
  const totals = scopedTotals || scopeOrderTotalsForViewer(order, role, userId);
  const orderTotals = (order && order.totals) || {};
  const orderTotalCents = centsOf(orderTotals.total);
  const shareLocalCents = centsOf(totals.total);
  // A share cannot exist without an order total to take it from; answering 0 is
  // honest, whereas charging the seller the whole hold would not be.
  const ratio = orderTotalCents > 0 ? Math.min(shareLocalCents, orderTotalCents) / orderTotalCents : 0;
  const shareOfHeld = (amount) => Math.round(centsOf(amount) * ratio) / 100;

  return {
    ...rest,
    totalHeld: shareOfHeld(payment.totalHeld),
    refundAmount: shareOfHeld(payment.refundAmount),
  };
}

/**
 * Cancellation audit trail the viewer is allowed to receive.
 *
 * `order.cancellation.refundAmount` accumulates every refund on the order, so a
 * seller would read the other sellers' refunded amounts from it. The seller's
 * own refund is visible on their transaction and their parcel; the order-wide
 * audit stays a buyer fact.
 */
function scopeOrderCancellationForViewer(order, role) {
  if (role === 'seller') return undefined;
  return order && order.cancellation;
}

/**
 * Buyer identity the viewer is allowed to receive.
 *
 * A seller genuinely needs the buyer's NAME — it is the counterparty on every
 * seller sale view (Transactions shows "Buyer: <name>") and it is who the parcel
 * is addressed to. Nothing in the seller product reads the buyer's email or
 * avatar: no seller screen renders them, no label reads them from an API
 * payload (label generation reads the document server-side), and no payout flow
 * touches them. Both are therefore stripped from seller payloads. The buyer's
 * own view keeps them.
 */
const SELLER_ONLY_HIDDEN_BUYER_FIELDS = ['email', 'avatar'];

function scopeOrderBuyerForViewer(order, role) {
  const buyer = order && order.buyer;
  if (role !== 'seller' || !buyer || typeof buyer !== 'object') return buyer;
  const scoped = { ...buyer };
  for (const field of SELLER_ONLY_HIDDEN_BUYER_FIELDS) delete scoped[field];
  return scoped;
}

/**
 * Seller membership the viewer is allowed to receive.
 *
 * The seller list exists so the client can tell whether the viewer is a seller
 * on this order. A seller only needs their OWN membership entry: no seller
 * screen shows the other sellers' names, and their ids are not needed to render
 * or act on anything (the parcels and line items they own are already scoped).
 * The buyer keeps the full list, because a buyer needs to know who fulfilled
 * their order.
 */
function scopeOrderSellersForViewer(order, role, userId) {
  const sellers = (order && order.sellers) || [];
  if (role !== 'seller') return sellers;
  const viewerId = String(userId || '');
  return sellers.filter((seller) => ownerIdOf(seller) === viewerId);
}

/**
 * Delivery address the viewer is allowed to receive.
 *
 * A seller must ship the parcel, so the street address, city, region, postal
 * code and country are genuinely needed and stay. The buyer's phone number is
 * not: the platform buys the carrier label (so the number the courier needs is
 * already on it), the seller hands over a labelled parcel, and no seller screen
 * requires it. It is withheld from sellers; the buyer's own order keeps it.
 */
function scopeOrderShippingAddressForViewer(order, role) {
  const address = order && order.shippingAddress;
  if (role !== 'seller' || !address || typeof address !== 'object') return address;
  const { phone, ...rest } = address;
  return rest;
}

/**
 * Order confirmation metadata (when the buyer was notified and how). It is
 * buyer-facing bookkeeping; no seller screen reads it, so sellers do not get it.
 */
function scopeOrderConfirmationForViewer(order, role) {
  if (role === 'seller') return undefined;
  return order && order.confirmation;
}

/**
 * The complete set of viewer-scoped overrides for an order payload.
 *
 * Every seller-reachable order endpoint spreads these over the raw document, so
 * list, detail and ship responses can never drift into exposing one field in one
 * route and scoping it in another.
 */
function orderFieldsForViewer(order, role, userId) {
  const totals = scopeOrderTotalsForViewer(order, role, userId);
  return {
    items: scopeOrderItemsForViewer(order, role, userId),
    shipments: scopeOrderShipmentsForViewer(order, role, userId),
    totals,
    payment: scopeOrderPaymentForViewer(order, role, userId, totals),
    cancellation: scopeOrderCancellationForViewer(order, role),
    buyer: scopeOrderBuyerForViewer(order, role),
    sellers: scopeOrderSellersForViewer(order, role, userId),
    shippingAddress: scopeOrderShippingAddressForViewer(order, role),
    confirmation: scopeOrderConfirmationForViewer(order, role),
    totalAmount: typeof totals.total === 'number' ? totals.total : 0,
  };
}

module.exports = {
  scopeOrderItemsForViewer,
  scopeOrderShipmentsForViewer,
  scopeOrderTotalsForViewer,
  scopeOrderPaymentForViewer,
  scopeOrderCancellationForViewer,
  scopeOrderBuyerForViewer,
  scopeOrderSellersForViewer,
  scopeOrderShippingAddressForViewer,
  scopeOrderConfirmationForViewer,
  orderFieldsForViewer,
};
