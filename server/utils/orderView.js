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
// The buyer owns the whole order, so buyer responses keep every parcel. That is
// also why the return status stays identical for buyer and seller: both see the
// same mirrored fields, the seller only for their own parcels.

const ownerIdOf = (value) => {
  if (!value) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
};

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

module.exports = { scopeOrderShipmentsForViewer };
