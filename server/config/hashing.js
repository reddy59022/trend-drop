/**
 * Password-hash cost factor.
 *
 * bcryptjs is pure JavaScript, so cost 10 burns ~120ms of CPU per password.
 * The suite creates thousands of users (one per helper call), and hashing alone
 * was a large slice of the run time. Tests therefore hash at a low cost; the
 * override is honoured ONLY when NODE_ENV=test, so a stray BCRYPT_ROUNDS in a
 * real environment can never weaken a deployed password hash.
 *
 * The constant is read per call (not at module load) so a suite can prove the
 * production default without mutating the live process environment.
 */
const DEFAULT_ROUNDS = 10;
// bcrypt's own minimum is 4; anything above 15 is pointless and slow.
const MIN_ROUNDS = 4;
const MAX_ROUNDS = 15;

const bcryptRounds = (env = process.env) => {
  if (!env || env.NODE_ENV !== 'test') return DEFAULT_ROUNDS;
  const raw = Number(env.BCRYPT_ROUNDS);
  if (!Number.isInteger(raw) || raw < MIN_ROUNDS || raw > MAX_ROUNDS) return DEFAULT_ROUNDS;
  return raw;
};

module.exports = { bcryptRounds, DEFAULT_ROUNDS, MIN_ROUNDS, MAX_ROUNDS };
