const express = require('express');
const router = express.Router();
const Message = require('../models/Message');
const Offer = require('../models/Offer');
const Listing = require('../models/Listing');
const User = require('../models/User');
const { auth } = require('../middleware/auth');
const pushService = require('../services/pushService');
const { asNumber, isValidObjectId } = require('../utils/validators');

// Message bodies are trimmed before they are stored: "   " used to pass the
// `!text` check, so a thread could gain a blank bubble (and the recipient a
// push with an empty body).
const MAX_MESSAGE_LENGTH = 5000;
// The conversation list ships recent context only; a busy seller with years of
// history otherwise downloads every message of every thread on each render.
const MESSAGES_PER_THREAD = 50;
const CONVERSATIONS_PAGE = 100;

// POST /api/messages - Start a conversation about a listing
router.post('/', auth, async (req, res) => {
  try {
    const { listingId, sellerId, recipientId, text } = req.body;
    const targetUserId = sellerId || recipientId;
    if (!text) return res.status(400).json({ message: 'Message text is required' });
    if (typeof text !== 'string') {
      return res.status(400).json({ message: 'Message text must be a string' });
    }
    const trimmedText = text.trim();
    if (!trimmedText) {
      return res.status(400).json({ message: 'Message text is required' });
    }
    if (trimmedText.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({ message: `Message text must be at most ${MAX_MESSAGE_LENGTH} characters` });
    }
    if (!targetUserId) return res.status(400).json({ message: 'Recipient is required' });
    if (req.user._id.toString() === targetUserId) {
      return res.status(400).json({ message: 'Cannot message yourself' });
    }
    if (!isValidObjectId(targetUserId)) {
      return res.status(400).json({ message: 'Invalid recipient' });
    }
    // Message documents are listing-scoped, so a missing or malformed listing
    // must be rejected before the create/save path can surface a Mongoose
    // validation error as a 500.
    if (!listingId || !isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Valid listingId is required' });
    }
    const listing = await Listing.findById(listingId).select('seller status');
    // A hidden listing cannot be messaged about either: every catalog read,
    // comment and price-history write refuses drafts/deleted items, and a
    // thread on one leaked its existence to the other party.
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    // The recipient must be a real account: a seller could otherwise open a
    // thread with any ObjectId, leaving a dangling participant that no one can
    // ever read or answer.
    const recipient = await User.findById(targetUserId).select('_id');
    if (!recipient) {
      return res.status(404).json({ message: 'Recipient not found' });
    }
    const listingSellerId = listing.seller.toString();
    const senderId = req.user._id.toString();
    // Buyers may only start a thread with the listing owner. The owner may
    // reply to any existing participant, so seller-originated replies are not
    // rejected merely because the recipient is not the listing seller.
    if (senderId !== listingSellerId && targetUserId.toString() !== listingSellerId) {
      return res.status(400).json({ message: 'Recipient must be the listing seller' });
    }
    // Deterministic thread identity. Two simultaneous first messages used to
    // both miss findOne and create separate conversations, splitting the chat.
    const threadKey = [String(listingId), [senderId, String(targetUserId)].sort().join(':')].join(':');
    let conversation = await Message.findOne({ threadKey });
    let created = false;

    if (!conversation) {
      // Backwards compatibility: a pre-existing thread has no threadKey yet.
      conversation = await Message.findOne({
        participants: { $all: [req.user._id, targetUserId] },
        listing: listingId,
      });
      if (conversation && !conversation.threadKey) {
        try {
          await Message.updateOne(
            { _id: conversation._id, threadKey: { $in: [null, ''] } },
            { $set: { threadKey } },
          );
        } catch (error) {
          if (error.code !== 11000) throw error;
          conversation = await Message.findOne({ threadKey });
        }
      }
    }

    if (conversation) {
      conversation = await Message.findOneAndUpdate(
        { _id: conversation._id },
        { $push: { messages: { sender: req.user._id, text: trimmedText } } },
        { new: true },
      );
    } else if (!created) {
      try {
        conversation = await Message.create({
          participants: [req.user._id, targetUserId],
          listing: listingId,
          threadKey,
          messages: [{ sender: req.user._id, text: trimmedText }],
        });
        created = true;
      } catch (error) {
        if (error.code !== 11000) throw error;
        // Another request won the insert; join its thread instead.
        conversation = await Message.findOneAndUpdate(
          { threadKey },
          { $push: { messages: { sender: req.user._id, text: trimmedText } } },
          { new: true },
        );
      }
    }
    if (!conversation) {
      return res.status(500).json({ message: 'Could not create conversation' });
    }
    await conversation.populate([
      { path: 'participants', select: 'name avatar' },
      { path: 'listing', select: 'title images price currency' },
      { path: 'messages.sender', select: 'name avatar' },
    ]);

    // TD-2.3: push the recipient so time-sensitive deals aren't missed.
    // Fire-and-forget safe: pushService never throws and is fully key-gated.
    await pushService.sendToUser(targetUserId, {
      category: 'messages',
      title: `New message from ${req.user.name}`,
      body: trimmedText,
      data: { type: 'message', conversationId: conversation._id.toString(), listingId: listingId.toString() },
    });

    // 201 only when a NEW conversation is created; 200 when appending to an
    // existing thread (REST semantics — callers can distinguish the two).
    res.status(created ? 201 : 200).json(conversation);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/messages/conversations - Get all user conversations grouped by person
router.get('/conversations', auth, async (req, res) => {
  try {
    // Bounded like every other list endpoint: the most recent threads only.
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, CONVERSATIONS_PAGE) || CONVERSATIONS_PAGE, 200));
    const conversations = await Message.find({ participants: req.user._id })
      .populate('participants', 'name avatar')
      .populate('listing', 'title images price currency')
      .populate('messages.sender', 'name avatar')
      .sort({ updatedAt: -1 })
      .limit(limit);

    // Group conversations by the other user (not by listing)
    const groupedByUser = {};
    
    conversations.forEach(c => {
      const otherUser = c.participants.find(p => p && p._id && p._id.toString() !== req.user._id.toString());
      if (!otherUser) return;
      
      const otherUserId = otherUser._id.toString();
      
      if (!groupedByUser[otherUserId]) {
        groupedByUser[otherUserId] = {
          _id: c._id, // Use the most recent conversation ID
          otherUser: otherUser,
          conversations: [],
          lastMessage: null,
          unreadCount: 0,
          updatedAt: c.updatedAt,
          listing: c.listing,
          listings: []
        };
      }
      
      const group = groupedByUser[otherUserId];
      
      // Add this conversation to the group
      group.conversations.push(c);
      
      // Track the most recent message across all conversations
      const lastMsg = c.messages[c.messages.length - 1];
      if (lastMsg && (!group.lastMessage || new Date(lastMsg.createdAt) > new Date(group.lastMessage.createdAt))) {
        group.lastMessage = lastMsg;
        group.updatedAt = c.updatedAt;
        group._id = c._id;
        group.listing = c.listing; // Listing context of the latest message
      }
      
      // Sum up unread counts (sender may be a deleted user → fall back to raw id)
      const unread = c.messages.filter(m => {
        if (m.read) return false;
        const senderId = m.sender && m.sender._id ? m.sender._id.toString() : String(m.sender);
        return senderId !== req.user._id.toString();
      }).length;
      group.unreadCount += unread;
      
      // Track listings
      if (c.listing && !group.listings.find(l => l._id.toString() === c.listing._id.toString())) {
        group.listings.push(c.listing);
      }
    });

    // Convert to array and sort by most recent activity
    const result = Object.values(groupedByUser)
      .map(g => {
        // Count before trimming, so the UI still reports the true totals.
        const messageCount = g.conversations.reduce((sum, c) => sum + c.messages.length, 0);
        const conversations = g.conversations.map((c) => {
          if (c.messages.length <= MESSAGES_PER_THREAD) return c;
          const plain = c.toObject();
          plain.messagesTotal = plain.messages.length;
          plain.messages = plain.messages.slice(-MESSAGES_PER_THREAD);
          return plain;
        });
        return {
          ...g,
          conversations,
          // UI helpers: how many items are discussed in this thread and total
          // message count, so the list can show "Re: X +1 more item".
          listingCount: g.listings.length,
          messageCount,
        };
      })
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

    res.json(result);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/messages/conversation/:userId - Get ALL messages with a user (across all listings)
router.get('/conversation/:userId', auth, async (req, res) => {
  try {
    // A self-addressed thread is never meaningful: `$all: [me, me]` matches
    // every thread the caller participates in, so asking for a conversation
    // with yourself used to return (and mark read) somebody else's thread.
    if (!isValidObjectId(req.params.userId)) {
      return res.status(400).json({ message: 'Invalid user ID' });
    }
    if (String(req.user._id) === String(req.params.userId)) {
      return res.status(400).json({ message: 'Cannot open a conversation with yourself' });
    }
    const conversations = await Message.find({
      participants: { $all: [req.user._id, req.params.userId] },
    })
      .populate('participants', 'name avatar')
      .populate('listing', 'title images price currency')
      .populate('messages.sender', 'name avatar')
      .sort({ updatedAt: 1 }); // Oldest first for chronological order

    if (!conversations.length) {
      return res.status(404).json({ message: 'Conversation not found' });
    }

    // Combine all messages from all conversations with this user
    const otherUser = conversations[0].participants.find(
      p => p && p._id && p._id.toString() !== req.user._id.toString()
    );

    const allMessages = [];
    const allListings = [];
    const offers = [];

    for (const conv of conversations) {
      // A conversation whose listing was removed still belongs to this thread.
      // Skipping it emptied the visible history while the inbox kept listing
      // the thread (and its unread count was cleared by the mark-read pass), so
      // the person opened a conversation that appeared to have been erased.
      // The messages are returned with no listing context instead.
      conv.messages.forEach(msg => {
        allMessages.push({
          ...msg.toObject(),
          listing: conv.listing || null,
          conversationId: conv._id
        });
      });

      // Track listings
      if (conv.listing && !allListings.find(l => l._id.toString() === conv.listing._id.toString())) {
        allListings.push(conv.listing);
      }

      // Offers are listing-scoped; with the listing gone there is none to show.
      if (!conv.listing) continue;

      // Get offers for this listing
      const offer = await Offer.findOne({
        listing: conv.listing._id || conv.listing,
        $or: [
          { buyer: req.user._id, seller: req.params.userId },
          { buyer: req.params.userId, seller: req.user._id },
        ],
      }).sort({ updatedAt: -1 });

      if (offer) {
        // Auto-expire if needed
        const now = new Date();
        if (offer.expiresAt && now > offer.expiresAt && 
            (offer.status === 'pending' || offer.status === 'countered' || offer.status === 'buyer_countered')) {
          offer.status = 'expired';
          await offer.save();
        }
        const listingPlain = typeof conv.listing.toObject === 'function' ? conv.listing.toObject() : conv.listing;
        offers.push({ ...offer.toObject(), listing: listingPlain });
      }
    }

    // Sort messages chronologically, then keep the most recent page: a long
    // thread used to serialise every message it had ever held.
    allMessages.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const messageLimit = Math.max(1, Math.min(asNumber(req.query.limit, 500) || 500, 1000));
    const totalMessages = allMessages.length;
    const pageMessages = allMessages.slice(-messageLimit);

    // Mark all messages as read
    for (const conv of conversations) {
      let hasUnread = false;
      conv.messages.forEach(m => {
        if (m.sender.toString() !== req.user._id.toString() && !m.read) {
          m.read = true;
          hasUnread = true;
        }
      });
      if (hasUnread) await conv.save();
    }

    res.json({
      _id: conversations[conversations.length - 1]._id,
      otherUser,
      messages: pageMessages,
      totalMessages,
      listings: allListings,
      offers: offers,
      conversationIds: conversations.map(c => c._id)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/messages/conversation/:userId/:listingId - Get messages for specific listing (legacy support)
router.get('/conversation/:userId/:listingId', auth, async (req, res) => {
  try {
    // The global ObjectId guard only inspects the first capture group of this
    // path shape, so both ids are validated here: otherwise a malformed
    // listingId reached Mongoose and threw a CastError (500).
    if (!isValidObjectId(req.params.userId) || !isValidObjectId(req.params.listingId)) {
      return res.status(400).json({ message: 'Invalid conversation or listing ID' });
    }
    const conversation = await Message.findOne({
      participants: { $all: [req.user._id, req.params.userId] },
      listing: req.params.listingId,
    }).populate('participants', 'name avatar')
      .populate('listing', 'title images price currency')
      .populate('messages.sender', 'name avatar');
    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
    
    // Attach active offer for this listing between these users
    const activeOffer = await Offer.findOne({
      listing: req.params.listingId,
      $or: [
        { buyer: req.user._id, seller: req.params.userId },
        { buyer: req.params.userId, seller: req.user._id },
      ],
      status: { $in: ['pending', 'countered', 'buyer_countered', 'accepted'] },
    }).sort({ updatedAt: -1 });
    
    const result = conversation.toObject();
    if (activeOffer) {
      result.offer = activeOffer.toObject();
      // Auto-expire offers past their 24h window
      const now = new Date();
      if (activeOffer.expiresAt && now > activeOffer.expiresAt && 
          (activeOffer.status === 'pending' || activeOffer.status === 'countered' || activeOffer.status === 'buyer_countered')) {
        activeOffer.status = 'expired';
        await activeOffer.save();
        result.offer.status = 'expired';
      }
    }
    
    res.json(result);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/messages/read/:conversationId
router.put('/read/:conversationId', auth, async (req, res) => {
  try {
    const conversation = await Message.findById(req.params.conversationId);
    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
    // Membership check: reading/marking another users' thread must not leak
    // or mutate it — strangers get 404 (same as missing) to avoid ID probing.
    if (!conversation.participants.some((p) => p.toString() === req.user._id.toString())) {
      return res.status(404).json({ message: 'Conversation not found' });
    }
    conversation.messages.forEach(m => {
      if (m.sender.toString() !== req.user._id.toString()) m.read = true;
    });
    await conversation.save();
    res.json({ message: 'Messages marked as read' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/messages/:conversationId - Send reply
router.post('/:conversationId', auth, async (req, res) => {
  try {
    const { text } = req.body;
    if (!text) return res.status(400).json({ message: 'Message text is required' });
    if (typeof text !== 'string') {
      return res.status(400).json({ message: 'Message text must be a string' });
    }
    const replyText = text.trim();
    if (!replyText) {
      return res.status(400).json({ message: 'Message text is required' });
    }
    if (replyText.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({ message: `Message text must be at most ${MAX_MESSAGE_LENGTH} characters` });
    }
    const conversation = await Message.findById(req.params.conversationId);
    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });
    // Membership check: only a participant may append to the thread.
    if (!conversation.participants.some((p) => p.toString() === req.user._id.toString())) {
      return res.status(403).json({ message: 'Not a participant in this conversation' });
    }
    conversation.messages.push({ sender: req.user._id, text: replyText });
    await conversation.save();
    await conversation.populate('messages.sender', 'name avatar');

    // TD-2.3: push the other participant on every reply.
    const recipientId = conversation.participants.find(
      (p) => p.toString() !== req.user._id.toString()
    );
    if (recipientId) {
      await pushService.sendToUser(recipientId, {
        category: 'messages',
        title: `New message from ${req.user.name}`,
        body: replyText,
        data: {
          type: 'message',
          conversationId: conversation._id.toString(),
          listingId: conversation.listing ? conversation.listing.toString() : '',
        },
      });
    }

    res.json(conversation.messages);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;