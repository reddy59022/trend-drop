const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const { asNumber, isValidObjectId } = require('../utils/validators');

// ===================== NOTIFICATIONS =====================
// GET /api/notifications - Get current user's notifications with optional unread count
router.get('/', auth, async (req, res) => {
  try {
    const { unread } = req.query;
    // Validate pagination input: a non-numeric or zero ?page must fall back to
    // page 1 (not an empty slice + NaN currentPage), and ?limit is clamped.
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.max(1, Math.min(asNumber(req.query.limit, 50) || 50, 100));
    const user = await User.findById(req.user._id)
      .populate('notifications.from', 'name avatar')
      .populate('notifications.listing', 'title images price');

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    let notifications = [...user.notifications].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Support the Navbar's unread count query: /api/notifications?limit=1&unread=true
    const unreadCount = notifications.filter(n => !n.read).length;

    if (unread === 'true' || unread === '1') {
      notifications = notifications.filter(n => !n.read);
    }

    const total = notifications.length;
    const start = (page - 1) * pageSize;
    const paged = notifications.slice(start, start + pageSize);

    // X-Total-Count is the pagination contract: the number of rows the current
    // filter would return. It used to carry the unread count, so a client
    // paging a mailbox of 40 notifications with 3 unread stopped after 3.
    res.setHeader('X-Total-Count', total);
    res.setHeader('X-Unread-Count', unreadCount);
    res.json({
      notifications: paged,
      unreadCount,
      total,
      totalPages: Math.ceil(total / pageSize),
      currentPage: page,
    });
  } catch (error) {
    console.error('Get notifications error:', error);
    res.status(500).json({ message: 'Failed to fetch notifications' });
  }
});

// GET /api/notifications/unread-count - Get unread notification count
router.get('/unread-count', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    const unreadCount = user.notifications.filter(n => !n.read).length;
    res.json({ unreadCount });
  } catch (error) {
    console.error('Get unread count error:', error);
    res.status(500).json({ message: 'Failed to fetch unread count' });
  }
});

// PUT /api/notifications/read - Mark all notifications as read
router.put('/read', auth, async (req, res) => {
  try {
    // Positional atomic update: load-then-save overwrote a notification that
    // arrived between the read and the write.
    const result = await User.updateOne(
      { _id: req.user._id },
      { $set: { 'notifications.$[].read': true } },
    );
    if (!result.matchedCount) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.json({ message: 'Notifications marked as read', unreadCount: 0 });
  } catch (error) {
    console.error('Mark notifications read error:', error);
    res.status(500).json({ message: 'Failed to mark notifications as read' });
  }
});

// PUT /api/notifications/:id/read - Mark a single notification as read
// The global assertObjectId middleware cannot see child-router params, so id
// routes validate themselves: a malformed id is a 400, never a CastError 500.
router.put('/:id/read', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid notification ID' });
    }
    const exists = await User.exists({ _id: req.user._id });
    if (!exists) {
      return res.status(404).json({ message: 'User not found' });
    }
    const updated = await User.updateOne(
      { _id: req.user._id, 'notifications._id': req.params.id },
      { $set: { 'notifications.$.read': true } },
    );
    if (!updated.matchedCount) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    const user = await User.findById(req.user._id).select('notifications.read');
    const unreadCount = user.notifications.filter(n => !n.read).length;
    res.json({ message: 'Notification marked as read', unreadCount });
  } catch (error) {
    console.error('Mark notification read error:', error);
    res.status(500).json({ message: 'Failed to mark notification as read' });
  }
});

// DELETE /api/notifications/:id - Delete a single notification
router.delete('/:id', auth, async (req, res) => {
  try {
    // DocumentArray#pull casts _id to ObjectId: an invalid id used to throw
    // a CastError and answer 500.
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid notification ID' });
    }
    const exists = await User.exists({ _id: req.user._id });
    if (!exists) {
      return res.status(404).json({ message: 'User not found' });
    }
    // The update filter matches the USER document, so neither matchedCount nor
    // the driver's write result distinguishes "notification removed" from
    // "notification never existed": an unknown id (or another account's) was
    // reported as deleted. Check the element itself first.
    const owns = await User.exists({ _id: req.user._id, 'notifications._id': req.params.id });
    if (!owns) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    await User.updateOne(
      { _id: req.user._id },
      { $pull: { notifications: { _id: req.params.id } } },
    );
    res.json({ message: 'Notification deleted' });
  } catch (error) {
    console.error('Delete notification error:', error);
    res.status(500).json({ message: 'Failed to delete notification' });
  }
});

module.exports = router;