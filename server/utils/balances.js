/**
 * Atomic balance mutation helpers.
 *
 * WHY THIS EXISTS (revenue-integrity): the legacy money paths mutated
 * `user.balance.*` via read-modify-write (`seller.balance.available = x; await
 * seller.save()`). Under concurrency (two orders completing for the same
 * seller, a refund racing a payout, a retry double-crediting escrow) those
 * writes either (a) lose updates — silently destroying money, or (b) blow up
 * with Mongoose VersionError 500s *after* the money moved. Both are revenue
 * bugs: the seller is under- or over-paid and the platform eats the loss.
 *
 * Every helper here performs the balance change in ONE atomic
 * `updateOne` (either `$inc` or an aggregation pipeline so min/max clamps are
 * evaluated on the server against the current document). Balance math can
 * therefore never lose an update, no matter how many run concurrently.
 *
 * Conventions preserved from the legacy code:
 *   - pending/available/totalEarned clamps at 0 where the legacy code did
 *     (Math.max(0, ...)), EXCEPT the chargeback debit which intentionally
 *     allows a negative pending balance ("seller owes platform").
 *   - all amounts are 2-decimal rounded before being applied.
 */
const User = require('../models/User');
const { roundToCurrency } = require('./money');

// `(n + Number.EPSILON) * 100` only fixes representation error for POSITIVE
// amounts: adding epsilon to a negative moves it toward zero, so round2(-1.005)
// lost a cent (-1) while utils/money.roundToCurrency returned -1.01. Every
// money path now rounds through the one helper that handles sign correctly.
const round2 = (v) => {
  // `roundToCurrency` reads a numeric string (Number(amount)), but this guard
  // required an actual number and turned '12.34' into 0. A balance mutation fed
  // a numeric string — form input, a Decimal128 serialised to JSON — therefore
  // moved no money while reporting success. Non-numeric input is still 0.
  const n = typeof v === 'number' ? v : Number(v);
  return roundToCurrency(Number.isFinite(n) ? n : 0, 'USD');
};

/**
 * Release seller earnings: pending -= earnings (floor 0),
 * available += availableAmount, totalEarned += earnings.
 * Optional reserve tracking mirrors the legacy balance.reserve fields.
 *
 * `settlementKey` (normally the transaction id) makes the release
 * EXACTLY-ONCE. Completing an order is retryable — a failure in any step after
 * the release (buyer stats, the final status write, the payout record) clears
 * the claim so the next cron run / manual retry pays the seller. That retry
 * used to run this pipeline a second time and credit the seller twice, i.e.
 * the platform paid one sale twice and queued a second rolling-reserve payout.
 *
 * The key is written in the SAME single-document update as the balance change:
 * the `$ne` filter makes a second attempt match nothing, and because the marker
 * and the money move together there is no window in which the funds are out but
 * the marker is missing (which is what made the old claim-based guard
 * insufficient). Callers detect the no-op with settlementAlreadyApplied() and
 * then only skip the money, never the state transition.
 */
const releaseSellerEarnings = async (sellerId, { earnings, availableAmount, reserveAmount = 0, reserveRelease = null, settlementKey = null }) => {
  const earn = round2(earnings);
  const avail = round2(Math.max(0, availableAmount || 0));
  const reserve = round2(Math.max(0, reserveAmount || 0));
  const filter = { _id: sellerId };
  if (settlementKey) {
    // Stored (and queried) as a string: pipeline updates are applied verbatim,
    // so an ObjectId cast on one side only would silently never match.
    const key = String(settlementKey);
    filter['balance.settledTransactions'] = { $ne: key };
  }
  const stages = [
    {
      $set: {
        'balance.pending': { $max: [0, { $subtract: [{ $ifNull: ['$balance.pending', 0] }, earn] }] },
        'balance.available': { $add: [{ $ifNull: ['$balance.available', 0] }, avail] },
        'balance.totalEarned': { $add: [{ $ifNull: ['$balance.totalEarned', 0] }, earn] },
        'balance.reserve': { $add: [{ $ifNull: ['$balance.reserve', 0] }, reserve] },
      },
    },
  ];
  // NOTE: an update *pipeline* may only contain operators Mongoose can cast
  // ($set / $unset / $addFields / $replaceRoot). `$push` is a classic update
  // operator, NOT a pipeline stage — using it here throws
  // "Invalid update pipeline operator" (a 500 that would abort the release
  // after the pending balance had already been decremented). Append via
  // $set + $concatArrays instead, which is pipeline-legal and still atomic.
  if (reserveRelease) {
    stages.push({
      $set: {
        'balance.reserveReleaseDate': {
          $concatArrays: [
            { $ifNull: ['$balance.reserveReleaseDate', []] },
            [reserveRelease],
          ],
        },
      },
    });
  }
  if (settlementKey) {
    stages.push({
      $set: {
        'balance.settledTransactions': {
          $concatArrays: [
            { $ifNull: ['$balance.settledTransactions', []] },
            [String(settlementKey)],
          ],
        },
      },
    });
  }
  return User.updateOne(filter, stages);
};

