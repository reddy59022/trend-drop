/**
 * The cross-border destination picker listed six hard-coded markets
 * (US, CA, GB, a non-country "EU", AU, JP). Sellers in Italy, Spain, the
 * Netherlands and everywhere else could not choose their own country, so
 * cross-border settings were effectively limited to those six.
 */
const request = require('supertest');
const app = require('../server');

describe('cross-border countries', () => {
  test('lists every configured country with its own currency', async () => {
    const res = await request(app).get('/api/cross-border/countries');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(90);

    const italy = res.body.find((c) => c.code === 'IT');
    expect(italy).toMatchObject({ code: 'IT', currency: 'EUR' });

    const hongKong = res.body.find((c) => c.code === 'HK');
    expect(hongKong).toMatchObject({ code: 'HK', currency: 'HKD' });

    // "EU" is not a country and made a seller's country invalid downstream.
    expect(res.body.find((c) => c.code === 'EU')).toBeUndefined();
  });
});
