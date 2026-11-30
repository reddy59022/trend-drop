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

  console.error(err && err.stack ? err.stack : err);

  const isProduction = process.env.NODE_ENV === 'production';
  return res.status(500).json({
    message: isProduction ? 'Internal Server Error' : (err.message || 'Internal Server Error'),
  });
};

module.exports = { errorHandler, BODY_PARSER_ERROR_TYPES };
