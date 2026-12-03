/**
 * EasyPost test harness.
 *
 * The ONLY place a fake label is produced. `services/easypostService.js` loads
 * this lazily and only when `isMockMode()` is true — the in-memory E2E harness
 * (`E2E_IN_MEMORY=1`) or a non-production environment with no EasyPost key and
 * no sandbox selection. Any real deployment with a key buys a real label; one
 * without a key fails closed with EASYPOST_NOT_CONFIGURED instead of printing
 * a fake tracking number and an `easypost.test` PDF that can never ship.
 */
const crypto = require('crypto');

const estimatedDelivery = (rate, now = Date.now()) => {
  if (rate?.deliveryDate) {
    const parsed = new Date(rate.deliveryDate);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(now + (rate?.deliveryDays || 5) * 24 * 60 * 60 * 1000);
};

/**
 * Test postage price. The harness prints zero-cost labels by default so money
 * assertions elsewhere keep their meaning; a suite that exercises postage
 * recovery (return labels charged to a seller or a buyer) opts in by setting
 * MOCK_LABEL_COST_CENTS and restores it afterwards.
 */
const mockCost = () => {
  const cents = Number(process.env.MOCK_LABEL_COST_CENTS);
  return Number.isFinite(cents) && cents > 0 ? Math.round(cents) / 100 : 0;
};

const mockLabel = ({ reference, carrier, service } = {}) => {
  const seed = crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256').update(`${reference || ''}:${seed}`).digest('hex');
  const shipmentId = `shp_mock_${hash.slice(0, 20)}`;
  const trackingNumber = `EZ${hash.slice(0, 18).toUpperCase()}`;
  const rate = {
    carrier: carrier || 'USPS',
    service: service || 'Ground Advantage',
    deliveryDays: 5,
  };
  return {
    trackingNumber,
    carrier: rate.carrier,
    carrierCode: rate.carrier.toUpperCase(),
    service: rate.service,
    trackingUrl: `https://www.easypost.com/track?tracking_code=${encodeURIComponent(trackingNumber)}`,
    labelUrl: `https://easypost.test/labels/${shipmentId}.pdf`,
    labelPdfUrl: `https://easypost.test/labels/${shipmentId}.pdf`,
    cost: mockCost(),
    provider: 'mock',
    shipmentId,
    rateId: `rate_mock_${hash.slice(0, 12)}`,
    trackerId: `trk_mock_${hash.slice(0, 12)}`,
    estimatedDelivery: estimatedDelivery(rate),
    status: 'label_created',
    statusHistory: [{ status: 'label_created', description: 'Test label created', timestamp: new Date() }],
  };
};

module.exports = { mockLabel, estimatedDelivery };
