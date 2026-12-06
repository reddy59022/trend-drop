// pushService.js — push notification orchestration (TD-2.3).
//
// Responsibilities:
//   1. Device token registry (register/unregister) backed by PushDevice.
//   2. sendToUser(userId, { category, title, body, data }): the single entry
//      point for event-driven pushes (offer accepted, new message, order
//      update, price drop). It:
//        - loads the recipient + their MobilePreferences,
//        - honors the master `pushNotifications.enabled` toggle AND the
//          per-category toggles (messages / offers / orderUpdates / priceDrop),
//        - fans out to every registered device via the right transport
//          (APNs for iOS, FCM for Android + Web),
//        - never throws — push failures degrade to `{ ok:false, skipped }`
//          so request handlers are never broken by a push hiccup.

const PushDevice = require('../models/PushDevice');
const MobilePreferences = require('../models/MobilePreferences');
const User = require('../models/User');
const transports = require('./pushTransports');

// Event category → MobilePreferences.pushNotifications toggle name.
// Categories without a dedicated toggle (e.g. 'system') are only gated by
// the master `enabled` switch.
const CATEGORY_TOGGLES = {
  messages: 'messages',
  offers: 'offers',
  orderUpdates: 'orderUpdates',
  priceDrop: 'priceDrop',
};

// Provider payloads are small (FCM caps a notification at ~4 KB and the APNs
// header at 4 KB too). A message body of MAX_MESSAGE_LENGTH (5000) characters
// made the whole push fail, so the notification for the message never arrived.
// The body is the notification preview only; the app loads the full text.
const MAX_PUSH_TITLE = 120;
const MAX_PUSH_BODY = 240;

const truncateForPush = (value, max) => {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
};

async function registerDevice(userId, { token, platform, deviceId = '', appVersion = '' }) {
  if (!token || !platform) {
    const error = new Error('Token and platform are required');
    error.status = 400;
    throw error;
  }
  if (typeof token !== 'string' || !token.trim() || token.length > 4096) {
    const error = new Error('Token must be a string of at most 4096 characters');
    error.status = 400;
    throw error;
  }
  // Silently coercing an unknown platform to Android hid client typos and put
  // iOS devices on the FCM transport; reject instead.
  if (!['iOS', 'Android', 'Web'].includes(platform)) {
    const error = new Error('platform must be iOS, Android or Web');
    error.status = 400;
    throw error;
  }
  for (const [field, value, max] of [['deviceId', deviceId, 200], ['appVersion', appVersion, 50]]) {
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > max)) {
      const error = new Error(`${field} must be a string of at most ${max} characters`);
      error.status = 400;
      throw error;
    }
  }
  // A device token identifies one device, not one account: upserting on
  // `{ token }` alone let any signed-in account re-point (and divert) another
  // user's token. Only the account that registered it may refresh it.
  const existing = await PushDevice.findOne({ token }).select('userId').lean();
  if (existing && String(existing.userId) !== String(userId)) {
    const error = new Error('This push token is already registered to another account');
    error.status = 409;
    throw error;
  }
  await PushDevice.findOneAndUpdate(
    { token, userId },
    {
      userId,
      token,
      platform,
      deviceId,
      appVersion,
      lastSeenAt: new Date(),
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return { message: 'Push token registered successfully' };
}

async function unregisterDevice(userId, token) {
  if (!token) {
    const error = new Error('Token is required');
    error.status = 400;
    throw error;
  }
  await PushDevice.findOneAndDelete({ token, userId });
  return { message: 'Push token unregistered' };
}

async function sendToUser(userId, { category = 'system', title, body, data = {} }) {
  try {
    if (!title || !body) {
      return { ok: false, skipped: true, reason: 'missing-title-or-body' };
    }

    const [user, prefs] = await Promise.all([
      User.findById(userId).select('_id').lean(),
      MobilePreferences.findOne({ userId }).lean(),
    ]);
    if (!user) {
      return { ok: false, skipped: true, reason: 'no-user' };
    }

    // Master toggle + per-category toggle.
    const pushPrefs = (prefs && prefs.pushNotifications) || {};
    if (pushPrefs.enabled === false) {
      return { ok: false, skipped: true, reason: 'push-disabled' };
    }
    const toggle = CATEGORY_TOGGLES[category];
    if (toggle && pushPrefs[toggle] === false) {
      return { ok: false, skipped: true, reason: `category-disabled:${category}` };
    }

    const devices = await PushDevice.find({ userId }).lean();
    if (!devices.length) {
      return { ok: false, skipped: true, reason: 'no-devices' };
    }

    const payload = {
      title: truncateForPush(title, MAX_PUSH_TITLE),
      body: truncateForPush(body, MAX_PUSH_BODY),
      data: { ...data, category },
    };
    const results = await Promise.all(
      devices.map((device) =>
        device.platform === 'iOS'
          ? transports.sendApns(device.token, payload)
          : transports.sendFcm(device.token, payload)
      )
    );

    const sent = results.filter((r) => r && r.ok).length;
    // `ok` means "the fan-out completed without throwing" (a transport error is
    // reported per device, not as a request failure). Delivery itself was not
    // reported at all, so a push that reached nobody looked identical to one
    // that reached every device unless the caller parsed `results`. `delivered`
    // and `failed` make that explicit; a fully skipped fan-out (no provider
    // credentials configured) is named in `reason`.
    const allSkipped = results.every((r) => r && r.skipped);
    return {
      ok: true,
      skipped: false,
      sent,
      failed: results.length - sent,
      delivered: sent > 0,
      reason: sent === 0 ? (allSkipped ? 'no-transport-credentials' : 'no-device-accepted') : undefined,
      results,
    };
  } catch (error) {
    // Never propagate: a push failure must not break the request that
    // triggered it (message send, offer accept, order update, ...).
    return { ok: false, skipped: true, error: error.message };
  }
}

module.exports = { registerDevice, unregisterDevice, sendToUser, CATEGORY_TOGGLES };
