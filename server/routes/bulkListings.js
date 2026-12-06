const express = require('express');
const { toUsdAmount, currencies } = require('../config/currencies');
const { getAllCountryCodes } = require('../config/countries');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Listing = require('../models/Listing');
const multer = require('multer');
const csvParser = require('csv-parser');
const fs = require('fs');
const path = require('path');
const {
  requireSellerReady,
  blockFlaggedSeller,
  loadSellerReadiness,
  sendSellerNotReady,
} = require('../utils/sellerReadiness');

// Multer for CSV file upload
const upload = multer({ dest: 'uploads/', limits: { fileSize: 5 * 1024 * 1024 } });

// ===================== BULK STATUS UPDATE =====================
// PATCH /api/listings/bulk-status - Update status for multiple listings
router.patch('/bulk-status', auth, blockFlaggedSeller, async (req, res) => {
  try {
    const { listingIds, status } = req.body;
    
    if (!listingIds || !Array.isArray(listingIds) || listingIds.length === 0) {
      return res.status(400).json({ message: 'listingIds array is required' });
    }
    
    if (!['active', 'draft', 'sold'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status. Must be: active, draft, or sold' });
    }
    
    if (status === 'active') {
      const readiness = await loadSellerReadiness(req.user._id);
      if (!readiness.ready) return sendSellerNotReady(res, readiness);
    }

    const update = { status };
    if (status === 'sold') {
      update.sold = true;
      update.available = false;
    } else if (status === 'active') {
      update.available = true;
      update.sold = false;
    }
    
    // Publishing is a stock promise: a zero-stock draft must not become an
    // active, "available" listing that every buyer clicks into a failed
    // checkout. Those rows are reported as skipped instead of silently listed.
    const filter = { _id: { $in: listingIds }, seller: req.user._id };
    let skipped = [];
    if (status === 'active') {
      filter.quantity = { $gt: 0 };
      const blocked = await Listing.find({
        _id: { $in: listingIds },
        seller: req.user._id,
        quantity: { $lte: 0 },
      }).select('_id').lean();
      skipped = blocked.map((row) => String(row._id));
    }

    const result = await Listing.updateMany(filter, { $set: update });
    
    res.json({
      success: true,
      modified: result.modifiedCount,
      skipped,
      status,
    });
  } catch (error) {
    console.error('Bulk status update error:', error);
    res.status(500).json({ message: 'Failed to update listing status' });
  }
});

// ===================== BULK PRICE UPDATE =====================
// PATCH /api/listings/bulk-price - Update price for multiple listings
router.patch('/bulk-price', auth, blockFlaggedSeller, async (req, res) => {
  try {
    const { listingIds, price } = req.body;
    
    if (!listingIds || !Array.isArray(listingIds) || listingIds.length === 0) {
      return res.status(400).json({ message: 'listingIds array is required' });
    }
    
    // Number() rejects '25.99abc' and 'Infinity'. parseFloat read the prefix
    // and silently repriced the item, and a non-finite price poisoned every
    // sort and total that touched the listing.
    const priceNum = typeof price === 'string' && price.trim() === '' ? NaN : Number(price);
    if (!Number.isFinite(priceNum) || priceNum < 5) {
      // The number is stored in each listing's own currency, so the message
      // must not claim dollars for a EUR/GBP shop.
      return res.status(400).json({ message: 'Price must be at least 5.00' });
    }
    
    const result = await Listing.updateMany(
      { _id: { $in: listingIds }, seller: req.user._id },
      { $set: { price: priceNum } }
    );
    
    res.json({
      success: true,
      modified: result.modifiedCount,
      price: priceNum,
    });
  } catch (error) {
    console.error('Bulk price update error:', error);
    res.status(500).json({ message: 'Failed to update listing prices' });
  }
});

// ===================== BULK DELETE =====================
// DELETE /api/listings/bulk - Delete multiple listings
router.delete('/bulk', auth, async (req, res) => {
  try {
    const { listingIds } = req.body;
    
    if (!listingIds || !Array.isArray(listingIds) || listingIds.length === 0) {
      return res.status(400).json({ message: 'listingIds array is required' });
    }
    
    // Only allow deleting draft or inactive listings, not sold ones
    const result = await Listing.deleteMany({
      _id: { $in: listingIds },
      seller: req.user._id,
      sold: false,
    });
    
    res.json({
      success: true,
      deleted: result.deletedCount,
    });
  } catch (error) {
    console.error('Bulk delete error:', error);
    res.status(500).json({ message: 'Failed to delete listings', error: error.message });
  }
});

// ===================== BULK BOOST ACTIVATION =====================
// POST /api/listings/bulk-boost - Activate boost for multiple listings
router.post('/bulk-boost', auth, blockFlaggedSeller, async (req, res) => {
  try {
    const { listingIds, tier = 'standard', durationHours = 168 } = req.body;
    
    if (!listingIds || !Array.isArray(listingIds) || listingIds.length === 0) {
      return res.status(400).json({ message: 'listingIds array is required' });
    }
    
    const validTiers = ['standard', 'premium', 'elite'];
    if (!validTiers.includes(tier)) {
      return res.status(400).json({ message: `Invalid tier. Must be: ${validTiers.join(', ')}` });
    }

    // A boost runs for a bounded number of whole hours. 'forever' produced an
    // Invalid Date (500), a negative duration produced an already-expired
    // boost the seller paid attention for, and Infinity broke the end date.
    const hours = Number(durationHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30) {
      return res.status(400).json({ message: 'durationHours must be a whole number between 1 and 720' });
    }
    
    const priorityScore = tier === 'standard' ? 100 : tier === 'premium' ? 150 : 200;
    
    const result = await Listing.updateMany(
      { _id: { $in: listingIds }, seller: req.user._id, available: true, sold: false },
      { 
        $set: { 
          'boost.active': true,
          'boost.tier': tier,
          'boost.startDate': new Date(),
          'boost.endDate': new Date(Date.now() + hours * 60 * 60 * 1000),
          'boost.durationDays': Math.floor(hours / 24),
          'boost.priorityScore': priorityScore,
        }
      }
    );
    
    res.json({
      success: true,
      boosted: result.modifiedCount,
      tier,
      durationHours: hours,
    });
  } catch (error) {
    console.error('Bulk boost error:', error);
    res.status(500).json({ message: 'Failed to boost listings' });
  }
});

// ===================== CSV IMPORT =====================
// POST /api/listings/bulk-import - Import listings from CSV
router.post('/bulk-import', auth, requireSellerReady, upload.single('csv'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'CSV file is required' });
    }
    
    const listings = [];
    const errors = [];
    
    // Parse CSV file
    await new Promise((resolve, reject) => {
      fs.createReadStream(req.file.path)
        .pipe(csvParser())
        .on('data', (row) => {
          // Validate required fields
          if (!row.title || !row.description || !row.price || !row.category || !row.condition) {
            errors.push(`Missing required fields in row: ${JSON.stringify(row)}`);
            return;
          }
          
          const price = parseFloat(row.price);
          // A CSV can mix currencies: the row names its own unit and falls back
          // to the seller's account currency when the column is absent (older
          // files). An unknown code is rejected rather than being read as USD,
          // which would quietly re-price the item.
          const rowCurrency = String(row.currency || '').trim().toUpperCase()
            || (req.user.currency || 'USD');
          if (!currencies[rowCurrency]) {
            errors.push(`Unsupported currency "${row.currency}" in row: ${row.title}`);
            return;
          }
          // The platform floor is USD 5, so a row priced in another currency is
          // checked against its USD value (¥600 is ~$4, not $600).
          if (isNaN(price) || toUsdAmount(price, rowCurrency) < 5) {
            errors.push(`Invalid price in row: ${row.title}`);
            return;
          }
          
          // Stock, origin and visibility are part of a listing in every
          // market. A file that names them gets exactly those values; a legacy
          // file falls back to one unit, active, and the seller's own country
          // (never a hardcoded US origin).
          const quantityRaw = String(row.quantity ?? '').trim();
          const quantity = quantityRaw === '' ? 1 : Number(quantityRaw);

          const status = String(row.status || '').trim().toLowerCase() || 'active';
          if (!['active', 'draft', 'sold'].includes(status)) {
            errors.push(`Invalid status "${row.status}" in row: ${row.title}`);
            return;
          }

          // Zero stock is only meaningful for an already-sold listing (the
          // export of one); anything a seller can buy or publish needs at
          // least one unit, exactly like the single-listing API.
          if (!Number.isInteger(quantity) || quantity < 0 || (quantity === 0 && status !== 'sold')) {
            errors.push(`Invalid quantity "${row.quantity}" in row: ${row.title}`);
            return;
          }

          const countryCodes = getAllCountryCodes();
          const sellerCountry = String(req.user.country || '').trim().toUpperCase();
          const shipsFrom = String(row.shipsFrom || '').trim().toUpperCase()
            || (countryCodes.includes(sellerCountry) ? sellerCountry : 'US');
          if (!countryCodes.includes(shipsFrom)) {
            errors.push(`Unsupported shipsFrom "${row.shipsFrom}" in row: ${row.title}`);
            return;
          }

          listings.push({
            title: row.title,
            description: row.description,
            price: price,
            category: row.category,
            condition: row.condition,
            size: row.size || '',
            weight: parseFloat(row.weight) || 0.5,
            images: row.images ? row.images.split(';').map(img => img.trim()).filter(img => img) : [],
            quantity,
            shipsFrom,
            status,
            available: status === 'active',
            sold: status === 'sold',
            seller: req.user._id,
            currency: rowCurrency,
          });
        })
        .on('end', resolve)
        .on('error', reject);
    });
    
    // Clean up uploaded file
    fs.unlinkSync(req.file.path);
    
    // Bulk create listings
    const created = await Listing.insertMany(listings);
    
    // Update user stats
    const User = require('../models/User');
    await User.findByIdAndUpdate(req.user._id, {
      $inc: { 'stats.totalListings': created.length }
    });
    
    res.json({
      success: true,
      imported: created.length,
      errors: errors.length,
      errorDetails: errors.slice(0, 5), // Return first 5 errors
    });
  } catch (error) {
    console.error('CSV import error:', error);
    // Clean up file on error
    if (req.file && req.file.path) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
    }
    res.status(500).json({ message: 'Failed to import CSV', error: error.message });
  }
});