/**
 * True when releaseSellerEarnings() applied nothing because this settlement
 * key was already recorded for that seller — the earnings are already with
 * them and the caller must skip the payout-side effects (reserve queue,
 * "payment released" notification, sale counters, boost-fee collection) while
 * still finishing the transaction's state transition.
 */
const settlementAlreadyApplied = (result) => !result || result.matchedCount === 0;

/**
 * Credit money to a user's available balance (escrow refunds to buyers,
 * insurance payouts, manual credits). Pure $inc — concurrent credits sum.
 */
const creditAvailable = async (userId, amount) =>
  User.updateOne({ _id: userId }, { $inc: { 'balance.available': round2(amount) } });

/**
 * Claw back seller earnings for a refund/return: take from available first,
 * remainder from pending (both floored at 0), and reduce totalEarned
 * (floored at 0). The available→pending split is computed server-side inside
 * the pipeline, so two concurrent clawbacks can never over-refund.
 */
const clawbackSellerEarnings = async (sellerId, earnings) => {
  const amt = round2(earnings);
  return User.updateOne({ _id: sellerId }, [
    {
      $set: {
        __clawFromAvailable: { $min: [{ $ifNull: ['$balance.available', 0] }, amt] },
        __clawRemaining: { $subtract: [amt, { $min: [{ $ifNull: ['$balance.available', 0] }, amt] }] },
      },
    },
    {
      $set: {
        'balance.available': { $subtract: [{ $ifNull: ['$balance.available', 0] }, '$__clawFromAvailable'] },
        // REVENUE: pending is NOT floored here. When a seller has already
        // withdrawn the earnings (available == 0) and no escrow is left, the
        // remainder is a receivable — a negative pending balance that future
        // sale credits offset. Flooring it forgave the shortfall, so the
        // platform paid the buyer's refund out of its own money. Same
        // convention as chargeSellerPostage / chargebacks.
        'balance.pending': { $subtract: [{ $ifNull: ['$balance.pending', 0] }, '$__clawRemaining'] },
        'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, amt] }] },
      },
    },
    { $unset: ['__clawFromAvailable', '__clawRemaining'] },
  ]);
};

/**
 * Reverse an *escrowed* hold: pending -= amount (floor 0) and totalEarned -=
 * amount (floor 0), deliberately WITHOUT touching `available`.
 *
 * WHY NOT clawbackSellerEarnings: that helper drains `available` first, which is
 * correct for reversing money that was already released to the seller. Escrow
 * funds were never released — they are still sitting in `pending`. Using the
 * available-first clawback for an escrow refund would seize money belonging to
 * *other, unrelated* completed orders, i.e. it would under-pay an innocent
 * seller to cover a refunded order. This helper scopes the reversal to the
 * escrow hold only.
 *
 * Revenue case this closes: an escrow refunded to the buyer used to leave the
 * same sum sitting in the seller's `pending` balance. A later payout run (or a
 * manual cash-out) would then pay the seller money the platform had already
 * refunded — a straight platform loss.
 */
const reverseEscrowHold = async (sellerId, amount) => {
  const amt = round2(amount);
  return User.updateOne({ _id: sellerId }, [
    {
      $set: {
        'balance.pending': { $max: [0, { $subtract: [{ $ifNull: ['$balance.pending', 0] }, amt] }] },
        'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, amt] }] },
      },
    },
  ]);
};

/**
 * Chargeback debit: pending -= amount WITHOUT the floor (a lost dispute can
 * push the seller's pending balance negative — the seller owes the platform).
 */
const debitPendingAllowNegative = async (sellerId, amount) =>
  User.updateOne({ _id: sellerId }, { $inc: { 'balance.pending': -round2(amount) } });

/**
 * Chargeback debit: recover a lost sale from the ledger.
 *
 * A dispute can be lost before OR after the sale was released. Debiting only
 * `pending` after release leaves the money in `available` (where the seller can
 * still withdraw it), so released sales drain `available` first and only the
 * unpaid remainder goes against `pending` (which may go negative — a recorded
 * receivable). Escrowed sales never touch unrelated available funds.
 *
 * One atomic pipeline: concurrent credits/refunds cannot interleave between the
 * available check and the pending debit.
 */
