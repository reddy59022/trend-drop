const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const MobilePreferences = require('../models/MobilePreferences');
const pushService = require('../services/pushService');

// GET /api/mobile/preferences - Get user's mobile preferences
router.get('/preferences', auth, async (req, res) => {
  try {
    let prefs = await MobilePreferences.findOne({ userId: req.user._id });
    if (!prefs) {
      prefs = await MobilePreferences.create({ userId: req.user._id });
    }
    res.json(prefs);
  } catch (error) {
    res.status(500).json({ message: 'Failed to get preferences' });
  }
});

// PUT /api/mobile/preferences - Update user's mobile preferences
router.put('/preferences', auth, async (req, res) => {
  try {
    let { pushNotifications, location, quickActions, biometric, deviceInfo } = req.body;

    // Preserve the original API's shorthand flags used by older mobile clients.
    // They mean "enabled" and should be normalized before strict validation.
    if (typeof pushNotifications === 'boolean') pushNotifications = { enabled: pushNotifications };
    if (typeof biometric === 'boolean') biometric = { enabled: biometric };

    const sections = [
      ['pushNotifications', pushNotifications, {
        enabled: 'boolean', priceDrop: 'boolean', messages: 'boolean', offers: 'boolean', orderUpdates: 'boolean',
      }],
      ['location', location, { country: 'string', region: 'string', useForShipping: 'boolean' }],
      ['quickActions', quickActions, { cameraSell: 'boolean', quickMessage: 'boolean', barcodeScan: 'boolean' }],
      ['biometric', biometric, { enabled: 'boolean', type: 'biometricType' }],
      ['deviceInfo', deviceInfo, { platform: 'platform', version: 'string', appVersion: 'string' }],
    ];
    const allowedBiometricTypes = ['touch', 'face', 'none'];
    const allowedPlatforms = ['iOS', 'Android', 'Web'];

    const { getCountry } = require('../config/countries');
    const MAX_TEXT = 64;

    for (const [sectionName, section, fields] of sections) {
      if (section === undefined) continue;
      if (section === null || typeof section !== 'object' || Array.isArray(section)) {
        return res.status(400).json({ message: `${sectionName} must be an object` });
      }
      // A misspelled switch used to be written and then dropped by the schema's
      // strict subdocument, so the client believed it had turned price-drop
      // alerts off while every alert kept arriving.
      for (const field of Object.keys(section)) {
        if (!Object.prototype.hasOwnProperty.call(fields, field)) {
          return res.status(400).json({
            message: `${sectionName}.${field} is not a supported preference`,
          });
        }
      }
      for (const [field, expectedType] of Object.entries(fields)) {
        if (section[field] === undefined) continue;
        const value = section[field];
        if (expectedType === 'boolean' && typeof value !== 'boolean') {
          return res.status(400).json({ message: `${sectionName}.${field} must be a boolean` });
        }
        if (expectedType === 'string' && typeof value !== 'string') {
          return res.status(400).json({ message: `${sectionName}.${field} must be a string` });
        }
        if (expectedType === 'biometricType' && !allowedBiometricTypes.includes(value)) {
          return res.status(400).json({ message: `${sectionName}.${field} must be one of ${allowedBiometricTypes.join(', ')}` });
        }
        if (expectedType === 'platform' && !allowedPlatforms.includes(value)) {
          return res.status(400).json({ message: `${sectionName}.${field} must be one of ${allowedPlatforms.join(', ')}` });
        }
        // Text fields were unbounded: a client could store an arbitrarily
        // large region or version in a document read on every settings view.
        if (expectedType === 'string' && value.length > MAX_TEXT) {
          return res.status(400).json({ message: `${sectionName}.${field} must be at most ${MAX_TEXT} characters` });
        }
      }
      // The country drives every shipping quote for the device; an unknown
      // code was stored and then failed the estimate as an unknown market.
      if (sectionName === 'location' && section.country !== undefined) {
        const code = String(section.country).trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(code) || !getCountry(code)) {
          return res.status(400).json({ message: 'location.country is not a supported market' });
        }
        section.country = code;
      }
    }

    // Assign individual paths rather than whole subdocuments: replacing the
    // subdocument reset every switch the client did not send back to its
    // schema default (a partial update silently turned personalization back on).
    const set = { userId: req.user._id };
    for (const [key, value] of [
      ['pushNotifications', pushNotifications],
      ['location', location],
      ['quickActions', quickActions],
      ['biometric', biometric],
      ['deviceInfo', deviceInfo],
    ]) {
      if (value === undefined) continue;
      for (const [field, fieldValue] of Object.entries(value)) {
        set[`${key}.${field}`] = fieldValue;
      }
    }

    const prefs = await MobilePreferences.findOneAndUpdate(
      { userId: req.user._id },
      { $set: set },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    res.json(prefs);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update preferences' });
  }
});

