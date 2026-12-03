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

/**
 * Price summary the viewer is allowed to receive.
 *
 * `totals` is the buyer's checkout: every seller's lines plus the whole order's
 * shipping, protection and discounts. Once a seller's payload only carries
 * their own items, showing the order-wide totals left one $40 line sitting
 * under the buyer's $126 "Total Paid". For a seller the summary is therefore
 * rebuilt from what they actually sold:
 *
 *   subtotal  → their own item lines (price × quantity), the same rows the page lists
 *   shipping  → the shipping buyer paid on their own parcel(s)
 *   protection / discounts → the order's amounts allocated by subtotal share
 *   total     → subtotal + shipping + protection − discounts
 *
 * Allocation by subtotal share keeps the seller summaries adding up to exactly
 * what the buyer paid, and the buyer's own totals are returned untouched.
 */
function scopeOrderTotalsForViewer(order, role, userId) {
  const totals = (order && order.totals) || {};
  if (role !== 'seller') return totals;

  const viewerId = String(userId || '');
  const ownItems = scopeOrderItemsForViewer(order, role, viewerId);
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const lineTotal = (item) => round2((Number(item && item.price) || 0) * (Number(item && item.quantity) || 1));

  const ownSubtotal = round2(ownItems.reduce((sum, item) => sum + lineTotal(item), 0));
  const orderSubtotal = round2(((order && order.items) || []).reduce((sum, item) => sum + lineTotal(item), 0));
  const share = orderSubtotal > 0 ? ownSubtotal / orderSubtotal : 0;

  const ownShipping = round2(scopeOrderShipmentsForViewer(order, role, viewerId)
    .reduce((sum, shipment) => sum + (Number(shipment && shipment.shippingCost) || 0), 0));

  const protectionFees = round2((Number(totals.protectionFees) || 0) * share);
  const discounts = round2((Number(totals.discounts) || 0) * share);

  return {
    ...totals,
    subtotal: ownSubtotal,
    shipping: ownShipping,
    protectionFees,
    discounts,
    total: round2(ownSubtotal + ownShipping + protectionFees - discounts),
  };
}

module.exports = { scopeOrderItemsForViewer, scopeOrderShipmentsForViewer, scopeOrderTotalsForViewer };
