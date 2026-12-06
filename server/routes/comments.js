const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Comment = require('../models/Comment');
const Listing = require('../models/Listing');
const User = require('../models/User');
const { broadcastToListing, sendNotificationToUser } = require('../websocket');
const { isValidObjectId, asNumber } = require('../utils/validators');

// GET /api/comments/trending - Get trending hashtags (must be before /:listingId)
router.get('/trending', async (req, res) => {
  try {
    // Count in the database: loading every comment into memory made this
    // endpoint grow without bound as the comment collection grew.
    const trending = await Comment.aggregate([
      { $match: { hashtags: { $exists: true, $ne: [] } } },
      // Comments outlive their listing: without the join, tags that only exist
      // on a draft/deleted item kept naming (and ranking) hidden content.
      { $lookup: { from: 'listings', localField: 'listingId', foreignField: '_id', as: 'listing' } },
      { $unwind: '$listing' },
      { $match: { 'listing.status': { $nin: ['draft', 'deleted'] } } },
      { $unwind: '$hashtags' },
      { $group: { _id: '$hashtags', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 20 },
      { $project: { _id: 0, tag: '$_id', count: 1 } },
    ]);
    
    res.json(trending);
  } catch (error) {
    console.error('Trending error:', error);
    res.status(500).json({ message: 'Failed to fetch trending hashtags' });
  }
});

// GET /api/comments/hashtag/:tag - Get comments by hashtag (must be before /:listingId)
router.get('/hashtag/:tag', async (req, res) => {
  try {
    const { tag } = req.params;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 50) || 50, 50));
    
    // Join the listing so comments on drafts/deleted items cannot leak the
    // hidden item's title, images or price through the public tag feed.
    let comments = await Comment.aggregate([
      { $match: { hashtags: tag.toLowerCase() } },
      { $lookup: { from: 'listings', localField: 'listingId', foreignField: '_id', as: 'listing' } },
      { $unwind: '$listing' },
      { $match: { 'listing.status': { $nin: ['draft', 'deleted'] } } },
      { $sort: { createdAt: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $project: { listing: 0 } },
    ]);
    comments = await Comment.populate(comments, [
      { path: 'userId', select: 'name avatar' },
      { path: 'listingId', select: 'title images price' },
    ]);
    
    res.json({ comments });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch hashtag comments' });
  }
});

// GET /api/comments/:listingId - Get all comments for a listing
router.get('/:listingId', async (req, res) => {
  try {
    const { listingId } = req.params;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 50) || 50, 50));

    const listing = await Listing.findById(listingId).select('status');
    if (!listing || listing.status === 'draft' || listing.status === 'deleted') {
      return res.status(404).json({ message: 'Listing not found' });
    }
    
    const rawComments = await Comment.find({ listingId, parentId: null })
      .populate('userId', 'name avatar')
      .populate({ path: 'replies', populate: { path: 'userId', select: 'name avatar' } })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    // A viral comment can collect thousands of replies, and the populate shipped
    // every one of them on each render. Send the newest page plus the true count
    // so the client can offer "show all".
    const MAX_REPLIES = 50;
    const comments = rawComments.map((comment) => {
      const plain = comment.toObject();
      const replies = plain.replies || [];
      plain.replyCount = replies.length;
      if (replies.length > MAX_REPLIES) plain.replies = replies.slice(-MAX_REPLIES);
      return plain;
    });
    
    const total = await Comment.countDocuments({ listingId, parentId: null });
    
    res.json({
      comments,
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit), total },
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch comments' });
  }
});