const debitSellerForChargeback = async (sellerId, amount, { released = false } = {}) => {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt <= 0) return null;

  if (!released) {
    return User.updateOne({ _id: sellerId }, [
      {
        $set: {
          'balance.pending': { $subtract: [{ $ifNull: ['$balance.pending', 0] }, amt] },
          'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, amt] }] },
        },
      },
    ]);
  }

  return User.updateOne({ _id: sellerId }, [
    {
      $set: {
        __fromAvailable: {
          $min: [
            { $max: [{ $ifNull: ['$balance.available', 0] }, 0] },
            amt,
          ],
        },
      },
    },
    {
      $set: {
        'balance.available': { $subtract: [{ $ifNull: ['$balance.available', 0] }, '$__fromAvailable'] },
        'balance.pending': {
          $subtract: [
            { $ifNull: ['$balance.pending', 0] },
            { $subtract: [amt, '$__fromAvailable'] },
          ],
        },
        'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, amt] }] },
      },
    },
    { $unset: ['__fromAvailable'] },
  ]);
};

/**
 * Recover a lost chargeback from the seller ledger EXACTLY ONCE, together with
 * the sales-stat reversal and the seller notification.
 *
 * The lost-chargeback status claim and these effects are separate writes, so a
 * process can die between them. Stripe then replays the webhook; without a
 * marker the replay cannot know which effects already ran. Debiting and
 * decrementing unconditionally would double-charge the seller, while skipping
 * them would silently leave the money and stats un-reversed.
 *
 * The fix mirrors releaseSellerEarnings(): the balance mutation, the
 * `stats.totalSales` reversal, the notification and the settlement marker are
 * written by ONE pipeline update. The `$ne` filter on the marker makes every
 * later attempt a no-op, and because the marker moves with the money there is
 * no crash window in which one happened without the other.
 *
 * `released` sales drain available first and let the unpaid remainder make
 * pending negative (a recorded receivable). Escrowed sales only touch pending.
 * A released sale also reverses its `totalSales` count, regardless of whether
 * `amount` is positive.
 */
const settleLostChargeback = async ({
  sellerId, transactionId, amount, released = false, notification = null,
}) => {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt < 0) return null;
  const key = String(transactionId);
  const marker = {
    $concatArrays: [{ $ifNull: ['$balance.chargebackSettlements', []] }, [key]],
  };
  const statsReversal = {
    $max: [0, { $subtract: [{ $ifNull: ['$stats.totalSales', 0] }, 1] }],
  };
  const notificationStage = notification
    ? { notifications: { $concatArrays: [[notification], { $ifNull: ['$notifications', []] }] } }
    : {};

  if (!released) {
    return User.updateOne(
      { _id: sellerId, 'balance.chargebackSettlements': { $ne: key } },
      [
        {
          $set: {
            'balance.pending': { $subtract: [{ $ifNull: ['$balance.pending', 0] }, amt] },
            'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, amt] }] },
            ...notificationStage,
            'balance.chargebackSettlements': marker,
          },
        },
      ],
    );
  }

  return User.updateOne(
    { _id: sellerId, 'balance.chargebackSettlements': { $ne: key } },
    [
      {
        $set: {
          __fromAvailable: {
            $min: [{ $max: [{ $ifNull: ['$balance.available', 0] }, 0] }, amt],
          },
        },
      },
      {
        $set: {
          'balance.available': { $subtract: [{ $ifNull: ['$balance.available', 0] }, '$__fromAvailable'] },
          'balance.pending': {
            $subtract: [
              { $ifNull: ['$balance.pending', 0] },
              { $subtract: [amt, '$__fromAvailable'] },
            ],
          },
          'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, amt] }] },
          'stats.totalSales': statsReversal,
          ...notificationStage,
          'balance.chargebackSettlements': marker,
        },
      },
      { $unset: ['__fromAvailable'] },
    ],
  );
};

/**
 * Use a seller's settled `available` cash to clear a negative `pending`
 * receivable (a lost chargeback debit) BEFORE any cash-out. Without this a
 * seller could withdraw the available balance and keep the debt forever.
 */
const offsetNegativePending = async (userId) => User.updateOne(
  { _id: userId, 'balance.pending': { $lt: 0 }, 'balance.available': { $gt: 0 } },
  [
    {
      $set: {
        __pay: { $min: [{ $subtract: [0, '$balance.pending'] }, '$balance.available'] },
      },
    },
    {
      $set: {
        'balance.available': { $subtract: ['$balance.available', '$__pay'] },
        'balance.pending': { $add: ['$balance.pending', '$__pay'] },
      },
    },
    { $unset: ['__pay'] },
  ],
);

/**
 * Recover platform postage from a seller who is responsible for a return.
 * Drains available first, then pending (allowing pending to go negative so the
 * platform records a receivable instead of silently writing the postage off).
 * Any future sale credit offsets the negative balance before cash-out.
 */
