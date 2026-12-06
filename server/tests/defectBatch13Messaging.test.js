/**
 * Defect batch 13 — messaging, notifications, parties, referrals, push and
 * auto-respond.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents: a thread whose listing was deleted lost its whole history, the
 * notification pagination header carried the unread count, the party list and
 * detail routes happily served parties that were already over (and let a host
 * edit or cancel an ended one), a party's category had to match byte-for-byte,
 * a private party could never be made public again, a party that had already
 * ended could be created, referral validation rejected the padded code that
 * /apply accepts, a suspended account's code still recruited and paid, a
 * failed reward credit consumed the claim, push reported success when no
 * device was reached (and forwarded bodies past the provider limit), and the
 * auto-responder accepted offers that had expired, been declined, or were for
 * merchandise that could no longer be sold.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Message = require('../models/Message');
const Party = require('../models/Party');
const Referral = require('../models/Referral');
const PushDevice = require('../models/PushDevice');
const pushService = require('../services/pushService');
const transports = require('../services/pushTransports');
const { applyAutoRespondToOffer } = require('../services/autoRespondService');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b13m${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
const api = request(app);
let seq = 0;

const mkUser = async (label, overrides = {}) => {
  seq += 1;
  return User.create({
    name: label,
    email: `${label.toLowerCase().replace(/[^a-z0-9]+/g, '')}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    ...overrides,
  });
};
const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '1h' });
const authed = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

const mkListing = (sellerId, overrides = {}) => Listing.create({
  title: `B13 messaging item ${RUN} ${++seq}`,
  description: 'Batch 13 listing',
  price: 50,
  category: 'Women',
  condition: 'Good',
  images: ['https://example.com/b13.jpg'],
  seller: sellerId,
  quantity: 2,
  currency: 'USD',
  status: 'active',
  ...overrides,
});

const mkParty = (host, overrides = {}) => Party.create({
  hostId: host._id,
  hostName: host.name,
  title: `B13 party ${RUN} ${++seq}`,
  category: 'Women',
  startTime: new Date(Date.now() + 60 * 60 * 1000),
  endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
  isPublic: true,
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

describe('B13M.1-B13M.2 messaging', () => {
  test('B13M.1 - a thread history survives the listing being deleted', async () => {
    const seller = await mkUser('msg13 seller');
    const buyer = await mkUser('msg13 buyer');
    const listing = await mkListing(seller._id);

    const start = await api.post('/api/messages').set(authed(buyer)).send({
      listingId: listing._id,
      sellerId: seller._id,
      text: 'Is this still available?',
    });
    expect([200, 201]).toContain(start.status);
    const conversationId = start.body._id;
    expect(conversationId).toBeTruthy();

    // The item the conversation is about is removed from the catalogue. The
    // thread itself is still listed in the inbox, so its messages must remain
    // readable instead of silently disappearing.
    await Listing.deleteOne({ _id: listing._id });

    const res = await api
      .get(`/api/messages/conversation/${seller._id}`)
      .set(authed(buyer));

    expect(res.status).toBe(200);
    expect(res.body.messages.length).toBe(1);
    expect(res.body.messages[0].text).toBe('Is this still available?');
    expect(res.body.messages[0].listing).toBeNull();
    expect(res.body.totalMessages).toBe(1);

    const stored = await Message.findById(conversationId);
    expect(stored.messages.length).toBe(1);
  });
});

describe('B13M.2 notification pagination header', () => {
  test('B13M.2 - X-Total-Count reports the total row count, not the unread count', async () => {
    const user = await mkUser('notif13 user');
    await User.updateOne(
      { _id: user._id },
      {
        $push: {
          notifications: {
            $each: [
              { type: 'system', message: 'one', read: false },
              { type: 'system', message: 'two', read: true },
              { type: 'system', message: 'three', read: false },
            ],
          },
        },
      },
    );

    const res = await api
      .get('/api/notifications?limit=2')
      .set(authed(user));

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.unreadCount).toBe(2);
    expect(res.body.notifications.length).toBe(2);
    // A client paginating with X-Total-Count would stop after two rows.
    expect(res.headers['x-total-count']).toBe('3');
    expect(res.headers['x-unread-count']).toBe('2');
  });
});

describe('B13M.3-B13M.8 parties', () => {
  test('B13M.3 - the list excludes parties whose end time has passed', async () => {
    const host = await mkUser('party13 list host');
    const live = await mkParty(host);
    const stale = await mkParty(host, {
      title: `B13 stale ${RUN}`,
      startTime: new Date(Date.now() - 3 * 60 * 60 * 1000),
      endTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    const res = await api.get('/api/parties?limit=50');
    expect(res.status).toBe(200);
    const ids = res.body.parties.map((p) => String(p._id));
    expect(ids).toContain(String(live._id));
    expect(ids).not.toContain(String(stale._id));
  });

  test('B13M.4 - an ended party cannot be edited', async () => {
    const host = await mkUser('party13 edit host');
    const party = await mkParty(host, { status: 'ended', title: `B13 ended ${RUN}` });

    const res = await api
      .put(`/api/parties/${party._id}`)
      .set(authed(host))
      .send({ title: 'Edited after the party' });

    expect(res.status).toBe(400);
    const stored = await Party.findById(party._id);
    expect(stored.title).toBe(`B13 ended ${RUN}`);
  });

  test('B13M.5 - cancel does not downgrade a party that already ended', async () => {
    const host = await mkUser('party13 cancel host');
    const party = await mkParty(host, { status: 'ended' });

    const res = await api
      .delete(`/api/parties/${party._id}`)
      .set(authed(host));

    expect(res.status).toBe(400);
    const stored = await Party.findById(party._id);
    expect(stored.status).toBe('ended');
  });

  test('B13M.6 - the category filter tolerates surrounding whitespace', async () => {
    const host = await mkUser('party13 cat host');
    const party = await mkParty(host, { category: 'Women' });

    const res = await api.get('/api/parties?limit=50&category=%20Women%20');
    expect(res.status).toBe(200);
    const ids = res.body.parties.map((p) => String(p._id));
    expect(ids).toContain(String(party._id));
  });

  test('B13M.7 - a host can make a private party public again', async () => {
    const host = await mkUser('party13 public host');
    const party = await mkParty(host, { isPublic: false });

    const res = await api
      .put(`/api/parties/${party._id}`)
      .set(authed(host))
      .send({ isPublic: true });

    expect(res.status).toBe(200);
    expect(res.body.party.isPublic).toBe(true);
    const stored = await Party.findById(party._id);
    expect(stored.isPublic).toBe(true);
  });

  test('B13M.8 - creating a party that has already ended is refused', async () => {
    const host = await mkUser('party13 past host');

    const res = await api
      .post('/api/parties')
      .set(authed(host))
      .send({
        title: `B13 past ${RUN}`,
        category: 'Women',
        startTime: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        endTime: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      });

    expect(res.status).toBe(400);
  });
});

describe('B13M.9-B13M.11 referrals', () => {
  test('B13M.9 - validating a code trims the padding that apply tolerates', async () => {
    const referrer = await mkUser('ref13 owner');
    await Referral.create({
      referrer: referrer._id,
      code: `PAD${RUN}`.toUpperCase(),
      status: 'active',
      rewardAmount: 10,
      currency: 'USD',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const res = await api.get(`/api/referrals/%20PAD${RUN}%20`);
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
  });

  test('B13M.10 - a suspended account\'s code cannot recruit or pay', async () => {
    const referrer = await mkUser('ref13 suspended', { role: 'suspended' });
    const invitee = await mkUser('ref13 invitee');
    await Referral.create({
      referrer: referrer._id,
      code: `SUS${RUN}`.toUpperCase(),
      status: 'active',
      rewardAmount: 10,
      currency: 'USD',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const res = await api
      .post('/api/referrals/apply')
      .set(authed(invitee))
      .send({ code: `SUS${RUN}` });

    expect(res.status).toBe(400);
    const stored = await User.findById(invitee._id).select('balance referralApplied');
    expect(stored.balance.available).toBe(0);
    expect(stored.referralApplied).not.toBe(true);
  });

  test('B13M.11 - a failed reward credit releases the claim instead of consuming it', async () => {
    const referrer = await mkUser('ref13 claimer');
    const referred = await mkUser('ref13 referred');
    const referral = await Referral.create({
      referrer: referrer._id,
      code: `CLM${RUN}`.toUpperCase(),
      status: 'active',
      rewardAmount: 10,
      currency: 'USD',
      uses: 1,
      referred: referred._id,
      referredUsers: [{ user: referred._id, rewardGiven: true }],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const credit = jest
      .spyOn(User, 'findByIdAndUpdate')
      .mockRejectedValueOnce(new Error('balance write failed'));

    try {
      const res = await api
        .post('/api/referrals/claim')
        .set(authed(referrer));

      expect(res.status).toBe(500);
      const stored = await Referral.findById(referral._id);
      // The money never arrived, so the claim must not be burnt.
      expect(stored.rewardClaimed).toBe(false);
    } finally {
      credit.mockRestore();
    }
  });
});

describe('B13M.12-B13M.13 push delivery', () => {
  let pushUser;

  beforeAll(async () => {
    pushUser = await mkUser('push13 user');
    await PushDevice.deleteMany({ userId: pushUser._id });
    await PushDevice.create([
      { userId: pushUser._id, token: `b13-android-${RUN}`, platform: 'Android' },
      { userId: pushUser._id, token: `b13-android2-${RUN}`, platform: 'Android' },
    ]);
  });

  afterAll(async () => {
    await PushDevice.deleteMany({ userId: pushUser._id });
  });

  test('B13M.12 - reports that nothing was delivered when every device rejects', async () => {
    transports.sendFcm.mockResolvedValue({ ok: false, provider: 'fcm', error: 'unregistered' });
    try {
      const res = await pushService.sendToUser(pushUser._id, {
        category: 'messages',
        title: 'New message',
        body: 'Hello',
      });

      // `ok` is the "did not throw" contract (pinned by PN.15); delivery is a
      // separate signal the caller can act on.
      expect(res.ok).toBe(true);
      expect(res.sent).toBe(0);
      expect(res.delivered).toBe(false);
      expect(res.failed).toBe(2);
      expect(res.reason).toBe('no-device-accepted');
    } finally {
      transports.sendFcm.mockResolvedValue({ ok: true, provider: 'fcm', messageId: 'test-fcm-msg' });
    }
  });

  test('B13M.13 - the push body is capped at the provider payload limit', async () => {
    const longBody = 'x'.repeat(4000);
    const res = await pushService.sendToUser(pushUser._id, {
      category: 'messages',
      title: 'New message',
      body: longBody,
    });

    expect(res.sent).toBeGreaterThan(0);
    const sent = transports.sendFcm.mock.calls[transports.sendFcm.mock.calls.length - 1][1];
    expect(sent.body.length).toBeLessThanOrEqual(240);
    expect(sent.body.endsWith('\u2026')).toBe(true);
  });
});

describe('B13M.14-B13M.16 auto-respond', () => {
  const listingWith = (overrides = {}) => ({
    status: 'active',
    sold: false,
    available: true,
    quantity: 1,
    autoRespond: { enabled: true, minPrice: 10, currency: 'USD', message: '' },
    ...overrides,
  });

  const offerWith = (overrides = {}) => ({
    amount: 20,
    status: 'pending',
    counterHistory: [],
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    save: jest.fn(async () => {}),
    ...overrides,
  });

  test('B13M.14 - an expired offer is not auto-accepted', async () => {
    const offer = offerWith({ expiresAt: new Date(Date.now() - 60 * 1000) });
    const outcome = await applyAutoRespondToOffer(offer, listingWith());

    expect(outcome).toBe('none');
    expect(offer.status).toBe('pending');
    expect(offer.save).not.toHaveBeenCalled();
  });

  test('B13M.15 - a declined offer is not revived by the auto-responder', async () => {
    const offer = offerWith({ status: 'declined' });
    const outcome = await applyAutoRespondToOffer(offer, listingWith());

    expect(outcome).toBe('none');
    expect(offer.status).toBe('declined');
    expect(offer.save).not.toHaveBeenCalled();
  });

  test('B13M.16 - auto-respond refuses merchandise that can no longer be sold', async () => {
    const soldOut = offerWith();
    expect(await applyAutoRespondToOffer(soldOut, listingWith({ quantity: 0 }))).toBe('none');
    expect(soldOut.status).toBe('pending');

    const sold = offerWith();
    expect(await applyAutoRespondToOffer(sold, listingWith({ sold: true }))).toBe('none');
    expect(sold.status).toBe('pending');
  });
});
