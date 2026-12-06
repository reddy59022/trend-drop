const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const User = require('../models/User');
const Listing = require('../models/Listing');
const { auth, optionalAuth } = require('../middleware/auth');
const { visibilityCountry, withCountryVisibility } = require('../utils/listingVisibility');
const { sortByUsdPrice } = require('../utils/usdPriceSort');

// GET /api/users/search - Search users
router.get('/search', async (req, res) => {
  try {
    const { asText, escapeRegex } = require('../utils/validators');
    // sanitizeQuery collapses hostile shapes (?q[$gt]=, ?q[]=x) to scalars,
    // but belt-and-braces: a $regex fed a non-string still CastErrors -> 500,
    // and raw metacharacters like '*' throw inside $regex -> 500.
    const q = asText(req.query.q);
    if (!q || q.length < 1) return res.json([]);
    // Performance: lean() + limit + projection
    // A soft-deleted account is anonymized (name "Deleted User") but its row
    // still exists, so an unfiltered search offered it as a followable person.
    // `deletedAt: null` also matches legacy documents without the field.
    // A suspended account is not a person a shopper can follow or message;
    // listing it let suspended sellers keep recruiting from search.
    const users = await User.find({
      name: { $regex: escapeRegex(q), $options: 'i' },
      deletedAt: null,
      role: { $ne: 'suspended' },
    })
      .select('name avatar bio')
      .lean()
      .limit(10);
    res.json(users);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/users/me - Current authenticated user (must precede /:id so the
// literal path is not captured as an :id param, which would make
// User.findById('me') throw a CastError and 500).
router.get('/me', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/users/me/listings - Get current user's listings (must precede /:id)
router.get('/me/listings', auth, async (req, res) => {
  try {
    // Deleting a listing only tombstones it (orders keep referencing it), so an
    // unfiltered seller list kept every removed item in the closet forever.
    const listings = await Listing.find({ seller: req.user._id, status: { $ne: 'deleted' } })
      .populate('seller', 'name avatar')
      .sort({ createdAt: -1 });
    res.json({ listings });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/users/feed - Get feed from followed users
router.get('/feed', auth, async (req, res) => {
  try {
    const { asText, asNumber } = require('../utils/validators');
    // Coerce hostile query shapes (?page[$gt]=1, ?sort[]=x) to scalars so
    // Number({}) -> NaN never reaches .skip() (NaN skip throws -> 500).
    const page = Math.max(1, Math.min(asNumber(req.query.page, 1) || 1, 100));
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const sort = asText(req.query.sort);
    const user = await User.findById(req.user._id);

    // Determine sort option based on user selection
    let sortOption = { 'boost.priorityScore': -1, createdAt: -1 }; // Feature 3: boosted first
    if (sort === 'price_low') sortOption = { price: 1 };
    else if (sort === 'price_high') sortOption = { price: -1 };
    else if (sort === 'popular') sortOption = { likesCount: -1 };
    else if (sort === 'newest') sortOption = { createdAt: -1 };

    // Match the public closet: drafts and out-of-stock items are not catalog
    // content and must never appear in a followed-seller feed.
    const feedFilter = withCountryVisibility({
      seller: { $in: user.following },
      status: 'active',
      available: true,
      sold: false,
      quantity: { $gt: 0 },
    }, await visibilityCountry(req));

    // Price sorts compare USD value: a €100 (=$108.70) item belongs above a
    // $105 one whatever number is stored on each listing.
    const listings = (sort === 'price_low' || sort === 'price_high')
      ? await sortByUsdPrice(Listing, {
        filter: feedFilter,
        direction: sort === 'price_low' ? 1 : -1,
        limit,
        skip: (page - 1) * limit,
      })
      : await Listing.find(feedFilter)
        .populate('seller', 'name avatar')
        .sort(sortOption)
        .limit(limit)
        .skip((page - 1) * limit);

    const total = await Listing.countDocuments(feedFilter);

    res.json({
      listings: listings.map((l) => {
        const doc = l.toObject ? l.toObject() : l;
        doc.boosted = doc.boost && doc.boost.active === true;
        return doc;
      }),
      totalPages: Math.ceil(total / limit),
      currentPage: page,
      total,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/users/:id - Get user profile
//
// PUBLIC endpoint (no auth): anyone can look up any id. It must therefore
// return only the public profile — the seller-facing fields the client
// renders. Returning the user document minus `password` leaked the account's
// email, phone, shipping address, balance, payout/bank details, legal/tax
// data and the email-verification token to any visitor. The owner's account
// data lives behind the authenticated GET /api/users/me.
const PUBLIC_PROFILE_FIELDS = [
  'name', 'avatar', 'bio', 'location', 'closetName', 'socialLinks',
  'stats', 'isVerified', 'createdAt', 'followers', 'following',
].join(' ');

// Public subset of the seller stats: the numbers the profile UI shows.
// Purchases and internal trust data (strikes) stay private.
const publicStats = (stats) => ({
  totalSales: stats?.totalSales || 0,
  avgRating: stats?.avgRating || 0,
  ratingCount: stats?.ratingCount || 0,
  responseRate: stats?.responseRate || 0,
  shipTime: stats?.shipTime || 0,
});

router.get('/:id', async (req, res) => {
  try {
    // A deleted account keeps its row (historical orders reference it) but has
    // no public profile: serving one advertised an anonymized shell as a
    // seller and exposed the account's follow graph.
    // Suspended accounts are not public profiles: serving one advertised a
    // seller buyers can never follow, open or buy from.
    const user = await User.findOne({
      _id: req.params.id,
      deletedAt: null,
      role: { $ne: 'suspended' },
    }).select(PUBLIC_PROFILE_FIELDS);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Must match the public closet exactly (active, in stock, unsold).
    // Counting every unsold listing inflated the public profile with the
    // seller's drafts, paused and soft-deleted items.
    // Same market as the closet below it: in a domestic-only market a foreign
    // seller's closet is empty, so the profile must not count items the
    // shopper cannot open (the header said "12 items" above an empty closet).
    const listingsCount = await Listing.countDocuments(withCountryVisibility({
      seller: user._id,
      sold: false,
      status: 'active',
      available: true,
      quantity: { $gt: 0 },
    }, await visibilityCountry(req)));

    const profile = user.toObject();
    profile.stats = publicStats(profile.stats);

    // Follow arrays keep a suspended or anonymized account so the graph is not
    // silently rewritten, but the public profile must show only real people.
    // The follower/following endpoints below already hide them; populating the
    // raw arrays here advertised a "Deleted User" as a follower.
    const followIds = [...(profile.followers || []), ...(profile.following || [])].map(String);
    const followPeople = followIds.length
      ? await User.find({
        _id: { $in: followIds },
        deletedAt: null,
        role: { $ne: 'suspended' },
      }).select('name avatar').lean()
      : [];
    const followById = new Map(followPeople.map((person) => [String(person._id), person]));
    profile.followers = (profile.followers || []).map((id) => followById.get(String(id))).filter(Boolean);
    profile.following = (profile.following || []).map((id) => followById.get(String(id))).filter(Boolean);

    res.json({ user: profile, listingsCount });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/users/:id/follow - Toggle follow
router.post('/:id/follow', auth, async (req, res) => {
  try {
    // Object ids are hex, so the same id can arrive upper-cased; a plain string
    // comparison missed it and the account followed itself.
    if (String(req.params.id).toLowerCase() === String(req.user._id)) {
      return res.status(400).json({ message: 'Cannot follow yourself' });
    }

    // Following a deleted account wrote a follower onto an anonymized row and
    // a "Deleted User" entry into the follower's following list.
    const targetUser = await User.findOne({
      _id: req.params.id,
      deletedAt: null,
      role: { $ne: 'suspended' },
    });
    if (!targetUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    const targetId = targetUser._id;
    // ObjectId arrays do not match a string with Array#includes, so the old
    // read-then-toggle path treated every follow as new and pushed duplicate
    // followers on each click.
    const current = await User.findById(req.user._id).select('following');
    const wasFollowing = (current?.following || []).some((id) => String(id) === String(targetId));
    // Claim THIS transition, not "whatever transition is still possible". A
    // duplicate request (double click, retry, second tab) previously lost the
    // follow claim, fell into the unfollow branch and immediately undid the
    // follow it had just created while the seller kept the notification.
    const claim = await User.findOneAndUpdate(
      wasFollowing
        ? { _id: req.user._id, following: targetId }
        : { _id: req.user._id, following: { $ne: targetId } },
      wasFollowing
        ? { $pull: { following: targetId } }
        : { $addToSet: { following: targetId } },
      { new: true },
    ).select('_id');

    if (claim) {
      if (wasFollowing) {
        await User.updateOne({ _id: targetId }, { $pull: { followers: req.user._id } });
        // An unfollow must also retract the "started following you" notice:
        // a burst of two taps (follow, then unfollow) otherwise left the
        // seller told about a follower who is not on their follower list.
        await User.updateOne(
          { _id: targetId },
          { $pull: { notifications: { type: 'follow', from: req.user._id } } },
        );
      } else {
        await User.updateOne({ _id: targetId }, { $addToSet: { followers: req.user._id } });
        await User.updateOne(
          { _id: targetId },
          {
            $push: {
              notifications: {
                $each: [{
                  type: 'follow',
                  from: req.user._id,
                  message: `${req.user.name} started following you`,
                }],
                $position: 0,
              },
            },
          },
        );
      }
    }

    // A request that lost the claim performed no transition; it reports the
    // state the winner established.
    const [freshSelf, freshTarget] = await Promise.all([
      User.findById(req.user._id).select('following'),
      User.findById(targetId).select('followers'),
    ]);
    res.json({
      following: (freshSelf?.following || []).some((id) => String(id) === String(targetId)),
      followersCount: freshTarget?.followers?.length || 0,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/users/:id/followers
// Follow-graph arrays are unbounded on the write side ($addToSet from likes,
// follows, imports), so populating one dumped a seller's entire follower list
// into a single response. Page through the id array and fetch only that page.
const listFollowGraph = async (req, res, field) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), 200);

    // Deleted accounts stay in the followers array so their follow graph is
    // not silently rewritten, but they must not be rendered as people. A
    // suspended account has no public profile (GET /users/:id answers 404), so
    // serving its follower/following lists advertised a graph the owner of the
    // account could not show.
    const owner = await User.findOne({
      _id: req.params.id,
      deletedAt: null,
      role: { $ne: 'suspended' },
    }).select(field);
    if (!owner) {
      return res.status(404).json({ message: 'User not found' });
    }

    const ids = (owner[field] || []).slice((page - 1) * limit, page * limit);
    if (!ids.length) return res.json([]);

    const people = await User.find({
      _id: { $in: ids },
      deletedAt: null,
      role: { $ne: 'suspended' },
    }).select('name avatar bio').lean();

    const byId = new Map(people.map((person) => [String(person._id), person]));
    return res.json(ids.map((id) => byId.get(String(id))).filter(Boolean));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Server error' });
  }
};

router.get('/:id/followers', (req, res) => listFollowGraph(req, res, 'followers'));

// GET /api/users/:id/following
router.get('/:id/following', (req, res) => listFollowGraph(req, res, 'following'));

// GET /api/users/:id/closet - Get user's closet listings
router.get('/:id/closet', async (req, res) => {
  try {
    const { sort, page = 1, limit = 20 } = req.query;
    // Aggregations do not cast query values through the schema, so the seller
    // id has to be an ObjectId before it reaches the price-sort pipeline.
    const mongoose = require('mongoose');
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid user id' });
    }
    const sellerId = new mongoose.Types.ObjectId(String(req.params.id));
    let sortOption = { createdAt: -1 };
    if (sort === 'price_low') sortOption = { price: 1 };
    else if (sort === 'price_high') sortOption = { price: -1 };
    else if (sort === 'popular') sortOption = { likesCount: -1 };
    else if (sort === 'newest') sortOption = { createdAt: -1 };

    // Clamp pagination like the marketplace feed: page >= 1 (no negative
    // skip → no 500s) and limit bounded (no unbounded collection dumps).
    const pageNum = Math.max(1, Math.min(Number(page) || 1, 100));
    const limitNum = Math.max(1, Math.min(Number(limit) || 20, 50));

    // The public closet must show exactly what the profile count counts:
    // active, unsold, in-stock listings. Drafts previously leaked here.
    const closetFilter = withCountryVisibility({
      seller: sellerId,
      status: 'active',
      sold: false,
      available: true,
      quantity: { $gt: 0 },
    }, await visibilityCountry(req));

    // Price sorts compare USD value (see utils/usdPriceSort): raw numbers mix
    // currencies and put a €100 item below a $105 one.
    const listings = (sort === 'price_low' || sort === 'price_high')
      ? await sortByUsdPrice(Listing, {
        filter: closetFilter,
        direction: sort === 'price_low' ? 1 : -1,
        limit: limitNum,
        skip: (pageNum - 1) * limitNum,
      })
      : await Listing.find(closetFilter)
        .populate('seller', 'name avatar')
        .sort(sortOption)
        .limit(limitNum)
        .skip((pageNum - 1) * limitNum);

    const total = await Listing.countDocuments(closetFilter);

    res.json({
      listings,
      totalPages: Math.ceil(total / limitNum),
      currentPage: pageNum,
      total,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/users/:id/notifications
router.get('/:id/notifications', auth, async (req, res) => {
  try {
    // Object ids are hex, so the same id can arrive upper-cased; a plain
    // string comparison told the owner of the account "Not authorized".
    if (String(req.params.id).toLowerCase() !== String(req.user._id).toLowerCase()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Paginated like GET /api/notifications. The array is unbounded on the
    // write side ($push from likes/follows/comments/price drops), so this route
    // used to serialise a seller's entire history in one response.
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid user id' });
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), 100);

    // Newest first. Different writers push (some at position 0, some at the
    // end), so the stored array is not ordered; slicing it served page 1 as the
    // OLDEST notifications while GET /api/notifications sorted newest-first.
    // Sort and page in the database so the response stays bounded.
    const counted = await User.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(req.params.id) } },
      { $project: { count: { $size: { $ifNull: ['$notifications', []] } } } },
    ]);
    const total = counted[0] ? counted[0].count : 0;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const currentPage = Math.min(page, totalPages);

    const exists = await User.exists({ _id: req.params.id });
    if (!exists) {
      return res.status(404).json({ message: 'User not found' });
    }

    const pageRows = await User.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(req.params.id) } },
      { $project: { notifications: { $ifNull: ['$notifications', []] } } },
      { $unwind: '$notifications' },
      { $sort: { 'notifications.createdAt': -1, 'notifications._id': -1 } },
      { $skip: (currentPage - 1) * limit },
      { $limit: limit },
    ]);
    const rows = pageRows.map((row) => row.notifications);

    // Populate by hand: the same page shape as before, but only for the rows
    // on this page instead of loading the whole array.
    const fromIds = rows.map((notification) => notification.from).filter(Boolean);
    const listingIds = rows.map((notification) => notification.listing).filter(Boolean);
    const [people, listings] = await Promise.all([
      fromIds.length
        ? User.find({ _id: { $in: fromIds } }).select('name avatar').lean()
        : [],
      listingIds.length
        ? Listing.find({ _id: { $in: listingIds } }).select('title images price').lean()
        : [],
    ]);
    const peopleById = new Map(people.map((person) => [String(person._id), person]));
    const listingsById = new Map(listings.map((listing) => [String(listing._id), listing]));
    const notifications = rows.map((notification) => ({
      ...notification,
      from: notification.from ? peopleById.get(String(notification.from)) || null : notification.from,
      listing: notification.listing
        ? listingsById.get(String(notification.listing)) || null
        : notification.listing,
    }));

    res.json({
      notifications,
      pagination: {
        total,
        totalPages,
        currentPage,
        limit,
        hasMore: currentPage < totalPages,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/users/:id/notifications/read
router.put('/:id/notifications/read', auth, async (req, res) => {
  try {
    if (String(req.params.id).toLowerCase() !== String(req.user._id).toLowerCase()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const user = await User.findById(req.params.id);
    user.notifications.forEach((n) => { n.read = true; });
    await user.save();

    res.json({ message: 'Notifications marked as read' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;