const express = require('express');
const router = express.Router();
const Collection = require('../models/Collection');
const Listing = require('../models/Listing');
const { auth, optionalAuth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');

// A collection lives in one document and every read populates its listings,
// so an unbounded array grows the document until writes fail.
const MAX_COLLECTION_ITEMS = 500;
// Collection covers are URLs; a data URL that large is a payload, not a cover.
const MAX_COLLECTION_IMAGE = 2048;

// POST /api/collections - Create collection
router.post('/', auth, async (req, res) => {
  try {
    const { name, description, image } = req.body;
    if (!name) return res.status(400).json({ message: 'Collection name is required' });

    // Hostile-input guard: name/description are String paths with schema
    // maxlengths (100 / 500), so an over-long value was a ValidationError -> 500.
    if (typeof name !== 'string') {
      return res.status(400).json({ message: 'Collection name must be a string' });
    }
    // The schema trims and requires a name, so '   ' passed every check here
    // and then failed validation as a 500. Whitespace is not a name.
    if (!name.trim()) {
      return res.status(400).json({ message: 'Collection name is required' });
    }
    if (name.trim().length > 100) {
      return res.status(400).json({ message: 'Collection name must be at most 100 characters' });
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    if (typeof description === 'string' && description.length > 500) {
      return res.status(400).json({ message: 'description must be at most 500 characters' });
    }
    if (image !== undefined && image !== null && typeof image !== 'string') {
      return res.status(400).json({ message: 'image must be a string' });
    }
    // Nothing capped this field anywhere, so a single request could store a
    // multi-megabyte data URL that every public collection read then serves.
    if (typeof image === 'string' && image.length > MAX_COLLECTION_IMAGE) {
      return res.status(400).json({
        message: `image must be at most ${MAX_COLLECTION_IMAGE} characters`,
      });
    }

    const count = await Collection.countDocuments({ seller: req.user._id });
    if (count >= 20) {
      return res.status(400).json({ message: 'Maximum of 20 collections allowed' });
    }

    const collection = await Collection.create({
      seller: req.user._id,
      name,
      description: description || '',
      image: image || '',
      sortOrder: count,
    });

    res.status(201).json(collection);
  } catch (error) {
    console.error('Create collection error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/collections/seller/:sellerId - Get seller's collections
router.get('/seller/:sellerId', async (req, res) => {
  try {
    const collections = await Collection.find({
      seller: req.params.sellerId,
      isActive: true,
    })
      .populate('listings', 'title price currency images category condition status available sold quantity')
      .sort({ sortOrder: 1 });

    // This endpoint is public: strip the same listings the catalog hides
    // (drafts, sold, deleted, paused and out-of-stock items) so collection
    // metadata cannot expose unpublished merchandise.
    const visible = collections.map((collection) => {
      const obj = collection.toObject();
      obj.listings = (obj.listings || []).filter((l) =>
        l && l.status === 'active' && l.available !== false && l.sold !== true
        && (l.quantity === undefined || l.quantity > 0));
      return obj;
    });

    res.json(visible);
  } catch (error) {
    console.error('Get collections error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/collections/:id - Get single collection with listings
// A deactivated collection is hidden from the storefront (the seller list
// endpoint already filters on isActive) and must not stay readable by id.
// Public consumers also only see catalog-visible listings: draft, sold and
// out-of-stock items are stripped just as they are from the public closet.
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const collection = await Collection.findById(req.params.id)
      .populate('listings', 'title price currency images category condition likes status available sold quantity')
      .populate('seller', 'name avatar closetName');

    if (!collection) return res.status(404).json({ message: 'Collection not found' });

    const isOwner = req.user && String(collection.seller?._id || collection.seller) === String(req.user._id);
    if (collection.isActive === false && !isOwner) {
      return res.status(404).json({ message: 'Collection not found' });
    }

    if (!isOwner) {
      const obj = collection.toObject();
      obj.listings = (obj.listings || []).filter((l) =>
        l && l.status === 'active' && l.available !== false && l.sold !== true
        && (l.quantity === undefined || l.quantity > 0));
      return res.json(obj);
    }

    res.json(collection);
  } catch (error) {
    console.error('Get collection error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/collections/:id - Update collection
router.put('/:id', auth, async (req, res) => {
  try {
    const collection = await Collection.findById(req.params.id);
    if (!collection) return res.status(404).json({ message: 'Collection not found' });
    if (collection.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const { name, description, image, isActive, sortOrder, listings } = req.body;
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ message: 'Collection name must be a non-empty string' });
      }
      if (name.trim().length > 100) {
        return res.status(400).json({ message: 'Collection name must be at most 100 characters' });
      }
      collection.name = name;
    }
    if (description !== undefined) {
      if (description !== null && typeof description !== 'string') {
        return res.status(400).json({ message: 'description must be a string' });
      }
      if (typeof description === 'string' && description.length > 500) {
        return res.status(400).json({ message: 'description must be at most 500 characters' });
      }
      // `null` is the client's "clear this": a String path stores it verbatim,
      // so the same field came back null here and '' from create — and readers
      // that touch `.length` broke only for collections edited this way.
      collection.description = description === null ? '' : description;
    }
    if (image !== undefined) {
      if (image !== null && typeof image !== 'string') {
        return res.status(400).json({ message: 'image must be a string' });
      }
      if (typeof image === 'string' && image.length > MAX_COLLECTION_IMAGE) {
        return res.status(400).json({
          message: `image must be at most ${MAX_COLLECTION_IMAGE} characters`,
        });
      }
      collection.image = image;
    }
    if (isActive !== undefined) {
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ message: 'isActive must be a boolean' });
      }
      collection.isActive = isActive;
    }
    if (sortOrder !== undefined) {
      if (typeof sortOrder !== 'number' || !Number.isFinite(sortOrder)) {
        return res.status(400).json({ message: 'sortOrder must be a finite number' });
      }
      collection.sortOrder = sortOrder;
    }
    if (listings !== undefined) {
      if (!Array.isArray(listings)) {
        return res.status(400).json({ message: 'Listings must be an array of listing ids' });
      }
      const ids = [];
      const seen = new Set();
      for (const raw of listings) {
        const id = String(raw);
        // mongoose.Types.ObjectId.isValid accepts numbers and 12-character
        // strings, which Listing.find cannot cast (CastError -> 500).
        if (!isValidObjectId(id)) {
          return res.status(400).json({ message: 'Invalid listing id in listings array' });
        }
        // A repeated id is the same listing, not a second one: comparing
        // found.length to ids.length used to answer 404 for a valid payload.
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      if (ids.length > MAX_COLLECTION_ITEMS) {
        return res.status(400).json({
          message: `A collection is limited to ${MAX_COLLECTION_ITEMS} listings`,
        });
      }
      if (ids.length > 0) {
        const found = await Listing.find({ _id: { $in: ids } }).select('_id seller status');
        if (found.length !== ids.length) {
          return res.status(404).json({ message: 'One or more listings not found' });
        }
        const foreign = found.find((l) => l.seller.toString() !== req.user._id.toString());
        if (foreign) {
          return res.status(400).json({ message: 'Only your own listings can be added to a collection' });
        }
        // A deleted or draft listing is not merchandise: the public read strips
        // it out, so accepting it made the collection claim an item nobody can
        // see. Same rule as the single-add route.
        const unavailable = found.find((l) => ['deleted', 'draft'].includes(l.status));
        if (unavailable) {
          return res.status(400).json({ message: 'A listing in the array is not available' });
        }
        collection.listings = ids;
      } else {
        collection.listings = [];
      }
    }

    await collection.save();
    res.json(collection);
  } catch (error) {
    console.error('Update collection error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/collections/:id/listings - Add listing to collection
router.post('/:id/listings', auth, async (req, res) => {
  try {
    const collection = await Collection.findById(req.params.id);
    if (!collection) return res.status(404).json({ message: 'Collection not found' });
    if (collection.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const { listingId } = req.body;
    if (!listingId) return res.status(400).json({ message: 'Listing ID required' });
    // A malformed body id reached Listing.findById() as a CastError -> 500.
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listing ID', param: 'listingId' });
    }

    // Verify listing belongs to seller
    const listing = await Listing.findById(listingId);
    if (!listing) return res.status(404).json({ message: 'Listing not found' });
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(400).json({ message: 'Listing does not belong to you' });
    }
    // A deleted or draft listing is not merchandise: the public read strips it
    // out, so accepting it made the collection claim an item nobody can see.
    if (['deleted', 'draft'].includes(listing.status)) {
      return res.status(400).json({ message: 'Listing is not available' });
    }

    const alreadyInCollection = collection.listings.some((id) => String(id) === String(listingId));
    if (!alreadyInCollection) {
      if (collection.listings.length >= MAX_COLLECTION_ITEMS) {
        return res.status(400).json({
          message: `A collection is limited to ${MAX_COLLECTION_ITEMS} listings`,
        });
      }
      collection.listings.push(listingId);
      await collection.save();
    }

    res.json(collection);
  } catch (error) {
    console.error('Add to collection error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/collections/:id/listings/:listingId - Remove listing from collection
router.delete('/:id/listings/:listingId', auth, async (req, res) => {
  try {
    const collection = await Collection.findById(req.params.id);
    if (!collection) return res.status(404).json({ message: 'Collection not found' });
    if (collection.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Removing something the collection never held used to answer 200, which
    // told the client a listing had been removed when nothing changed.
    const holdsListing = collection.listings.some(
      (id) => String(id) === String(req.params.listingId),
    );
    if (!holdsListing) {
      return res.status(404).json({ message: 'Listing is not in this collection' });
    }

    collection.listings = collection.listings.filter(
      id => id.toString() !== req.params.listingId
    );
    await collection.save();
    res.json(collection);
  } catch (error) {
    console.error('Remove from collection error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/collections/:id - Delete collection
router.delete('/:id', auth, async (req, res) => {
  try {
    const collection = await Collection.findById(req.params.id);
    if (!collection) return res.status(404).json({ message: 'Collection not found' });
    if (collection.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    await collection.deleteOne();
    res.json({ message: 'Collection deleted' });
  } catch (error) {
    console.error('Delete collection error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;