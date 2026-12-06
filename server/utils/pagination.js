// Robust Pagination Utility for million-user scale
// Supports cursor-based and offset-based pagination

const { isValidObjectId } = require('./validators');

const paginate = async (Model, {
  page = 1,
  limit = 20,
  maxLimit = 50,
  sort = { createdAt: -1 },
  filter = {},
  populate = null,
  select = null,
  lean = true,
  cursor = null, // For cursor-based pagination
} = {}) => {
  // Enforce limits
  const safeLimit = Math.min(Math.max(1, parseInt(limit) || 20), parseInt(maxLimit) || 50);
  const requestedPage = Math.max(1, parseInt(page) || 1);

  let total, docs, hasMore, effectivePage;

  if (cursor) {
    // Cursor-based pagination (better for infinite scroll on mobile).
    // NEVER mutate the caller's filter — it is reused across every page of an
    // infinite scroll.
    //
    // The cursor must follow the SORT KEY, not just _id: filtering `_id > cursor`
    // while sorting by createdAt skipped every row whose createdAt order
    // disagreed with its ObjectId order (restored, backfilled or seeded rows).
    // The last row of the previous page supplies both its sort value and its
    // _id, so the next page resumes exactly after it — with _id as the stable
    // tie-breaker for equal sort values.
    const sortEntries = Object.entries(sort || {});
    const [sortField, sortDirection] = sortEntries[0] || ['_id', -1];
    const direction = Number(sortDirection) < 0 ? -1 : 1;
    const comparison = direction < 0 ? '$lt' : '$gt';

    // A malformed cursor (`?cursor=abc`) is compared against the ObjectId
    // `_id` path below, which made Mongoose throw a CastError and the request
    // answer 500. A client typo is an empty window, not a server fault.
    if (!isValidObjectId(cursor)) {
      const emptyTotal = await Model.countDocuments(filter);
      return {
        docs: [],
        pagination: {
          total: emptyTotal,
          totalPages: Math.ceil(emptyTotal / safeLimit),
          currentPage: 1,
          limit: safeLimit,
          hasMore: false,
          hasNextPage: false,
          hasPrevPage: false,
          nextPage: null,
          prevPage: null,
        },
        nextCursor: null,
      };
    }

    let cursorDoc = null;
    try {
      cursorDoc = await Model.findById(cursor).select(sortField === '_id' ? '_id' : `${sortField} _id`).lean();
    } catch (e) {
      cursorDoc = null;
    }

    let cursorFilter;
    if (!cursorDoc) {
      // Unknown cursor: return nothing for the cursor window rather than the
      // whole collection (an invalid cursor must never restart from the top).
      cursorFilter = { ...filter, _id: { [comparison]: cursor } };
    } else if (sortField === '_id') {
      cursorFilter = { $and: [filter, { _id: { [comparison]: cursorDoc._id } }] };
    } else {
      const sortValue = cursorDoc[sortField];
      cursorFilter = {
        $and: [
          filter,
          sortValue === undefined || sortValue === null
            ? { _id: { [comparison]: cursorDoc._id } }
            : {
              $or: [
                { [sortField]: { [comparison]: sortValue } },
                { [sortField]: sortValue, _id: { [comparison]: cursorDoc._id } },
              ],
            },
        ],
      };
    }
    docs = await Model.find(cursorFilter)
      .sort(sort)
      .limit(safeLimit + 1) // Fetch one extra to check if there are more
      .populate(populate || '')
      .select(select || '')
      .lean(lean);

    hasMore = docs.length > safeLimit;
    if (hasMore) docs.pop(); // Remove the extra doc

    // total is the TOTAL number of items matching the caller's filter (NOT
    // the post-cursor remainder), so a UI can render a stable 1-20 of N
    // while scrolling instead of watching N shrink on every page.
    total = await Model.countDocuments(filter);
    effectivePage = 1; // Cursor-based doesn't use page numbers
  } else {
    // Offset-based pagination (better for page numbers)
    // CRITICAL FIX: First get total count to calculate totalPages
    total = await Model.countDocuments(filter);
    
    // Calculate totalPages and clamp page to valid range
    const totalPages = Math.ceil(total / safeLimit);
    effectivePage = Math.min(requestedPage, Math.max(1, totalPages));
    
    // Now fetch documents with the clamped page
    const skip = (effectivePage - 1) * safeLimit;
    
    docs = await Model.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(safeLimit)
      .populate(populate || '')
      .select(select || '')
      .lean(lean);

    hasMore = skip + docs.length < total;
  }

  const totalPages = Math.ceil(total / safeLimit);
  // In cursor mode effectivePage is always 1, so `1 < totalPages` stayed true
  // on the final window and told infinite-scroll clients to keep asking for a
  // page that no longer exists. The cursor window is authoritative: if there
  // is no next row, there is no next page.
  const hasNextPage = cursor ? hasMore : effectivePage < totalPages;

  return {
    docs,
    pagination: {
      total,
      totalPages,
      currentPage: effectivePage,
      limit: safeLimit,
      hasMore,
      hasNextPage,
      hasPrevPage: effectivePage > 1,
      nextPage: hasNextPage ? effectivePage + 1 : null,
      prevPage: effectivePage > 1 ? effectivePage - 1 : null,
    },
    // Always returned: the FIRST page is requested without a cursor, so a
    // client could never start an infinite scroll if the cursor only existed
    // on later pages.
    nextCursor: docs.length > 0 ? docs[docs.length - 1]._id : null,
  };
};

// Paginate Mongoose query result
const paginateResult = (docs, total, page, limit) => {
  const totalPages = Math.ceil(total / limit);
  // CRITICAL FIX: Clamp page to valid range
  const effectivePage = Math.min(page, Math.max(1, totalPages));
  
  return {
    docs,
    pagination: {
      total,
      totalPages,
      currentPage: effectivePage,
      limit,
      hasMore: effectivePage < totalPages,
      hasNextPage: effectivePage < totalPages,
      hasPrevPage: effectivePage > 1,
      nextPage: effectivePage < totalPages ? effectivePage + 1 : null,
      prevPage: effectivePage > 1 ? effectivePage - 1 : null,
    },
  };
};

module.exports = { paginate, paginateResult };