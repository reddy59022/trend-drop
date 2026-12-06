const { currencies } = require('../config/currencies');

/**
 * Ordering listings by "price" must compare what the items actually cost, not
 * the raw stored number: €100 is $108.70, so it belongs above a $105 listing.
 * Rates in config/currencies are units per USD, so a listing's USD value is
 * `price / rate`. MongoDB can only sort on a computed value through an
 * aggregation, so every price-sorted surface shares this pipeline.
 *
 * The unsorted value is never guessed: an unknown or missing currency is read
 * as USD (rate 1), matching how the rest of the platform treats a blank
 * currency, and zero-decimal (JPY, KRW, …) and three-decimal (KWD, BHD, …)
 * currencies need no special casing because only their rate is used.
 */
const usdPriceExpression = () => ({
  $divide: [
    { $ifNull: ['$price', 0] },
    {
      $switch: {
        branches: Object.keys(currencies).map((code) => ({
          case: { $eq: ['$currency', code] },
          then: currencies[code].rate || 1,
        })),
        default: 1,
      },
    },
  ],
});

const sellerLookupStages = () => ([
  {
    $lookup: {
      from: 'users',
      localField: 'seller',
      foreignField: '_id',
      as: '_seller',
      pipeline: [{ $project: { name: 1, avatar: 1 } }],
    },
  },
  { $unwind: { path: '$_seller', preserveNullAndEmptyArrays: true } },
  { $addFields: { seller: '$_seller' } },
]);

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * MongoDB only accepts 1/-1 in $sort. A caller passing 0, "asc" or a string
 * from the query produced an aggregation error (500 at the route) instead of
 * the intended order, so normalize to the only two valid values.
 */
const normalizeDirection = (direction) => {
  if (direction === -1 || direction === '-1' || direction === 'desc' || direction === 'descending') return -1;
  const numeric = Number(direction);
  return Number.isFinite(numeric) && numeric < 0 ? -1 : 1;
};

/** A positive integer, or `fallback` for missing/zero/negative/non-numeric. */
const positiveInt = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * Fetch listings ordered by their USD value.
 *
 * `project` is an inclusion projection when a caller wants a trimmed card
 * payload (the catalog does); without it every field is kept and only the
 * pipeline's temporary fields are removed. The seller is always attached the
 * way `populate('seller', 'name avatar')` would.
 */
const sortByUsdPrice = async (Model, {
  filter = {},
  direction = 1,
  limit = null,
  skip = 0,
  project = null,
  populateSeller = true,
} = {}) => {
  // A raw string in a $limit stage is an aggregation error, and 0 means "no
  // limit" to Mongo — either one turned a paged read into a 500 or the whole
  // catalog. Coerce before building the pipeline.
  const safeLimit = limit === null || limit === undefined ? null : positiveInt(limit, null);
  const safeSkip = Math.max(0, parseInt(skip, 10) || 0);
  const safeDirection = normalizeDirection(direction);
  const pipeline = [
    { $match: filter },
    { $addFields: { _priceUsd: usdPriceExpression() } },
    // _id keeps ties in a stable order so paging cannot repeat or skip a row.
    { $sort: { _priceUsd: safeDirection, _id: 1 } },
  ];
  if (safeSkip > 0) pipeline.push({ $skip: safeSkip });
  if (safeLimit) pipeline.push({ $limit: safeLimit });
  if (populateSeller) pipeline.push(...sellerLookupStages());
  pipeline.push({
    $project: project
      ? { ...project, ...(populateSeller ? { seller: 1 } : {}) }
      : { _priceUsd: 0, _seller: 0 },
  });
  return Model.aggregate(pipeline);
};

/** Same clamping and metadata as utils/pagination, ordered by USD value. */
const paginateByUsdPrice = async (Model, {
  filter = {},
  page = 1,
  limit = 20,
  direction = 1,
  project = null,
} = {}) => {
  // Same contract as utils/pagination: limit 1..MAX_LIMIT (default 20) and a
  // page >= 1. Previously the raw request values flowed straight into the
  // aggregation and the pagination metadata.
  const safeLimit = Math.min(positiveInt(limit, DEFAULT_LIMIT), MAX_LIMIT);
  const safePage = positiveInt(page, 1);
  const total = await Model.countDocuments(filter);
  const totalPages = Math.ceil(total / safeLimit);
  const effectivePage = Math.min(safePage, Math.max(1, totalPages));
  const skip = (effectivePage - 1) * safeLimit;

  const docs = await sortByUsdPrice(Model, { filter, direction, limit: safeLimit, skip, project });

  return {
    docs,
    pagination: {
      total,
      totalPages,
      currentPage: effectivePage,
      limit: safeLimit,
      hasMore: skip + docs.length < total,
      hasNextPage: effectivePage < totalPages,
      hasPrevPage: effectivePage > 1,
      nextPage: effectivePage < totalPages ? effectivePage + 1 : null,
      prevPage: effectivePage > 1 ? effectivePage - 1 : null,
    },
  };
};

module.exports = { usdPriceExpression, sortByUsdPrice, paginateByUsdPrice };
