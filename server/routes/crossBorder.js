const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const CrossBorder = require('../models/CrossBorder');
const { countries, getCountry } = require('../config/countries');
const { currencies } = require('../config/currencies');

// Read-or-create the seller's active settings row with one atomic statement.
// The previous read-then-create raced: two concurrent reads both saw "no row"
// and inserted, leaving a seller with two live cross-border profiles (and two
// sets of carrier multipliers).
const MAX_SHIPPING_PARTNERS = 20;

const ensureSettings = async (user) => {
  const existing = await CrossBorder.findOne({ seller: user._id, isActive: true });
  if (existing) return existing;
  try {
    return await CrossBorder.findOneAndUpdate(
      { seller: user._id, isActive: true },
      {
        $setOnInsert: {
          seller: user._id,
          country: user.country || 'US',
          currency: user.currency || 'USD',
          isActive: true,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    // The unique index on (seller, isActive) makes the loser of the race retry
    // a plain read instead of failing the request.
    if (error.code === 11000) return CrossBorder.findOne({ seller: user._id, isActive: true });
    throw error;
  }
};

// GET /api/cross-border - Get user's cross-border settings
router.get('/', auth, async (req, res) => {
  try {
    const settings = await ensureSettings(req.user);
    res.json(settings);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch cross-border settings' });
  }
});

// PUT /api/cross-border - Update cross-border settings
router.put('/', auth, async (req, res) => {
  try {
    const { country, currency, taxId, shippingPartners } = req.body;

    // Hostile-input guards. `shippingPartners` is a subdocument array, so a
    // non-array (e.g. a string) makes Mongoose throw a CastError -> 500; the
    // scalar fields would be silently coerced instead of rejected.
    if (country !== undefined && (typeof country !== 'string' || !country.trim())) {
      return res.status(400).json({ message: 'country must be a non-empty string' });
    }
    if (currency !== undefined && (typeof currency !== 'string' || !currency.trim())) {
      return res.status(400).json({ message: 'currency must be a non-empty string' });
    }
    // The picker only offers configured markets, so a value outside the
    // registry is a client bug: storing it made every price and shipping quote
    // for that seller unresolvable.
    const nextCountry = country === undefined ? undefined : String(country).trim().toUpperCase();
    if (nextCountry !== undefined && !getCountry(nextCountry)) {
      return res.status(400).json({ message: 'country is not a supported market' });
    }
    const nextCurrency = currency === undefined ? undefined : String(currency).trim().toUpperCase();
    if (nextCurrency !== undefined && !Object.prototype.hasOwnProperty.call(currencies, nextCurrency)) {
      return res.status(400).json({ message: 'currency is not supported' });
    }
    if (taxId !== undefined && taxId !== null && typeof taxId !== 'string') {
      return res.status(400).json({ message: 'taxId must be a string' });
    }
    if (typeof taxId === 'string' && taxId.trim().length > 64) {
      return res.status(400).json({ message: 'taxId must be at most 64 characters' });
    }
    if (shippingPartners !== undefined) {
      if (!Array.isArray(shippingPartners)) {
        return res.status(400).json({ message: 'shippingPartners must be an array' });
      }
      // Every checkout quote fans out over this array, so it is bounded and
      // each carrier may appear only once (a duplicate doubled its multiplier).
      if (shippingPartners.length > MAX_SHIPPING_PARTNERS) {
        return res.status(400).json({ message: `At most ${MAX_SHIPPING_PARTNERS} shipping partners are allowed` });
      }
      const seenPartners = new Set();
      for (const partner of shippingPartners) {
        if (!partner || typeof partner !== 'object' || Array.isArray(partner)) {
          return res.status(400).json({ message: 'Each shipping partner must be an object' });
        }
        // A carrier is identified by its name: an unnamed entry still took part
        // in every checkout quote (rateMultiplier applied) but could never be
        // shown, chosen, or removed from the list by name.
        if (typeof partner.name !== 'string' || !partner.name.trim()) {
          return res.status(400).json({ message: 'shippingPartners[].name is required' });
        }
        if (partner.name.trim().length > 100) {
          return res.status(400).json({ message: 'shippingPartners[].name must be at most 100 characters' });
        }
        const partnerKey = partner.name.trim().toLowerCase();
        if (seenPartners.has(partnerKey)) {
          return res.status(400).json({ message: `shippingPartners contains "${partner.name.trim()}" more than once` });
        }
        seenPartners.add(partnerKey);
        if (partner.enabled !== undefined && typeof partner.enabled !== 'boolean') {
          return res.status(400).json({ message: 'shippingPartners[].enabled must be a boolean' });
        }
        if (partner.rateMultiplier !== undefined
            && (typeof partner.rateMultiplier !== 'number' || !Number.isFinite(partner.rateMultiplier))) {
          return res.status(400).json({ message: 'shippingPartners[].rateMultiplier must be a number' });
        }
        if (partner.rateMultiplier !== undefined && (partner.rateMultiplier <= 0 || partner.rateMultiplier > 5)) {
          return res.status(400).json({ message: 'shippingPartners[].rateMultiplier must be greater than 0 and at most 5' });
        }
      }
    }
    
    const settings = await ensureSettings(req.user);
    const update = {};
    if (nextCountry !== undefined) {
      update.country = nextCountry;
      // A profile that says JP but bills USD cannot quote a single price: the
      // market move carries that market's own currency unless the client
      // explicitly chose another one in the same request.
      const marketCurrency = getCountry(nextCountry)?.currency;
      update.currency = nextCurrency !== undefined
        ? nextCurrency
        : (marketCurrency || settings.currency);
    } else if (nextCurrency !== undefined) {
      update.currency = nextCurrency;
    }
    // Empty taxId is an intentional clear operation, not an omitted field.
    if (taxId !== undefined) update.taxId = taxId || '';
    if (shippingPartners !== undefined) update.shippingPartners = shippingPartners;

    // ATOMIC WRITE: assigning then save()ing the document threw a VersionError
    // (500) whenever anything else wrote the profile in the same instant — the
    // seller's destination settings could not be changed at all under load.
    const saved = await CrossBorder.findOneAndUpdate(
      { _id: settings._id },
      { $set: update },
      { new: true, runValidators: true },
    );
    if (!saved) {
      return res.status(409).json({ message: 'Cross-border settings changed in the meantime. Please retry.' });
    }

    res.json(saved);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update cross-border settings' });
  }
});

// GET /api/cross-border/countries - Get supported countries
//
// This is the destination picker for cross-border selling. It used to list six
// hard-coded markets including a non-country "EU" entry, so Italian, Spanish,
// Dutch and most other sellers could not choose their own country. Every
// configured country is returned in its own currency.
router.get('/countries', async (req, res) => {
  try {
    res.json(countries.map((c) => ({ code: c.code, name: c.name, currency: c.currency })));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch countries' });
  }
});

module.exports = router;