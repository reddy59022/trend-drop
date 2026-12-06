const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { auth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');
const Vendor = require('../models/Vendor');
const Listing = require('../models/Listing');

// GET /api/vendors - Get user vendor listings
router.get('/', auth, async (req, res) => {
  try {
    const vendors = await Vendor.find({ 'sellers.seller': req.user._id })
      .populate('listing', 'title price currency images')
      .populate('sellers.seller', 'name');
    res.json(vendors);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch vendor listings' });
  }
});

// POST /api/vendors - Create vendor listing (listing seller only, with
// validated commission split: strangers must not claim others' listings).
router.post('/', auth, async (req, res) => {
  try {
    const { listingId, commission } = req.body;
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }
    const numericCommission = Number(commission);
    if (!Number.isFinite(numericCommission) || numericCommission < 0 || numericCommission > 100) {
      return res.status(400).json({ message: 'Commission must be a number between 0 and 100' });
    }
    const Listing = require('../models/Listing');
    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    // A soft-deleted listing is gone from the catalogue, so a vendor team on it
    // can never sell anything — the row only complicates settlement later.
    if (listing.status === 'deleted') {
      return res.status(400).json({ message: 'That listing is no longer available and cannot host a vendor team' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the listing seller can open a vendor row' });
    }

    // A listing has at most one vendor row; a second create would split the
    // same listing across unrelated commission records.
    const existing = await Vendor.findOne({ listing: listingId });
    if (existing) {
      return res.status(400).json({ message: 'A vendor listing already exists for this listing' });
    }

    const vendor = await Vendor.create({
      listing: listingId,
      // The primary seller's share is the remainder after co-vendor
      // commissions, so a primary commission percentage has no payout meaning.
      sellers: [{ seller: req.user._id, commission: 0, isPrimary: true }],
      sharedInventory: Math.max(0, Number(listing.quantity) || 0)
    });

    res.status(201).json(vendor);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: 'A vendor listing already exists for this listing' });
    }
    res.status(500).json({ message: 'Failed to create vendor listing' });
  }
});

// POST /api/vendors/:id/invite - Invite co-vendor (members only; validated
// member + commission so rows cannot duplicate, ghost users cannot join,
// and splits stay within 0-100).
router.post('/:id/invite', auth, async (req, res) => {
  try {
    // A malformed id used to reach Vendor.findById and throw a CastError (500).
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid vendor ID' });
    }
    const { sellerId, email, commission } = req.body;
    const numericCommission = Number(commission);
    if (!Number.isFinite(numericCommission) || numericCommission < 0 || numericCommission > 100) {
      return res.status(400).json({ message: 'Commission must be a number between 0 and 100' });
    }

    const vendor = await Vendor.findById(req.params.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor listing not found' });
    }

    // Only the primary seller controls the vendor team. Letting any member
    // invite (and set a commission) would let a co-vendor dilute the primary's
    // proceeds or add accomplices to a listing they do not own.
    const primaryMember = vendor.sellers.find((s) => s.isPrimary) || vendor.sellers[0];
    if (!primaryMember || String(primaryMember.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the primary seller can invite a co-vendor' });
    }

    const User = require('../models/User');
    let invited = null;
    if (sellerId !== undefined && sellerId !== null) {
      if (!isValidObjectId(sellerId)) {
        return res.status(400).json({ message: 'Invalid seller id' });
      }
      invited = await User.findById(sellerId);
    } else if (typeof email === 'string' && email.trim()) {
      // Invite by email is the UI path: seller ids are internal and must not
      // require one user to know another account's database id.
      invited = await User.findOne({ email: email.trim().toLowerCase() });
    } else {
      return res.status(400).json({ message: 'A seller id or email is required' });
    }
    if (!invited) {
      return res.status(404).json({ message: 'Seller not found' });
    }
    // A closed or suspended account cannot receive a balance credit: the split
    // drops deleted sellers at settlement time, so inviting one would either
    // silently hand their commission back to the primary or record money no
    // ledger can ever pay.
    if (invited.deletedAt || invited.role === 'suspended') {
      return res.status(400).json({
        message: 'The invited account has been deleted or suspended and cannot join a vendor team',
      });
    }
    if (invited._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ message: 'You are already the primary seller' });
    }
    if (vendor.sellers.some((s) => s.seller.toString() === invited._id.toString())) {
      return res.status(400).json({ message: 'Seller is already a vendor member' });
    }

    const committed = vendor.sellers
      .filter((member) => !member.isPrimary)
      .reduce((sum, member) => sum + (Number(member.commission) || 0), 0);
    if (committed + numericCommission > 100) {
      return res.status(400).json({ message: 'Total commission cannot exceed 100%' });
    }

    // Re-check the cap and membership in the same atomic update. Two invites
    // that both read a 0% committed total must not both push 60% and leave the
    // team over 100%.
    const updated = await Vendor.findOneAndUpdate(
      {
        _id: vendor._id,
        'sellers.seller': { $ne: invited._id },
        $expr: {
          $lte: [
            {
              $add: [
                {
                  $sum: {
                    $map: {
                      input: {
                        $filter: {
                          input: '$sellers',
                          as: 'member',
                          cond: { $ne: ['$$member.isPrimary', true] },
                        },
                      },
                      as: 'member',
                      in: '$$member.commission',
                    },
                  },
                },
                numericCommission,
              ],
            },
            100,
          ],
        },
      },
      { $push: { sellers: { seller: invited._id, commission: numericCommission } } },
      { new: true },
    );
    if (!updated) {
      return res.status(400).json({ message: 'Total commission cannot exceed 100%' });
    }

    await updated.populate([
      { path: 'listing', select: 'title price currency images' },
      { path: 'sellers.seller', select: 'name' },
    ]);

    res.json(updated);
  } catch (error) {
    res.status(500).json({ message: 'Failed to invite co-vendor' });
  }
});

