const axios = require('axios');
const Trend = require('../models/Trend');

// Fetch trending posts from X/Twitter
const fetchTrends = async () => {
  try {
    // Replace with actual X API call or Grok API
    const response = await axios.post('https://api.x.ai/trends', {
      query: 'fashion OR style OR outfit',
      count: 50,
      from_date: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    }, {
      headers: {
        'Authorization': `Bearer ${process.env.X_API_KEY}`,
        'Content-Type': 'application/json',
      },
      // No timeout meant a hung provider blocked the refresh indefinitely.
      timeout: 10000,
    });

    const posts = Array.isArray(response.data && response.data.posts) ? response.data.posts : [];
    const toCount = (value) => {
      const numeric = Number(value);
      return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
    };
    // `new Date('junk')` is an Invalid Date; assigning it to the required
    // `timestamp` path made the whole bulkWrite fail, so one malformed
    // provider row discarded every valid trend fetched alongside it.
    const toTimestamp = (value) => {
      const date = value ? new Date(value) : new Date();
      return Number.isNaN(date.getTime()) ? null : date;
    };
    // One post missing an id/author would fail the whole bulkWrite and lose
    // every other trend, so unusable rows are dropped instead.
    // A blank (or whitespace-only) text passed the string check and was stored
    // as a trend that renders as an empty card in every trend surface.
    const trends = posts
      .filter((post) => post && post.id !== undefined && post.id !== null
        && String(post.id).trim() && typeof post.text === 'string' && post.text.trim()
        && typeof post.author === 'string' && post.author.trim())
      .map((post) => {
        const likes = toCount(post.likes);
        const reposts = toCount(post.reposts);
        const replies = toCount(post.replies);
        const timestamp = toTimestamp(post.timestamp);
        // Drop an unusable row rather than lose the rest of the batch.
        if (!timestamp) return null;
        return {
          postId: String(post.id).slice(0, 200),
          // Bound what a third party can force into our documents.
          text: post.text.trim().slice(0, 2000),
          author: post.author.slice(0, 200),
          hashtags: Array.isArray(post.hashtags)
            ? post.hashtags.filter((tag) => typeof tag === 'string').slice(0, 30).map((tag) => tag.slice(0, 100))
            : [],
          likes,
          reposts,
          replies,
          views: toCount(post.views),
          timestamp,
          isViral: likes + reposts + replies > 1000,
        };
      })
      .filter(Boolean);

    if (trends.length === 0) return [];

    // Bulk upsert trends
    await Trend.bulkWrite(
      trends.map(trend => ({
        updateOne: {
          filter: { postId: trend.postId },
          update: { $set: trend },
          upsert: true,
        },
      }))
    );

    return trends;
  } catch (error) {
    console.error('Error fetching trends:', error.message);
    throw error;
  }
};

// Check if a post is viral
const isViral = (post) => {
  const count = (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
  };
  return count(post && post.likes) + count(post && post.reposts) + count(post && post.replies) > 1000;
};

module.exports = {
  fetchTrends,
  isViral,
};