const reverseSellerCredits = async (credits = []) => {
  for (const credit of credits) {
    const amt = round2(credit.amount);
    if (!Number.isFinite(amt) || amt <= 0) continue;
    try {
      // A purchase credits `pending`, but a concurrent settlement can release
      // that credit to `available` before the rollback runs. Decrementing only
      // pending (floored at 0) then recovered nothing, so the seller kept money
      // for an order that never existed. Drain available first and let any
      // remainder make pending negative — the same receivable convention used
      // by chase/chargeback debits, offset by the next sale.
      await User.updateOne({ _id: credit.sellerId }, [
        {
          $set: {
            __reverseFromAvailable: {
              $min: [{ $max: [{ $ifNull: ['$balance.available', 0] }, 0] }, amt],
            },
          },
        },
        {
          $set: {
            'balance.available': {
              $subtract: [{ $ifNull: ['$balance.available', 0] }, '$__reverseFromAvailable'],
            },
            'balance.pending': {
              $subtract: [
                { $ifNull: ['$balance.pending', 0] },
                { $subtract: [amt, '$__reverseFromAvailable'] },
              ],
            },
          },
        },
        { $unset: ['__reverseFromAvailable'] },
      ]);
    } catch (e) {
      console.error('Seller credit rollback failed:', e.message);
    }
  }
};

const chargeSellerPostage = async (sellerId, amount) => {
  const amt = round2(amount);
  if (!Number.isFinite(amt) || amt <= 0) return null;
  const fromAvailable = {
    $min: [{ $max: [{ $ifNull: ['$balance.available', 0] }, 0] }, amt],
  };
  return User.updateOne({ _id: sellerId }, [
    {
      $set: {
        'balance.available': {
          $subtract: [{ $ifNull: ['$balance.available', 0] }, fromAvailable],
        },
        // Pending may go negative: that negative is the platform's receivable
        // and future sale credits offset it before any cash-out.
        'balance.pending': {
          $subtract: [
            { $ifNull: ['$balance.pending', 0] },
            { $subtract: [amt, fromAvailable] },
          ],
        },
      },
    },
  ]);
};

/**
 * Atomic cash-out: decrement available ONLY if the balance still covers the
 * amount. Returns the updated doc, or null when the balance was already
 * spent by a concurrent request (the caller answers 422).
 */
const withdrawAvailable = async (userId, amount, extraInc = {}) => {
  const amt = round2(amount);
  // A non-positive cash-out is not a cash-out. `$gte: -50` matches every
  // account and `-amt` then CREDITS the account, i.e. a negative withdrawal
  // created money. Callers validate too; this is the last line of defence.
  if (!Number.isFinite(amt) || amt <= 0) return null;
  const inc = { 'balance.available': -amt };
  for (const [k, v] of Object.entries(extraInc)) {
    // The debit above owns this path. Letting extraInc write it again replaced
    // the -amount with a positive number, so the $gte filter proved the balance
    // covered the withdrawal and the update then ADDED money instead.
    if (k === 'balance.available') continue;
    inc[k] = round2(v);
  }
  return User.findOneAndUpdate(
    { _id: userId, 'balance.available': { $gte: amt } },
    { $inc: inc },
    { new: true }
  );
};

/**
 * The EXACT amount of seller money one payment-breakdown row moved.
 *
 * This is the single amount for every credit, settlement release, clawback,
 * escrow reversal and chargeback move for a row — credit and reversal must
 * always be symmetric or money leaks one way or the other.
 *
 * Rows recorded since the round-4 shipping fix stamp `sellerCredit`: what the
 * sale actually credited (net earnings + the shipping label reimbursement the
 * buyer paid — "Shipping label payout" in the seller UI).
 *
 * Rows WITHOUT the stamp are historic: every pre-fix credit path moved the
 * row's raw `sellerEarnings` (that field is shipping-excluded in the
 * config/payments.js family and shipping-inclusive in the config/shipping.js
 * family — either way it is exactly what was credited then). Falling back to
 * it keeps legacy settlements, refunds and repairs perfectly symmetric —
 * never add shippingPayout to a legacy row: that money was never credited.
 */
const sellerSaleTotal = (bd) => {
  if (bd && bd.sellerCredit !== undefined && bd.sellerCredit !== null) {
    return round2(bd.sellerCredit);
  }
  return round2(bd?.sellerEarnings || 0);
};

module.exports = {
  round2,
  sellerSaleTotal,
  releaseSellerEarnings,
  settlementAlreadyApplied,
  creditAvailable,
  clawbackSellerEarnings,
  reverseEscrowHold,
  debitPendingAllowNegative,
  debitSellerForChargeback,
  settleLostChargeback,
  offsetNegativePending,
  chargeSellerPostage,
  reverseSellerCredits,
  withdrawAvailable,
};
