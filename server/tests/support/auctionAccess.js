/**
 * Grant auction access in fixtures for tests that exercise auction mechanics
 * rather than the access application itself. Production access always comes
 * through the admin review flow.
 */
const AuctionAccessRequest = require('../../models/AuctionAccessRequest');

const grantAuctionAccess = async (sellerId, overrides = {}) => AuctionAccessRequest.findOneAndUpdate(
  { seller: sellerId, active: true },
  {
    $set: {
      seller: sellerId,
      status: 'approved',
      active: true,
      completedOrders: 25,
      issueOrders: 0,
      requiredCompletedOrders: 25,
      maxIssueOrders: 5,
      appliedAt: new Date(),
      reviewedAt: new Date(),
      decisionNote: 'Fixture approval',
      ...overrides,
    },
  },
  { upsert: true, new: true, setDefaultsOnInsert: true },
);

module.exports = { grantAuctionAccess };
