import { defaultAvatar, timeAgo } from "../utils/helpers";
import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { FaHeart, FaComment, FaUserPlus, FaTag, FaShoppingBag, FaShareAlt, FaBell, FaCheck, FaEnvelope, FaDollarSign, FaStar, FaTrash } from 'react-icons/fa';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { toast } from 'react-toastify';

const Notifications = () => {
  const { user } = useAuth();
  const confirmDialog = useConfirm();
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed load used to fall through to the empty state, which told the
  // reader they had no notifications instead of that the request failed.
  const [error, setError] = useState(false);
  // One request at a time: a double click used to fire two PUTs.
  const [markingAll, setMarkingAll] = useState(false);

  useEffect(() => {
    if (!user) return;
    fetchNotifications();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  const fetchNotifications = async () => {
    setError(false);
    setLoading(true);
    try {
      const res = await api.get('/notifications');
      setNotifications(Array.isArray(res.data) ? res.data : (res.data?.notifications || []));
    } catch (error) {
      console.error(error);
      toast.error('Could not load notifications');
      setError(true);
    }
    setLoading(false);
  };

  const markAllRead = async () => {
    if (markingAll) return;
    setMarkingAll(true);
    try {
      await api.put('/notifications/read');
      // Functional update: the render-scope array is stale the moment a delete
      // or a single "mark read" lands, and writing it back resurrected rows.
      setNotifications(prev => prev.map(n => ({ ...n, read: true })));
      toast.success('All notifications marked as read');
    } catch (error) { toast.error('Failed to mark as read'); }
    finally { setMarkingAll(false); }
  };

  // DELETE /notifications/:id existed on the server but no screen offered it.
  const handleDelete = async (notification) => {
    const ok = await confirmDialog({
      title: 'Delete notification?',
      message: 'This notification will be removed from your list.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    const previousIndex = Math.max(0, notifications.findIndex((n) => n._id === notification._id));
    setNotifications((prev) => prev.filter((n) => n._id !== notification._id));
    try {
      await api.delete(`/notifications/${notification._id}`);
    } catch (error) {
      // Restore ONLY the row that failed, at its old position. Restoring a
      // render-time snapshot resurrected every notification deleted since —
      // including ones whose DELETE had already succeeded.
      setNotifications((prev) => {
        if (prev.some((n) => n._id === notification._id)) return prev;
        const next = [...prev];
        next.splice(Math.min(previousIndex, next.length), 0, notification);
        return next;
      });
      toast.error('Failed to delete notification');
    }
  };

  const getIcon = (type) => {
    switch (type) {
      case 'like': return <FaHeart size={16} />;
      case 'comment': return <FaComment size={16} />;
      case 'follow': return <FaUserPlus size={16} />;
      case 'offer': return <FaTag size={16} />;
      case 'sale': return <FaShoppingBag size={16} />;
      case 'share': return <FaShareAlt size={16} />;
      case 'purchase': return <FaDollarSign size={16} />;
      case 'shipping': return <FaEnvelope size={16} />;
      case 'review': return <FaStar size={16} />;
      case 'priceDrop': return <FaDollarSign size={16} />;
      case 'restock': return <FaShoppingBag size={16} />;
      default: return <FaBell size={16} />;
    }
  };

  // Semantic tone per notification type. The tint and glyph colour come from
  // the theme (globals.css --td-tone-*), so the same tile reads correctly on
  // dark cards instead of glowing with light-only neon pastels.
  const getIconTone = (type) => {
    const tones = { like: 'accent', comment: 'info', follow: 'cyan', offer: 'warning', sale: 'success', share: 'violet', purchase: 'success', shipping: 'info', review: 'warning', priceDrop: 'accent', restock: 'success' };
    return tones[type] || 'neutral';
  };

  const getNotificationLink = (notification) => {
    switch (notification.type) {
      case 'follow': {
        // A deleted account leaves no profile to open; sending the reader to
        // /profile/undefined is a dead end.
        const followerId = notification.from?._id || notification.from;
        return followerId ? `/profile/${followerId}` : '/search';
      }
      case 'like': case 'comment': case 'offer': case 'sale': case 'share':
      case 'priceDrop': case 'restock': {
        // The listing may have sold and been removed since the notification
        // was written; fall back to browsing instead of /listing/undefined.
        const listingId = notification.listing?._id;
        return listingId ? `/listing/${listingId}` : '/search';
      }
      // Order notifications existed only to mark themselves read and navigate
      // to '#': the purchase/shipping/review rows were dead ends.
      case 'purchase': case 'shipping': case 'review':
        return '/transactions';
      default: return '/transactions';
    }
  };

  if (!user) return (
    <div className="page-container">
      <div className="empty-state">
        <div className="empty-state-icon"><FaBell aria-hidden="true" /></div>
        <h2>Notifications</h2>
        <p>Sign in to view your notifications</p>
        <Link to="/login" className="btn btn-primary btn-lg">Sign In</Link>
      </div>
    </div>
  );

  if (loading) return (
    <div className="page-container">
      <h1 className="page-title">Notifications</h1>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {[...Array(5)].map((_, i) => (
          <div key={i} className="skeleton" style={{ height: 72, borderRadius: 'var(--td-radius-sm)' }} />
        ))}
      </div>
    </div>
  );

  // Opening a single notification clears its unread dot immediately and tells
  // the server; the endpoint existed but the page only ever marked all read.
  const markRead = (notification) => {
    if (notification.read) return;
    const setRead = (read) => setNotifications((prev) => prev.map((n) => (
      n._id === notification._id ? { ...n, read } : n
    )));
    setRead(true);
    api.put(`/notifications/${notification._id}/read`).catch(() => setRead(false));
  };

  const unreadCount = notifications.filter(n => !n.read).length;

  return (
    <div className="page-container">
      <div className="flex-between" style={{ marginBottom: 'var(--td-space-lg)' }}>
        <h1 className="page-title" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
          <FaBell /> Notifications
          {unreadCount > 0 && <span className="badge badge-primary">{unreadCount}</span>}
        </h1>
        {unreadCount > 0 && (
          <button className="btn btn-sm btn-outline" onClick={markAllRead} disabled={markingAll}>
            <FaCheck size={12} /> {markingAll ? 'Marking…' : 'Mark All Read'}
          </button>
        )}
      </div>

      {error ? (
        <div className="empty-state" role="alert">
          <h2>Could not load notifications</h2>
          <p>Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchNotifications()}>Try again</button>
        </div>
      ) : notifications.length === 0 ? (
        <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
          <div className="empty-state-icon"><FaBell aria-hidden="true" /></div>
          <h2>No notifications yet</h2>
          <p>When someone interacts with your listings, you'll see it here.</p>
          <Link to="/feed" className="btn btn-primary">Browse Listings</Link>
        </div>
      ) : (
        <div className="notifications-list" style={{ animation: 'fadeInUp 0.3s ease-out' }}>
          {notifications.map((notification, i) => (
            <div key={notification._id}
              className={`notification-item ${!notification.read ? 'unread' : ''}`}
              style={{ display: 'flex', alignItems: 'center', gap: 8, animationDelay: `${i * 0.03}s`, animation: 'fadeInUp 0.3s ease-out both' }}>
              <Link to={getNotificationLink(notification)}
                onClick={() => markRead(notification)}
                style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 0, color: 'inherit', textDecoration: 'none' }}>
                <div className={`td-notif-icon td-tone-${getIconTone(notification.type)}`}>
                  {getIcon(notification.type)}
                </div>
                <div className="notification-content">
                  <div className="notification-message">
                    <img src={notification.from?.avatar || defaultAvatar} alt="" className="notification-avatar" />
                    <p>{notification.message}</p>
                  </div>
                  <span className="notification-time">{timeAgo(notification.createdAt)}</span>
                </div>
                {notification.listing?.images?.[0] && (
                  <img src={notification.listing.images[0]} alt="" className="notification-listing-image" />
                )}
              </Link>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Delete notification"
                onClick={() => handleDelete(notification)}
              >
                <FaTrash size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default Notifications;