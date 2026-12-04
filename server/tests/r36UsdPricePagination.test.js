/**
 * R36 — paginateByUsdPrice / sortByUsdPrice never coerced or clamped page and
 * limit, despite the comment claiming "same clamping and metadata as
 * utils/pagination".
 *
 * Proven defects (server/utils/usdPriceSort.js):
 *   limit:'10'            -> aggregation stage {$limit:"10"} (Mongo error)
 *   limit:0               -> no $limit stage at all -> whole catalog in a page
 *   page:'abc',limit:'ten'-> pagination {totalPages:null, currentPage:null,
 *                                         limit:"ten"}
 */
const { paginateByUsdPrice, sortByUsdPrice } = require('../utils/usdPriceSort');

const fakeModel = (stages) => ({
  countDocuments: jest.fn(async () => 25),
  aggregate: jest.fn(async (pipeline) => {
    stages.push(...pipeline);
    return [];
  }),
});

const limitStage = (stages) => stages.find((s) => s && s.$limit);

describe('R36 USD price pagination clamping', () => {
  test('R36.25 a string limit is coerced to a number stage', async () => {
    const stages = [];
    const res = await paginateByUsdPrice(fakeModel(stages), { limit: '10', page: '1' });

    expect(limitStage(stages)).toEqual({ $limit: 10 });
    expect(res.pagination.limit).toBe(10);
  });

  test('R36.26 limit 0 does not return the entire catalog', async () => {
    const stages = [];
    await paginateByUsdPrice(fakeModel(stages), { limit: 0 });
    expect(limitStage(stages)).toEqual({ $limit: 20 });
  });

  test('R36.27 non-numeric page/limit produce sane numbers', async () => {
    const stages = [];
    const res = await paginateByUsdPrice(fakeModel(stages), { page: 'abc', limit: 'ten' });

    expect(res.pagination.limit).toBe(20);
    expect(res.pagination.currentPage).toBe(1);
    expect(res.pagination.totalPages).toBe(2);
  });

  test('R36.28 an oversized limit is capped', async () => {
    const stages = [];
    await paginateByUsdPrice(fakeModel(stages), { limit: 100000 });
    expect(limitStage(stages)).toEqual({ $limit: 50 });
  });

  test('R36.29 a negative page never produces a negative skip', async () => {
    const stages = [];
    const res = await paginateByUsdPrice(fakeModel(stages), { page: -5, limit: 10 });
    const skip = stages.find((s) => s && s.$skip);
    expect(skip === undefined ? 0 : skip.$skip).toBeGreaterThanOrEqual(0);
    expect(res.pagination.currentPage).toBe(1);
  });

  test('R36.30 sortByUsdPrice coerces a string limit', async () => {
    const stages = [];
    await sortByUsdPrice(fakeModel(stages), { limit: '5' });
    expect(limitStage(stages)).toEqual({ $limit: 5 });
  });
});
