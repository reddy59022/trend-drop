/**
 * Test kit for creating a return the way the app does: open a live-capture
 * session, then upload the frames with their capture times. Suites that used to
 * post image URLs must go through this, because a JSON image list is exactly
 * the attach-what-you-like path the server now refuses.
 */
const request = require('supertest');

const jpeg = (seed) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from(String(seed).padEnd(64, '.')),
]);

const openCaptureTicket = (app, token, transactionId) => request(app)
  .post('/api/returns/capture-ticket')
  .set('Authorization', `Bearer ${token}`)
  .send({ transactionId });

/**
 * Start a return request. With `photos: 0` no session is opened and no files are
 * sent, which is how a caller that forgot to capture gets the server's refusal.
 */
const createReturnWithEvidence = async (app, {
  token, transactionId, reason, description, photos = 1,
}) => {
  const req = request(app)
    .post('/api/returns')
    .set('Authorization', `Bearer ${token}`)
    // form-data only accepts strings/streams: an ObjectId field would be treated
    // as a stream and blow up inside superagent.
    .field('transactionId', String(transactionId))
    .field('reason', String(reason));
  if (description) req.field('description', String(description));

  if (photos > 0) {
    const ticket = await openCaptureTicket(app, token, transactionId);
    if (ticket.status === 201) {
      const captures = [];
      req.field('captureTicket', ticket.body.ticketId);
      for (let i = 0; i < photos; i += 1) {
        req.attach('images', jpeg(`${transactionId}-${i}-${Math.random()}`), {
          filename: `return-evidence-${i + 1}.jpg`,
          contentType: 'image/jpeg',
        });
        captures.push({ capturedAt: new Date().toISOString(), source: 'camera' });
      }
      req.field('captures', JSON.stringify(captures));
    }
  }
  // Await the supertest test here: callers need the response, and awaiting a
  // promise that resolves to a Test would hand back the request object instead.
  return req.then((res) => res);
};


/**
 * The order-level compatibility endpoint requires the same live capture as the
 * Returns Center, so tests that start a return from an order go through here.
 */
const requestOrderReturnWithEvidence = async (app, {
  token, transactionId, reason, description, condition, photos = 1,
}) => {
  const req = request(app)
    .post(`/api/orders/${transactionId}/request-return`)
    .set('Authorization', `Bearer ${token}`)
    .field('reason', String(reason));
  if (condition) req.field('condition', String(condition));
  if (description) req.field('description', String(description));

  if (photos > 0) {
    const ticket = await openCaptureTicket(app, token, transactionId);
    if (ticket.status === 201) {
      const captures = [];
      req.field('captureTicket', ticket.body.ticketId);
      for (let i = 0; i < photos; i += 1) {
        req.attach('images', jpeg(`${transactionId}-order-${i}-${Math.random()}`), {
          filename: `return-evidence-${i + 1}.jpg`,
          contentType: 'image/jpeg',
        });
        captures.push({ capturedAt: new Date().toISOString(), source: 'camera' });
      }
      req.field('captures', JSON.stringify(captures));
    }
  }
  return req.then((res) => res);
};

module.exports = {
  createReturnWithEvidence,
  requestOrderReturnWithEvidence,
  openCaptureTicket,
  jpeg,
};