// PUT /api/vendors/shared-inventory - Update shared inventory (validated:
// finite integer >= 0 so stock can never go negative or NaN via the API).
router.put('/shared-inventory', auth, async (req, res) => {
  try {
    const { listingId, quantity } = req.body;
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }
    const numericQty = Number(quantity);
    if (!Number.isInteger(numericQty) || numericQty < 0) {
      return res.status(400).json({ message: 'Quantity must be an integer of 0 or more' });
    }

    const vendor = await Vendor.findOne({ listing: listingId, 'sellers.seller': req.user._id });
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor listing not found' });
    }

    // `Vendor.sharedInventory` is a team-facing view of the listing's stock,
    // not a second pile of inventory. Previously this endpoint changed only the
    // vendor row, so checkout kept selling units the vendor had marked gone.
    const existing = await Listing.findById(listingId).select('status suspensionPaused sold').lean();
    if (!existing || existing.status === 'deleted') {
      return res.status(404).json({ message: 'Listing not found' });
    }
    // `sold` records that the item was purchased. Clearing it while restocking
    // zero units left a "sold" listing whose sold flag said otherwise, so the
    // order and settlement paths disagreed about what had been sold.
    const set = { quantity: numericQty, available: numericQty > 0, sold: numericQty > 0 ? false : Boolean(existing.sold) };
    // Restocking a sold listing must also republish it, otherwise the stock is
    // invisible to the catalog and checkout still refuses the sale.
    if (numericQty > 0 && existing.status === 'sold' && !existing.suspensionPaused) {
      set.status = 'active';
    }
    const listing = await Listing.findByIdAndUpdate(
      listingId,
      { $set: set },
      { new: true },
    );
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Atomic write: assigning then save()ing the whole document threw a
    // VersionError (500) whenever another member touched the same vendor row,
    // even though the listing had already been updated.
    await Vendor.updateOne({ _id: vendor._id }, { $set: { sharedInventory: numericQty } });
    vendor.sharedInventory = numericQty;

    res.json(vendor);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update shared inventory' });
  }
});