// GET /api/mobile/shipping-estimate - Get location-based shipping estimate
router.get('/shipping-estimate', async (req, res) => {
  try {
    const { country, weight } = req.query;
    
    // Use existing shipping config for estimates
    const { calculateShipping } = require('../config/shipping');
    const { getCountry } = require('../config/countries');

    // A quote is only meaningful for a real destination and a real parcel.
    // A negative or NaN weight produced a negative (credit) price, and an
    // unknown country silently fell into a default zone.
    const destination = String(country || 'US').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(destination) || !getCountry(destination)) {
      return res.status(400).json({ message: 'Unknown destination country' });
    }
    const weightKg = weight === undefined ? 0.5 : Number(weight);
    if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > 70) {
      return res.status(400).json({ message: 'weight must be between 0.01 and 70 kg' });
    }
    
    const estimate = calculateShipping('US', destination, weightKg);
    
    res.json({
      country: destination,
      shippingCost: estimate.cost,
      estimatedDays: estimate.estimatedDays,
      zone: estimate.zone,
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to get shipping estimate' });
  }
});

// POST /api/mobile/push-token - Register push notification token (TD-2.3)
router.post('/push-token', auth, async (req, res) => {
  try {
    const { token, platform, deviceId } = req.body;

    if (!token) {
      return res.status(400).json({ message: 'Push token is required' });
    }
    // Hostile-input guard: the token is stored on a String path, so a non-string
    // (e.g. {}) threw "Cast to string failed for value ..." -> 500.
    if (typeof token !== 'string') {
      return res.status(400).json({ message: 'Push token must be a string' });
    }

    // A token pasted with surrounding whitespace is the same device token; the
    // registry (and the delete path) must agree, or unregistering the padded
    // value silently leaves the device subscribed.
    const cleanToken = token.trim();
    if (!cleanToken) {
      return res.status(400).json({ message: 'Push token is required' });
    }

    // Store the device token in the push registry (clean, multi-device).
    // MobilePreferences.deviceInfo is also kept in sync for backward
    // compatibility with the app's preferences screen.
    await pushService.registerDevice(req.user._id, {
      token: cleanToken,
      platform,
      deviceId: deviceId || '',
      appVersion: req.body.appVersion || '',
    });

    // Assign only the paths this route owns. Replacing the whole subdocument
    // dropped the device OS version the preferences screen had stored, and the
    // pushToken/deviceId keys are not schema paths at all — they were silently
    // discarded while the response said the token had been registered.
    const deviceSet = { 'deviceInfo.platform': platform };
    if (req.body.appVersion !== undefined) deviceSet['deviceInfo.appVersion'] = req.body.appVersion;
    await MobilePreferences.findOneAndUpdate(
      { userId: req.user._id },
      { $set: deviceSet, $setOnInsert: { userId: req.user._id } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    res.json({ message: 'Push token registered successfully' });
  } catch (error) {
    // Propagate every client error from the service (400 validation, 409 token
    // already owned by another account); only real failures become a 500.
    if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
      return res.status(error.status).json({ message: error.message });
    }
    res.status(500).json({ message: 'Failed to register push token' });
  }
});

// DELETE /api/mobile/push-token - Unregister a push notification token (TD-2.3)
router.delete('/push-token', auth, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ message: 'Push token is required' });
    }
    if (typeof token !== 'string') {
      return res.status(400).json({ message: 'Push token must be a string' });
    }
    // Registration trims the token, so removal has to trim it too: the padded
    // value used to match no row while this route answered "unregistered".
    const cleanToken = token.trim();
    if (!cleanToken) {
      return res.status(400).json({ message: 'Push token is required' });
    }
    await pushService.unregisterDevice(req.user._id, cleanToken);
    res.json({ message: 'Push token unregistered' });
  } catch (error) {
    if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
      return res.status(error.status).json({ message: error.message });
    }
    res.status(500).json({ message: 'Failed to unregister push token' });
  }
});

// POST /api/mobile/barcode-lookup - Lookup item by barcode (for quick sell)
router.post('/barcode-lookup', auth, async (req, res) => {
  try {
    const { barcode } = req.body;
    
    if (!barcode) {
      return res.status(400).json({ message: 'Barcode is required' });
    }
    if (typeof barcode !== 'string' || !/^\d{8,32}$/.test(barcode)) {
      return res.status(400).json({ message: 'Barcode must be an 8-32 digit string' });
    }
    
    // In a real implementation, this would look up product info from an API
    // For now, return mock data structure
    res.json({
      found: false,
      barcode,
      suggestedCategory: null,
      suggestedBrand: null,
      suggestedTitle: null,
      message: 'Barcode lookup not connected to product database',
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to lookup barcode' });
  }
});

// GET /api/mobile/features - Get available mobile features
router.get('/features', async (req, res) => {
  try {
    res.json({
      quickSell: true,
      barcodeScan: true,
      pushNotifications: true,
      biometric: true,
      cameraUpload: true,
      supportedPlatforms: ['iOS', 'Android', 'Web'],
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to get features' });
  }
});

module.exports = router;