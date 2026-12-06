import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { FaComment, FaHeart, FaReply, FaPaperPlane } from 'react-icons/fa';
import { toast } from 'react-toastify';
import { listFrom } from '../utils/payload';

const Comments = ({ listingId }) => {
  const { user } = useAuth();
  const [comments, setComments] = useState([]);
  const [newComment, setNewComment] = useState('');
  const [loading, setLoading] = useState(false);
  const [replyTo, setReplyTo] = useState(null);

  const fetchComments = useCallback(async () => {
    try {
      const res = await api.get(`/comments/${listingId}`);
      setComments(listFrom(res.data, ['comments']));
    } catch (error) {
      console.error('Failed to fetch comments', error);
      toast.error('Could not load comments');
    }
  }, [listingId]);

  useEffect(() => {
    fetchComments();
  }, [fetchComments]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!newComment.trim()) return;
    
    setLoading(true);
    try {
      const res = await api.post(`/comments/${listingId}`, {
        text: newComment,
        parentId: replyTo,
      });
      if (replyTo) {
        setComments(comments.map(c => 
          c._id === replyTo 
            ? { ...c, replies: [...(c.replies || []), res.data] }
            : c
        ));
      } else {
        setComments([res.data, ...comments]);
      }
      setNewComment('');
      setReplyTo(null);
    } catch (error) {
      console.error('Failed to post comment', error);
      toast.error('Could not post your comment');
    }
    setLoading(false);
  };

  const handleLike = async (commentId) => {
    try {
      await api.put(`/comments/${commentId}/like`);
      fetchComments();
    } catch (error) {
      console.error('Failed to like comment', error);
      toast.error('Could not like the comment');
    }
  };

  return (
    <div className="comments-section">
      <h3 style={{ marginBottom: 'var(--td-space-md)' }}>
        <FaComment /> Comments ({comments.length})
      </h3>
      
      {user && (
        <form onSubmit={handleSubmit} style={{ marginBottom: 'var(--td-space-lg)' }}>
          <div className="form-group">
            <textarea
              aria-label="Add a comment"
              value={newComment}
              onChange={(e) => setNewComment(e.target.value)}
              className="form-input"
              placeholder="Add a comment... Use #hashtags to join conversations"
              rows={3}
            />
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={loading || !newComment.trim()}
              style={{ marginTop: 'var(--td-space-sm)' }}
            >
              <FaPaperPlane /> Post Comment
            </button>
          </div>
        </form>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
        {comments.map(comment => (
          <div key={comment._id} className="glass-card" style={{ padding: 'var(--td-space-sm)' }}>
            <div style={{ display: 'flex', gap: 'var(--td-space-sm)' }}>
              {comment.userId?.avatar && (
                <img 
                  src={comment.userId.avatar} 
                  alt={comment.userId.name}
                  style={{ width: 40, height: 40, borderRadius: '50%' }}
                />
              )}
              <div style={{ flex: 1 }}>
                <strong>{comment.userId?.name}</strong>
                <p style={{ margin: 'var(--td-space-xs) 0' }}>{comment.text}</p>
                <div style={{ display: 'flex', gap: 'var(--td-space-sm)', alignItems: 'center' }}>
                  <button
                    onClick={() => handleLike(comment._id)}
                    className="btn btn-ghost btn-sm"
                    aria-label={`Like comment (${comment.likes?.length || 0} likes)`}
                  >
                    <FaHeart /> {comment.likes?.length || 0}
                  </button>
                  <button
                    onClick={() => setReplyTo(comment._id)}
                    className="btn btn-ghost btn-sm"
                  >
                    <FaReply /> Reply
                  </button>
                </div>
              </div>
            </div>
            {/* Replies are stored on the parent comment (and posted to the
                API) but were never rendered, so a reply looked lost the
                moment it was sent. Render the thread under its parent. */}
            {Array.isArray(comment.replies) && comment.replies.length > 0 && (
              <div
                className="comment-replies"
                style={{
                  marginLeft: 48,
                  marginTop: 'var(--td-space-sm)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--td-space-xs)',
                }}
              >
                {comment.replies.map((reply) => (
                  <div
                    key={reply._id}
                    className="comment-reply"
                    data-testid={`reply-${reply._id}`}
                    style={{ display: 'flex', gap: 'var(--td-space-sm)' }}
                  >
                    <div style={{ flex: 1 }}>
                      <strong>{reply.userId?.name || 'Anonymous'}</strong>
                      <p style={{ margin: '2px 0' }}>{reply.text}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export default Comments;