// PUT /api/vendors/:id/members/:sellerId - Primary seller edits a co-vendor
// commission. The cap is re-checked atomically with the write.
router.put('/:id/members/:sellerId', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id) || !isValidObjectId(req.params.sellerId)) {
      return res.status(400).json({ message: 'Invalid vendor or seller ID' });
    }
    const commission = Number(req.body.commission);
    if (!Number.isFinite(commission) || commission < 0 || commission > 100) {
      return res.status(400).json({ message: 'Commission must be a number between 0 and 100' });
    }

    const vendor = await Vendor.findById(req.params.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor listing not found' });
    const primary = vendor.sellers.find((member) => member.isPrimary) || vendor.sellers[0];
    if (!primary || String(primary.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the primary seller can change commissions' });
    }
    const target = vendor.sellers.find((member) => String(member.seller) === String(req.params.sellerId));
    if (!target) return res.status(404).json({ message: 'Vendor member not found' });
    if (target.isPrimary) {
      return res.status(400).json({ message: 'The primary seller has no configurable commission' });
    }

    const memberId = new mongoose.Types.ObjectId(req.params.sellerId);
    const others = vendor.sellers
      .filter((member) => !member.isPrimary && String(member.seller) !== String(memberId))
      .reduce((sum, member) => sum + (Number(member.commission) || 0), 0);
    if (others + commission > 100) {
      return res.status(400).json({ message: 'Total commission cannot exceed 100%' });
    }

    const updated = await Vendor.findOneAndUpdate(
      {
        _id: vendor._id,
        sellers: { $elemMatch: { seller: memberId, isPrimary: { $ne: true } } },
        $expr: {
          $lte: [
            {
              $add: [
                {
                  $sum: {
                    $map: {
                      input: {
                        $filter: {
                          input: '$sellers',
                          as: 'member',
                          cond: {
                            $and: [
                              { $ne: ['$$member.isPrimary', true] },
                              { $ne: ['$$member.seller', memberId] },
                            ],
                          },
                        },
                      },
                      as: 'member',
                      in: '$$member.commission',
                    },
                  },
                },
                commission,
              ],
            },
            100,
          ],
        },
      },
      { $set: { 'sellers.$.commission': commission } },
      { new: true },
    );
    if (!updated) return res.status(400).json({ message: 'Total commission cannot exceed 100%' });
    await updated.populate([
      { path: 'listing', select: 'title price currency images' },
      { path: 'sellers.seller', select: 'name' },
    ]);
    return res.json(updated);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update vendor member' });
  }
});

// DELETE /api/vendors/:id/members/:sellerId - Primary removes a co-vendor, or
// a co-vendor leaves. The primary seat cannot be vacated.
router.delete('/:id/members/:sellerId', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id) || !isValidObjectId(req.params.sellerId)) {
      return res.status(400).json({ message: 'Invalid vendor or seller ID' });
    }
    const vendor = await Vendor.findById(req.params.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor listing not found' });

    const target = vendor.sellers.find((member) => String(member.seller) === String(req.params.sellerId));
    if (!target) return res.status(404).json({ message: 'Vendor member not found' });
    if (target.isPrimary) {
      return res.status(400).json({ message: 'The primary seller cannot leave the vendor listing' });
    }
    const requester = vendor.sellers.find((member) => String(member.seller) === String(req.user._id));
    if (!requester) return res.status(403).json({ message: 'Not a vendor member' });
    const isSelf = String(target.seller) === String(req.user._id);
    if (!requester.isPrimary && !isSelf) {
      return res.status(403).json({ message: 'Only the primary seller can remove a co-vendor' });
    }

    const updated = await Vendor.findOneAndUpdate(
      { _id: vendor._id, sellers: { $elemMatch: { seller: target.seller, isPrimary: { $ne: true } } } },
      { $pull: { sellers: { seller: target.seller } } },
      { new: true },
    );
    if (!updated) return res.status(404).json({ message: 'Vendor member not found' });
    await updated.populate([
      { path: 'listing', select: 'title price currency images' },
      { path: 'sellers.seller', select: 'name' },
    ]);
    return res.json(updated);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to remove vendor member' });
  }
});

module.exports = router;