// ===================== BULK EXPORT =====================
// GET /api/listings/bulk-export - Export user's listings as CSV
router.get('/bulk-export', auth, async (req, res) => {
  try {
    const listings = await Listing.find({ seller: req.user._id })
      .select('title description price currency quantity shipsFrom status category condition size weight images createdAt')
      .lean();
    
    // The price column is meaningless without its unit: a seller listing in
    // several currencies needs the currency on every row, and the file can be
    // re-imported without repricing anything. The same file must also carry the
    // stock, origin and visibility that make the listing behave the same in
    // every market, or a round trip silently resets them.
    const headers = ['title', 'description', 'price', 'currency', 'quantity', 'shipsFrom', 'status', 'category', 'condition', 'size', 'weight', 'images'];
    let csv = headers.join(',') + '\n';
    
    listings.forEach(listing => {
      const row = headers.map(h => {
        // `??` keeps a real 0 (a sold-out quantity) instead of blanking it.
        let val = listing[h] ?? '';
        if (h === 'currency' && !val) {
          val = 'USD'; // legacy documents without a currency are USD-priced
        }
        if (h === 'status' && !val) val = 'active';
        if (h === 'shipsFrom' && !val) val = 'US';
        if (h === 'images' && Array.isArray(val)) {
          val = val.join(';');
        }
        // Escape quotes and commas
        // A title beginning with = + - @ is executable when the file is opened
        // in a spreadsheet. Prefix it so it stays literal text on re-import.
        if (typeof val === 'string' && /^[=+\-@\t\r]/.test(val)) {
          val = `'${val}`;
        }
        if (typeof val === 'string' && (val.includes(',') || val.includes('"'))) {
          val = `"${val.replace(/"/g, '""')}"`;
        }
        return val;
      });
      csv += row.join(',') + '\n';
    });
    
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="trenddrop-listings-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error('Bulk export error:', error);
    res.status(500).json({ message: 'Failed to export listings' });
  }
});

module.exports = router;