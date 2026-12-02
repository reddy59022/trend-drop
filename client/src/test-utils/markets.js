/**
 * Per-country mocks for the client market page tests.
 *
 * Each launch market gets its own currency, locale-flavoured money and sample
 * API payloads so page tests prove the UI renders that market's money rather
 * than a dollar figure with a foreign symbol.
 */
export const MARKETS = {
  AU: {
    code: 'AU',
    currency: 'AUD',
    money: { amount: 250, formatted: 'A$250.00' },
    user: { country: 'AU', currency: 'AUD' },
    auction: {
      _id: 'au-auction-1',
      currency: 'AUD',
      title: 'Vintage Surfboard',
      currentBid: 320,
      minBidIncrement: 5,
      endTime: new Date(Date.now() + 86400000).toISOString(),
      status: 'active',
      bids: [],
      seller: { _id: 'someone-else', name: 'Sydney Seller' },
      listing: {
        _id: 'au-listing-1', title: 'Vintage Surfboard', price: 300, currency: 'AUD',
        images: ['http://img'], shipsFrom: 'AU', category: 'Sports', condition: 'Good',
      },
    },
  },
  IT: {
    code: 'IT',
    currency: 'EUR',
    money: { amount: 250, formatted: '€250.00' },
    user: { country: 'IT', currency: 'EUR' },
    auction: {
      _id: 'it-auction-1',
      currency: 'EUR',
      title: 'Vinile Raro',
      currentBid: 320,
      minBidIncrement: 5,
      endTime: new Date(Date.now() + 86400000).toISOString(),
      status: 'active',
      bids: [],
      seller: { _id: 'someone-else', name: 'Milano Seller' },
      listing: {
        _id: 'it-listing-1', title: 'Vinile Raro', price: 300, currency: 'EUR',
        images: ['http://img'], shipsFrom: 'IT', category: 'Music', condition: 'Good',
      },
    },
  },
};
