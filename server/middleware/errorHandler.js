/**
 * Final Express error handler.
 *
 * Contract:
 *  - Malformed/oversized bodies are client errors (400/413), never 500.
 *  - Multer and malformed-ObjectId failures are 400.
 *  - Unexpected failures are logged server-side with their stack, but the
 *    client only ever receives a generic message in production. Echoing
 *    `err.message` leaked driver internals, file paths and occasionally query
 *    fragments to attackers.
 */

const BODY_PARSER_ERROR_TYPES = new Set([
  'entity.parse.failed',
  'entity.too.large',
  'entity.verify.failed',
  'charset.unsupported',
  'encoding.unsupported',
]);

const errorHandler = (err, req, res, next) => {
  // Once the response has started, nothing can be sent: hand the error back to
  // Express (which destroys the socket for the incomplete request) instead of
  // calling res.status().json() and throwing ERR_HTTP_HEADERS_SENT.
  if (res.headersSent) {
    return next(err);
  }

  if (BODY_PARSER_ERROR_TYPES.has(err.type)) {
    const status = err.type === 'entity.too.large' ? 413 : 400;
    // Never log the body: it may carry credentials or PII.
    console.warn(`Rejected ${req.method} ${req.originalUrl}: ${err.type}`);
    return res.status(status).json({ message: 'Invalid request body' });
  }

  if (err.name === 'MulterError') {
    console.error(`Upload rejected for ${req.method} ${req.originalUrl}: ${err.code}`);
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ message: 'File is too large. Maximum size is 2MB' });
    }
    return res.status(400).json({ message: 'Invalid upload' });
  }

  if (err.name === 'CastError' || err.name === 'BSONError' || err.name === 'BSONTypeError') {
    return res.status(400).json({ message: 'Invalid ID', param: err.path || 'id' });
  }

  // A schema validation failure is the client's input being wrong (a missing
  // required field, an over-long string, a bad enum), not a broken service.
  // Reporting 500 told the user to retry and told monitoring to page someone.
  if (err.name === 'ValidationError' && err.errors && typeof err.errors === 'object') {
    const first = Object.values(err.errors)[0];
    console.warn(`Rejected ${req.method} ${req.originalUrl}: 400 ${first?.message || ''}`.trim());
    return res.status(400).json({
      message: first?.message || 'Invalid request',
      ...(first?.path ? { field: first.path } : {}),
    });
  }

  // A status attached by the thrower is a deliberate decision (a 413 from an
  // upload limit, a 429 from a limiter, a 409 from a conflict check). It used
  // to be discarded and every such error reached the client as a 500, which
  // also told monitoring the service was broken.
  const declared = Number(err.status || err.statusCode);
  const isClientError = Number.isInteger(declared) && declared >= 400 && declared < 500;

  if (isClientError) {
    console.warn(`Rejected ${req.method} ${req.originalUrl}: ${declared} ${err.message || ''}`.trim());
    return res.status(declared).json({ message: err.message || 'Invalid request' });
  }

  console.error(err && err.stack ? err.stack : err);

  const isProduction = process.env.NODE_ENV === 'production';
  return res.status(500).json({
    message: isProduction ? 'Internal Server Error' : (err.message || 'Internal Server Error'),
  });
};

module.exports = { errorHandler, BODY_PARSER_ERROR_TYPES };
