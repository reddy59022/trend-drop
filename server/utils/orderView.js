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

module.exports = { scopeOrderItemsForViewer, scopeOrderShipmentsForViewer };