// POST /api/comments/:listingId - Add a comment to a listing
router.post('/:listingId', auth, async (req, res) => {
  try {
    const { listingId } = req.params;
    const { text, parentId } = req.body;

    // Type check BEFORE .trim(): a non-string body ({text:123}) threw
    // "text.trim is not a function" and answered 500 for what is a 400.
    if (typeof text !== 'string' || text.trim().length === 0) {
      return res.status(400).json({ message: 'Comment text is required' });
    }

    const trimmedText = text.trim();
    if (trimmedText.length > 500) {
      return res.status(400).json({ message: 'Comment must be 500 characters or fewer' });
    }
    
    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Unpublished/removed listings are not publicly retrievable, so they must
    // not accept public interactions either (a draft comment leaked the
    // listing's existence and created social state for a hidden item).
    if (listing.status === 'draft' || listing.status === 'deleted') {
      return res.status(404).json({ message: 'Listing not found' });
    }
    
    // If it's a reply, validate parentId
    let parentComment = null;
    if (parentId) {
      if (!isValidObjectId(parentId)) {
        return res.status(400).json({ message: 'Invalid parentId' });
      }
      const parent = await Comment.findById(parentId);
      if (!parent) {
        return res.status(404).json({ message: 'Parent comment not found' });
      }
      if (parent.listingId.toString() !== listingId.toString()) {
        return res.status(400).json({ message: 'Parent comment belongs to a different listing' });
      }
      // Threads are rendered one level deep: a reply to a reply would be stored
      // with a parentId that the listing feed never expands, producing a
      // comment nobody can see.
      if (parent.parentId) {
        return res.status(400).json({ message: 'Replies can only be one level deep' });
      }
      parentComment = parent;
    }
    
    const comment = await Comment.create({
      listingId,
      userId: req.user._id,
      text: trimmedText,
      parentId: parentId || null,
    });
    
    // If it's a reply, add to parent's replies array
    if (parentId) {
      await Comment.findByIdAndUpdate(parentId, {
        $push: { replies: comment._id },
      });
    }
    
    const populated = await Comment.findById(comment._id)
      .populate('userId', 'name avatar');
    
    // Notify the people who care about this comment. A reply used to notify
    // only the seller, so the person it answered was never told.
    const notifyCommentAuthor = async (userId, message) => {
      const notification = {
        type: 'comment',
        from: req.user._id,
        listing: listing._id,
        message,
      };
      try {
        const recipient = await User.findById(userId);
        if (recipient) {
          recipient.notifications.unshift(notification);
          await recipient.save();
        }
        sendNotificationToUser(userId.toString(), notification);
      } catch (notifyError) {
        console.error('Comment notification error:', notifyError);
      }
    };
    const listingSellerId = listing.seller.toString();
    const actorId = req.user._id.toString();
    if (listingSellerId !== actorId) {
      await notifyCommentAuthor(listing.seller, `${req.user.name} commented on "${listing.title}"`);
    }
    if (parentComment
      && parentComment.userId.toString() !== actorId
      && parentComment.userId.toString() !== listingSellerId) {
      await notifyCommentAuthor(parentComment.userId, `${req.user.name} replied to your comment`);
    }
    
    // Realtime: everyone viewing this listing sees the new comment immediately
    broadcastToListing(listingId, 'comment:new', {
      listingId: listingId.toString(),
      comment: populated,
    });
    
    res.status(201).json(populated);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create comment' });
  }
});

// PUT /api/comments/:id/like - Like/unlike a comment
router.put('/:id/like', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(404).json({ message: 'Comment not found' });
    }

    // Atomic toggle. The previous read-modify-save let two taps (or two tabs)
    // append the SAME user twice, so a comment reported one person as two
    // likes; a stale save could also drop a like made in between.
    const liked = await Comment.findOneAndUpdate(
      { _id: id, likes: { $ne: req.user._id } },
      { $addToSet: { likes: req.user._id } },
      { new: true },
    );
    if (liked) {
      return res.json({ likes: liked.likes.length, liked: true });
    }

    const unliked = await Comment.findOneAndUpdate(
      { _id: id, likes: req.user._id },
      { $pull: { likes: req.user._id } },
      { new: true },
    );
    if (!unliked) {
      return res.status(404).json({ message: 'Comment not found' });
    }

    res.json({ likes: unliked.likes.length, liked: false });
  } catch (error) {
    res.status(500).json({ message: 'Failed to update like status' });
  }
});

// DELETE /api/comments/:id - Delete a comment (author or listing seller).
// Deleting a parent cascades to its full reply subtree so no orphaned
// children with dangling parentId references remain.
router.delete('/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;

    const comment = await Comment.findById(id);
    if (!comment) {
      return res.status(404).json({ message: 'Comment not found' });
    }

    const listing = await Listing.findById(comment.listingId);
    const isAuthor = comment.userId.toString() === req.user._id.toString();
    const isSeller = listing && listing.seller.toString() === req.user._id.toString();
    if (!isAuthor && !isSeller) {
      return res.status(403).json({ message: 'Not authorized to delete this comment' });
    }

    // Collect the full reply subtree (children, grandchildren, ...) via BFS.
    const toDelete = [comment._id];
    const queue = [comment._id];
    while (queue.length > 0) {
      const current = queue.shift();
      const children = await Comment.find({ parentId: current }).select('_id');
      for (const child of children) {
        toDelete.push(child._id);
        queue.push(child._id);
      }
    }

    // Detach the deleted threads from any surviving parent's replies array
    // (only the top-level delete target can have a surviving parent).
    if (comment.parentId) {
      await Comment.findByIdAndUpdate(comment.parentId, {
        $pull: { replies: { $in: toDelete } },
      });
    }

    await Comment.deleteMany({ _id: { $in: toDelete } });

    // Realtime: remove the comment for everyone viewing this listing
    broadcastToListing(comment.listingId, 'comment:deleted', {
      listingId: comment.listingId.toString(),
      commentId: id,
    });

    res.json({ message: 'Comment deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete comment' });
  }
});

module.exports = router;