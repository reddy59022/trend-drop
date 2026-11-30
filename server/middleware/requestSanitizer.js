/**
 * Global request sanitizer (defense in depth).
 *
 * JSON bodies can carry MongoDB operator keys (`$where`, `$ne`, `$gt`, …) and
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`). Routes
 * mostly validate their inputs, but one forgotten `findOne(req.body)` is
 * enough for an authentication bypass or a full-collection read, so the
 * boundary strips these keys before any router sees the request.
 *
 * Query strings are already collapsed to scalars by utils/validators, but the
 * same walk runs over them for consistency.
 *
 * Legitimate API clients never send operator keys in a request body — filters
 * travel as plain fields — so this is behavior-preserving for real traffic.
 */

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 12;
const MAX_NODES = 20000;

const isWalkable = (value) => value !== null && typeof value === 'object' && !Buffer.isBuffer(value);

/**
 * Recursively delete operator/prototype keys from a parsed body, query or
 * params object. Mutates in place and returns the same object.
 *
 * Throws a `code: 'PAYLOAD_TOO_COMPLEX'` error when the payload is deeper or
 * larger than any legitimate request, which the middleware turns into a 400
 * instead of letting a hostile payload burn CPU.
 */
const sanitizeRequestValue = (root) => {
  let nodes = 0;
  const seen = new WeakSet();

  const walk = (value, depth) => {
    if (!isWalkable(value)) return value;
    nodes += 1;
    if (depth > MAX_DEPTH || nodes > MAX_NODES) {
      const err = new Error('Request payload is too complex');
      err.code = 'PAYLOAD_TOO_COMPLEX';
      throw err;
    }
    // Parsed JSON cannot contain cycles, but guard anyway so a hand-built
    // object in a test or internal caller cannot hang the walk.
    if (seen.has(value)) return value;
    seen.add(value);

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        value[i] = walk(value[i], depth + 1);
      }
      return value;
    }

    for (const key of Object.keys(value)) {
      if (key.startsWith('$') || DANGEROUS_KEYS.has(key)) {
        delete value[key];
        continue;
      }
      value[key] = walk(value[key], depth + 1);
    }
    return value;
  };

  return walk(root, 0);
};

const sanitizeRequest = (req, res, next) => {
  try {
    sanitizeRequestValue(req.body);
    sanitizeRequestValue(req.params);
    sanitizeRequestValue(req.query);
  } catch (error) {
    if (error.code === 'PAYLOAD_TOO_COMPLEX') {
      return res.status(400).json({ message: 'Invalid request payload' });
    }
    throw error;
  }
  return next();
};

module.exports = { sanitizeRequest, sanitizeRequestValue };
