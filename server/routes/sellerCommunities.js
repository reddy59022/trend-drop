const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const SellerCommunity = require('../models/SellerCommunity');
const crypto = require('crypto');

// GET /api/seller-communities - Get all communities
router.get('/', auth, async (req, res) => {
  try {
    // inviteCode is the credential that unlocks a community. The public list
    // shipped it with every row, so any signed-in account could read the code
    // for an open community and keep it after the community turned private.
    const communities = await SellerCommunity.find({ isPrivate: false })
      .select('-inviteCode')
      .populate('members', 'name')
      .populate('moderators', 'name')
      .limit(50);
    res.json(communities);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch communities' });
  }
});

// POST /api/seller-communities - Create new community
router.post('/', auth, async (req, res) => {
  try {
    const { name, description, isPrivate } = req.body;

    // Hostile-input guard: `name` is a required String path, so a missing or
    // wrong-typed name was a ValidationError -> 500.
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ message: 'Community name is required' });
    }
    if (name.trim().length > 120) {
      return res.status(400).json({ message: 'Community name must be at most 120 characters' });
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    if (typeof description === 'string' && description.length > 1000) {
      return res.status(400).json({ message: 'Community description must be at most 1000 characters' });
    }
    if (isPrivate !== undefined && typeof isPrivate !== 'boolean') {
      return res.status(400).json({ message: 'isPrivate must be a boolean' });
    }

    const inviteCode = crypto.randomBytes(6).toString('hex').toUpperCase();
    
    const community = await SellerCommunity.create({
      name,
      description,
      isPrivate: isPrivate || false,
      inviteCode,
      members: [req.user._id],
      moderators: [req.user._id]
    });

    res.status(201).json(community);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create community' });
  }
});

// GET /api/seller-communities/:id - Get single community
router.get('/:id', auth, async (req, res) => {
  try {
    const community = await SellerCommunity.findById(req.params.id)
      .populate('members', 'name avatar')
      .populate('moderators', 'name');
    
    if (!community) {
      return res.status(404).json({ message: 'Community not found' });
    }
    if (community.isPrivate && !community.members.some(member => member._id.toString() === req.user._id.toString())) {
      return res.status(403).json({ message: 'You are not a member of this private community' });
    }

    res.json(community);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch community' });
  }
});

// POST /api/seller-communities/:id/join - Join a community
router.post('/:id/join', auth, async (req, res) => {
  try {
    const { inviteCode } = req.body;
    const community = await SellerCommunity.findById(req.params.id);
    
    if (!community) {
      return res.status(404).json({ message: 'Community not found' });
    }

    if (community.isPrivate && community.inviteCode !== inviteCode) {
      return res.status(403).json({ message: 'Invalid invite code' });
    }

    if (!community.members.some((member) => String(member) === String(req.user._id))) {
      await SellerCommunity.updateOne(
        { _id: community._id },
        { $addToSet: { members: req.user._id } },
      );
    }

    const joinedCommunity = await SellerCommunity.findById(community._id)
      .populate('members', 'name avatar')
      .populate('moderators', 'name');
    res.json(joinedCommunity);
  } catch (error) {
    res.status(500).json({ message: 'Failed to join community' });
  }
});

// POST /api/seller-communities/:id/challenges - Create challenge
// TDD R26: input contract. The schema stores `rewards` as a String, but the
// real client (e2e spec 17, SellerCommunities page) posts `rewards: []` —
// an array pushed into a String path CastErrors on save and surfaced as a
// 500 (previously "tolerated" by the E2E suite). Normalize incoming rewards
// to the schema shape, and reject missing/blank titles and malformed dates
// as 4xx client errors instead of letting Mongoose turn them into 500s.
router.post('/:id/challenges', auth, async (req, res) => {
  try {
    const { title, description, endDate, rewards } = req.body;

    if (title === undefined || title === null || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ message: 'Challenge title is required' });
    }
    // Bounded like every other user-supplied text field: the schema has no
    // maxlength here, so a client could store an arbitrarily large title.
    if (title.trim().length > 120) {
      return res.status(400).json({ message: 'Challenge title must be at most 120 characters' });
    }
    if (description !== undefined && description !== null
      && (typeof description !== 'string' || description.length > 500)) {
      return res.status(400).json({ message: 'Challenge description must be a string of at most 500 characters' });
    }

    let normalizedEndDate = endDate;
    if (endDate !== undefined && endDate !== null) {
      const parsed = new Date(endDate);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ message: 'endDate must be a valid date' });
      }
      // A challenge that already ended can never be completed; it used to be
      // accepted and then sat permanently expired in the community. A short
      // grace covers a client sending "now" (the request takes a moment to
      // arrive) without accepting an end date that is genuinely in the past.
      if (parsed.getTime() < Date.now() - 60 * 1000) {
        return res.status(400).json({ message: 'endDate must be in the future' });
      }
      normalizedEndDate = parsed;
    }

    // rewards: accept array (joined), string (as-is), any scalar (String()),
    // and nullish ('') — never a shape the String schema cannot store.
    let normalizedRewards = '';
    if (Array.isArray(rewards)) {
      normalizedRewards = rewards.filter((r) => r !== undefined && r !== null).map((r) => String(r)).join(', ');
    } else if (rewards !== undefined && rewards !== null) {
      normalizedRewards = typeof rewards === 'string' ? rewards : String(rewards);
    }

    const community = await SellerCommunity.findById(req.params.id);
    if (!community) {
      return res.status(404).json({ message: 'Community not found' });
    }

    if (!community.moderators.includes(req.user._id)) {
      return res.status(403).json({ message: 'Only moderators can create challenges' });
    }

    community.challenges.push({
      title: title.trim(),
      description,
      endDate: normalizedEndDate,
      rewards: normalizedRewards,
    });
    await community.save();

    res.json(community);
  } catch (error) {
    console.error('Create challenge error:', error);
    res.status(500).json({ message: 'Failed to create challenge' });
  }
});

// POST /api/seller-communities/:id/achievements - Award achievement
router.post('/:id/achievements', auth, async (req, res) => {
  try {
    const { memberId, badge } = req.body;
    
    const community = await SellerCommunity.findById(req.params.id);
    if (!community) {
      return res.status(404).json({ message: 'Community not found' });
    }

    if (!community.moderators.includes(req.user._id)) {
      return res.status(403).json({ message: 'Only moderators can award achievements' });
    }

    if (typeof memberId !== 'string' || !require('mongoose').Types.ObjectId.isValid(memberId)) {
      return res.status(400).json({ message: 'memberId must be a valid user id' });
    }
    if (!community.members.some((id) => String(id) === String(memberId))) {
      return res.status(400).json({ message: 'Achievements can only be awarded to community members' });
    }
    if (typeof badge !== 'string' || !badge.trim()) {
      return res.status(400).json({ message: 'badge is required' });
    }
    if (badge.trim().length > 80) {
      return res.status(400).json({ message: 'badge must be at most 80 characters' });
    }

    // Repeating an award inflated the leaderboard count for the same badge.
    const duplicate = community.achievements.some(
      (entry) => String(entry.member) === String(memberId)
        && String(entry.badge) === badge.trim(),
    );
    if (duplicate) {
      return res.status(400).json({ message: 'This member already has that achievement' });
    }

    community.achievements.push({ member: memberId, badge: badge.trim() });
    await community.save();

    res.json(community);
  } catch (error) {
    res.status(500).json({ message: 'Failed to award achievement' });
  }
});

// GET /api/seller-communities/:id/leaderboard - Get community leaderboard
router.get('/:id/leaderboard', auth, async (req, res) => {
  try {
    const community = await SellerCommunity.findById(req.params.id)
      .populate('members', 'name')
      .populate('achievements.member', 'name');
    
    if (!community) {
      return res.status(404).json({ message: 'Community not found' });
    }

    // Private community membership is private. The detail route already hides
    // it; the leaderboard must not leak member names to arbitrary accounts.
    if (community.isPrivate && !community.members.some((member) => String(member?._id) === String(req.user._id))) {
      return res.status(403).json({ message: 'You are not a member of this private community' });
    }

    const leaderboard = community.members.map(member => ({
      member,
      achievements: community.achievements.filter(a => a.member && String(a.member._id) === String(member?._id)).length
    })).sort((a, b) => b.achievements - a.achievements);

    res.json(leaderboard);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch leaderboard' });
  }
});

module.exports = router;